import {
  type ContentBlock,
  methods,
  RequestError,
  type RequestPermissionResponse,
  type ResumeSessionRequest,
} from "@agentclientprotocol/sdk/experimental/v2/unstable"
import { describe, expect, it, vi } from "vitest"
import { z } from "zod"

import packageJson from "../../package.json"
import { fakePromptQueue } from "../../test/support/fake-prompt-queue"
import { useFakeClock } from "../../test/support/fake-clock"
import { backoffDelay } from "../../lifecycle"
import { type SessionHistoryResponse } from "../../protocol"
import {
  ACP_PROTOCOL_VERSION,
  HGW_ATTACHMENT_URI_SCHEME,
  HGW_JSONRPC_ERRORS,
  HGW_METHODS,
  HGW_META_KEY,
  HGW_REPLAY_BEFORE,
  HGW_REPLAY_POSITION,
  HgwHistoryCursorSchema,
  HgwSessionSearchResponseSchema,
  formatArtifactUri,
  type HgwActivityNotification,
} from "../../protocol/acp"
import {
  PendingRequestKind,
  PromptTurnInputSchema,
  RepliesTurnInputSchema,
  TurnEventKind,
  type PendingRequest,
} from "../core/events"
import {
  ADMISSION_DEADLINE_MS,
  CLOSE_DEADLINE_MS,
  JOIN_DEADLINE_MS,
  READING_BACKOFF,
  SETUP_READ_MS,
  UNCERTAINTY_DEADLINE_MS,
  UNPROMPTED_IDLE_MS,
} from "../core/limits"
import {
  ServerAgentUpdateUnsupportedError,
  ServerSessionNotFoundError,
  ServerTurnStopNotDispatchedError,
  type ServerTurnListener,
  type ServerRuntime,
} from "../core/runtime"
import { providerSessionId } from "../core/ids"
import { translateHistory } from "./translate/history"
import { invalidParams, notFound } from "./validation"
import {
  AGENT,
  CAPABILITIES,
  CONNECTION,
  CREATED,
  FORKED,
  EventSource,
  NOW,
  PRINCIPAL,
  SESSION,
  USAGE,
  type Browser,
  type Recorder,
  chunk,
  endedTurn,
  flow,
  gate,
  harness,
  heldUntilWithdrawn,
  isPromptOrChunk,
  liveTurn,
  open,
  prompt,
  prompts,
  reply,
  replyWhileWatched,
  said,
  sessionRow,
  settled,
  storedLiveTurn,
  turnStarted,
  updates,
  type Recorded,
  waitFor,
  withoutStates,
} from "./test-harness"
import { connectGuest, GUEST_REF } from "../guest/test-utils/guest-browser"

/**
 * The setup an operator's answer carries for the harness's Session: its
 * model options and commands, and its capabilities in `_meta.hgw`.
 */
const ANSWERED_SETUP = {
  configOptions: [
    expect.objectContaining({ configId: "model", currentValue: "sonnet" }),
  ],
  availableCommands: [
    { type: "command", name: "plan", description: "Draft a plan" },
  ],
  _meta: { [HGW_META_KEY]: { capabilities: CAPABILITIES } },
}

/** Every `_meta.hgw.sequence` the recorded run-stream updates carry, in order. */
function sequencesOf(recorder: Recorder) {
  const Schema = z.object({
    update: z.object({
      _meta: z.object({ [HGW_META_KEY]: z.object({ sequence: z.number() }) }),
    }),
  })
  return updates(recorder).flatMap((params) => {
    const parsed = Schema.safeParse(params)
    return parsed.success
      ? [parsed.data.update._meta[HGW_META_KEY].sequence]
      : []
  })
}

/** A recorded model options update that names `model` selected. */
function selects(model: string) {
  return (entry: Recorded) => {
    const params = JSON.stringify(entry.params)
    return (
      entry.method === methods.client.session.update &&
      params.includes("config_option_update") &&
      params.includes(`"currentValue":"${model}"`)
    )
  }
}

/** The Session rows this connection was shown since entry `from`. */
function rowsSince(recorder: Recorder, from: number) {
  return recorder.entries
    .slice(from)
    .filter(
      (entry) =>
        entry.method === methods.client.session.update &&
        JSON.stringify(entry.params).includes("session_info_update")
    )
    .map((entry) => entry.params)
}

/** Every catalog relist this connection has asked the client for. */
function relists(recorder: Recorder) {
  return recorder.of(HGW_METHODS.notify.catalogInvalidated)
}

/** Every context reading this connection has pushed, newest last. */
function usages(recorder: Recorder) {
  return updates(recorder).filter((update) =>
    JSON.stringify(update).includes("usage_update")
  )
}

/** The newest reading, once the connection has pushed `count` of them. */
async function usageOf(test: { recorder: Recorder }, count = 1) {
  await test.recorder.wait(
    () => usages(test.recorder).length >= count,
    `usage reading ${count}`
  )
  return usages(test.recorder).at(-1)
}

/**
 * A provider whose window only becomes readable on the given attempt, which is
 * how a cold Session answers while its agent is still being built. `Infinity`
 * stands for one that never becomes readable.
 */
type StoredMessages = SessionHistoryResponse["messages"]

/** A runtime whose watch of the Session finds a turn it started by itself. */
function announceRunningTurn(_scope: unknown, watcher: ServerTurnListener) {
  void Promise.resolve().then(() => watcher.onTurn())
  return () => undefined
}

function coldWindow(readableAttempt: number): ServerRuntime["context"] {
  let attempts = 0
  return async () => {
    attempts += 1
    if (attempts < readableAttempt) throw new Error("no window")
    return USAGE
  }
}

/**
 * Fakes only the timers a deferred usage report uses, so the in-process ACP
 * connection and the test runner keep their own clocks.
 */
function useUsageTimers() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
}

/** Connects a second browser tab and opens the Session in it. */
async function openInSecondTab(test: Awaited<ReturnType<typeof harness>>) {
  const other = await test.connect("connection-2")
  await other.list()
  await open(other)
  return other
}

/** Prompts a Session, and has the turn it starts ask `requests` and end. */
async function promptAsking(
  test: Awaited<ReturnType<typeof harness>>,
  text: string,
  requests: PendingRequest[],
  sessionId = SESSION
) {
  await prompt(test, text, sessionId)
  await waitFor(() => expect(test.start).toHaveBeenCalledTimes(1))
  test.sources[0]?.emit(turnStarted())
  test.sources[0]?.emit({ kind: TurnEventKind.TurnRequiresAction, requests })
  test.sources[0]?.finish()
}

describe("AOS ACP agent", () => {
  // Spelled literally: a test reading the key from the constant passes whatever the constant holds.
  it("reports the hgw extension contract on initialize", async () => {
    const test = await harness()

    expect(test.initialize).toMatchObject({
      protocolVersion: ACP_PROTOCOL_VERSION,
      info: {
        name: "harness-gw",
        title: "Test Runtime",
        version: packageJson.version,
      },
      capabilities: { session: { delete: {} } },
      authMethods: [],
      _meta: {
        hgw: {
          version: packageJson.version,
          role: "operator",
          extensions: {
            steer: true,
            focus: true,
            invalidation: true,
            guestProjection: false,
          },
        },
      },
    })
    test.close()
  })

  it("initializes with no catalog invalidation for a runtime that cannot signal one", async () => {
    const test = await harness({ withoutCatalogChanges: true })

    expect(test.initialize).toMatchObject({
      _meta: {
        [HGW_META_KEY]: {
          extensions: { invalidation: false, steer: true, readState: true },
        },
      },
    })
    test.close()
  })

  // ACP's session/fork: a new Session holding the conversation so far, which
  // the client is joined to as session/new joins its creator.
  it("forks a Session for an operator, answering the new one's id and joining it", async () => {
    const test = await harness({ forks: true })
    await test.list()

    const forked = await test.agent.request(methods.agent.session.fork, {
      sessionId: SESSION,
      cwd: "/",
    })

    expect(forked).toEqual({ sessionId: FORKED, ...ANSWERED_SETUP })
    expect(test.forkSession).toHaveBeenCalledWith(AGENT, SESSION)
    await test.recorder.wait(
      (entry) =>
        JSON.stringify(entry.params).includes(`"sessionId":"${FORKED}"`) &&
        JSON.stringify(entry.params).includes("session_info_update"),
      "the forked Session's row"
    )
    test.close()
  })

  it("advertises fork only where the runtime forks, and answers it nowhere else", async () => {
    const forking = await harness({ forks: true })
    const plain = await harness()

    expect(forking.initialize.capabilities?.session).toMatchObject({
      fork: {},
    })
    expect(plain.initialize.capabilities?.session).not.toHaveProperty("fork")
    await plain.list()
    await expect(
      plain.agent.request(methods.agent.session.fork, {
        sessionId: SESSION,
        cwd: "/",
      })
    ).rejects.toMatchObject({ code: RequestError.methodNotFound("").code })
    forking.close()
    plain.close()
  })

  it("refuses a fork session/new would refuse, and one of a Session the connection does not know", async () => {
    const test = await harness({ forks: true })
    await test.list()
    const fork = (params: Record<string, unknown>) =>
      test.agent.request(methods.agent.session.fork, {
        sessionId: SESSION,
        cwd: "/",
        ...params,
      })

    for (const params of [
      { cwd: "/elsewhere" },
      { mcpServers: [{ name: "x", command: "x", args: [], env: [] }] },
      { additionalDirectories: ["/tmp"] },
    ])
      await expect(fork(params), JSON.stringify(params)).rejects.toMatchObject(
        INVALID_PARAMS
      )
    await expect(fork({ sessionId: "unknown" })).rejects.toMatchObject({
      code: notFound().code,
      data: { sessionId: "unknown" },
    })
    expect(test.forkSession).not.toHaveBeenCalled()
    test.close()
  })

  it("answers a created Session's id and setup, and joins its creator to the Session's row, commands, model options and usage, after the answer", async () => {
    const test = await harness()

    const created = await test.create()
    const answeredAfter = updates(test.recorder).length

    expect(created).toEqual({ sessionId: CREATED, ...ANSWERED_SETUP })
    // ACP has initial state in the answer rather than in updates before it.
    expect(answeredAfter).toBe(0)
    await test.recorder.wait(
      () => updates(test.recorder).length === 4,
      "the created Session's readings"
    )
    // Each reading is a cell of its own, so no order holds between them.
    const readings = updates(test.recorder).sort((left, right) =>
      left.update.sessionUpdate.localeCompare(right.update.sessionUpdate)
    )
    expect(readings).toMatchObject([
      {
        sessionId: CREATED,
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands: [
            { type: "command", name: "plan", description: "Draft a plan" },
          ],
        },
      },
      {
        sessionId: CREATED,
        update: {
          sessionUpdate: "config_option_update",
          configOptions: [{ configId: "model", currentValue: "sonnet" }],
        },
      },
      {
        sessionId: CREATED,
        update: {
          sessionUpdate: "session_info_update",
          _meta: { [HGW_META_KEY]: { agentId: AGENT, status: "idle" } },
        },
      },
      {
        sessionId: CREATED,
        update: {
          sessionUpdate: "usage_update",
          used: 1_200,
          size: 20_000,
          // ACP carries the counts; the provider's attribution of them and how
          // it arrived at them travel in the gateway extension's own meta.
          _meta: {
            [HGW_META_KEY]: {
              source: "provider-usage",
              breakdown: {
                systemTokens: 300,
                toolTokens: 400,
                messageTokens: 500,
              },
            },
          },
        },
      },
    ])
    // The answer's one read of each seeds the readings its creator joins.
    expect(test.faults.calls("models")).toHaveLength(1)
    expect(test.faults.calls("workspaceCapabilities")).toHaveLength(1)
    test.close()
  })

  it("answers a create whose model read fails with no config options, and sends them once its readings read them", async () => {
    const test = await harness()
    test.faults.failOnce("models")

    const created = await test.create()

    // The gateway holds no model reading for a new Session, so the answer
    // has none to tell; the commands it read still travel.
    expect(created).toEqual({
      sessionId: CREATED,
      availableCommands: ANSWERED_SETUP.availableCommands,
      _meta: ANSWERED_SETUP._meta,
    })
    const followed = await test.recorder.wait(
      (entry) => JSON.stringify(entry.params).includes("config_option_update"),
      "the created Session's model options"
    )
    expect(followed.params).toMatchObject({
      update: { configOptions: ANSWERED_SETUP.configOptions },
    })
    expect(test.faults.calls("models")).toHaveLength(2)
    test.close()
  })

  it("answers a create without waiting out a slow model read, whose options follow once it lands, read once", async () => {
    const asked = Promise.withResolvers<void>()
    const read = gate()
    const test = await harness({
      beforeModels: () => {
        asked.resolve()
        return read.held
      },
    })
    useUsageTimers()
    try {
      let answer: unknown
      void test.create().then((created) => (answer = created))
      await asked.promise

      await vi.advanceTimersByTimeAsync(SETUP_READ_MS - 1)
      expect(answer).toBeUndefined()
      await vi.advanceTimersByTimeAsync(1)
      expect(answer).toEqual({
        sessionId: CREATED,
        availableCommands: ANSWERED_SETUP.availableCommands,
        _meta: ANSWERED_SETUP._meta,
      })
      // It lands before its creator's readings join, the tick after the
      // answer, and they take it as read.
      read.release()
      await vi.advanceTimersByTimeAsync(1)
      expect(
        updates(test.recorder).filter(
          ({ update }) => update.sessionUpdate === "config_option_update"
        )
      ).toMatchObject([
        { update: { configOptions: ANSWERED_SETUP.configOptions } },
      ])
      expect(test.faults.calls("models")).toHaveLength(1)
      test.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it("lists a created Session to nobody until a prompt or the operator's update reaches it, and frees one closed unprompted once a guest on it leaves too", async () => {
    // The guest's invitation reaches the Session the operator creates.
    const test = await harness({ invited: CREATED })
    const ids = async () =>
      [
        ...(await test.agent.request(methods.agent.session.list, {})).sessions,
        ...HgwSessionSearchResponseSchema.parse(
          await test.agent.request(HGW_METHODS.sessions.search, {
            _meta: { [HGW_META_KEY]: { query: "Untitled" } },
          })
        ).sessions,
      ].map(({ sessionId }) => sessionId)
    await test.create()
    expect(await ids()).not.toContain(CREATED)
    // A guest on the Session, under its invitation's name, holds it by its
    // native key through the creator's close.
    const guest = await connectGuest(test)
    await open(guest, { sessionId: GUEST_REF })
    const close = (browser: Pick<Browser, "agent">, sessionId: string) =>
      browser.agent.request(methods.agent.session.close, { sessionId })

    await close(test, CREATED)
    expect(test.discardSession).not.toHaveBeenCalled()
    await close(guest, GUEST_REF)

    expect(test.discardSession).toHaveBeenCalledTimes(1)
    await expect(
      test.agent.request(methods.agent.session.resume, {
        sessionId: CREATED,
        cwd: "/",
      })
    ).rejects.toMatchObject({ code: notFound().code })

    // A Session a prompt reached is a conversation, and one the operator
    // renamed (an OpenCode invitation finds its Session by its title) is kept
    // on purpose: each is listed, and kept once closed.
    for (const keep of [
      // Its turn ends, so the close stops no turn of it.
      async (browser: Awaited<ReturnType<typeof harness>>) => {
        await prompt(browser, "Hello", CREATED)
        await waitFor(() => expect(browser.start).toHaveBeenCalledTimes(1))
        reply(browser.sources[0], "Hello back")
        await browser.recorder.wait(endedTurn, "the turn to end")
      },
      (browser: Browser) =>
        browser.agent.request(HGW_METHODS.session.update, {
          sessionId: CREATED,
          title: "aos-invite:ref-1",
        }),
    ]) {
      const kept = await harness()
      await kept.create()
      await keep(kept)
      expect(
        (await kept.agent.request(methods.agent.session.list, {})).sessions
      ).toContainEqual(expect.objectContaining({ sessionId: CREATED }))
      await kept.agent.request(methods.agent.session.close, {
        sessionId: CREATED,
      })
      expect(kept.discardSession).not.toHaveBeenCalled()
      kept.close()
    }
    test.close()
    guest.close()
  })

  it("creates one Session for a repeated client id and refuses the id for another create", async () => {
    const test = await harness()

    const first = await test.create({ clientId: "create-1" })
    const repeated = await test.create({ clientId: "create-1" })

    expect(repeated).toEqual(first)
    expect(test.createSession).toHaveBeenCalledTimes(1)
    await expect(
      test.create({ clientId: "create-1", title: "Another" })
    ).rejects.toMatchObject(INVALID_PARAMS)
    test.close()
  })

  it("pages the Session list with an opaque cursor", async () => {
    const test = await harness({
      rows: [sessionRow(), sessionRow({ id: "session-2", unread: true })],
      total: 5,
    })

    const page = await test.list()

    expect(page).toMatchObject({
      sessions: [
        {
          sessionId: SESSION,
          cwd: "/",
          title: "Notes",
          _meta: { [HGW_META_KEY]: { agentId: AGENT, status: "idle" } },
        },
        {
          sessionId: "session-2",
          _meta: { [HGW_META_KEY]: { unread: true } },
        },
      ],
      nextCursor: expect.any(String) as string,
    })
    const cursor = z.object({ nextCursor: z.string() }).parse(page).nextCursor
    await test.agent.request(methods.agent.session.list, { cursor })
    expect(test.listAllSessions).toHaveBeenLastCalledWith(50, 2)
    test.close()
  })

  it("carries a Session's creation time on the Session list", async () => {
    const test = await harness({
      rows: [
        sessionRow({ createdAt: "2025-12-31T00:00:00.000Z" }),
        sessionRow({ id: "session-2" }),
      ],
    })

    const page = await test.list()

    expect(page).toMatchObject({
      sessions: [
        {
          sessionId: SESSION,
          _meta: {
            [HGW_META_KEY]: { createdAt: "2025-12-31T00:00:00.000Z" },
          },
        },
        { sessionId: "session-2" },
      ],
    })
    expect(page.sessions[1]).not.toHaveProperty([
      "_meta",
      HGW_META_KEY,
      "createdAt",
    ])
    test.close()
  })

  it("refuses the Sessions of an Agent with no folder, and lists every other Agent's in its own", async () => {
    const test = await harness({
      rows: [
        sessionRow(),
        sessionRow({ id: "session-2", agentId: "writer" }),
        sessionRow({ id: "session-3", agentId: "reader" }),
      ],
      agentFolder: async (agentId) => {
        if (agentId === "reader") throw new Error("folder unreadable")
        return agentId === AGENT ? undefined : "/srv/writer/"
      },
    })
    // The Agent has no working folder, so no `cwd` names it.
    const UNSUPPORTED = { code: INVALID_PARAMS.code }
    const onAgent = { _meta: { [HGW_META_KEY]: { agentId: AGENT } } }

    const page = await test.list()

    expect(page.sessions.map(({ sessionId, cwd }) => [sessionId, cwd])).toEqual(
      [["session-2", "/srv/writer"]]
    )
    expect(test.logged()).toContainEqual(
      expect.objectContaining({
        event: "session.list.no_folder",
        agentId: AGENT,
      })
    )
    expect(test.logged()).toContainEqual(
      expect.objectContaining({
        event: "session.list.folder_read_failed",
        agentId: "reader",
        errorCode: "internal_error",
      })
    )
    await expect(
      test.agent.request(methods.agent.session.list, onAgent)
    ).rejects.toMatchObject(UNSUPPORTED)
    await expect(test.create()).rejects.toMatchObject(UNSUPPORTED)
    await expect(
      test.agent.request(methods.agent.session.resume, {
        sessionId: SESSION,
        // An empty cwd names the Agent's folder, and this Agent has none.
        cwd: "",
        ...onAgent,
      })
    ).rejects.toMatchObject(UNSUPPORTED)
    test.close()
  })

  it("answers a search with the matching Sessions a client can resume, as list entries", async () => {
    const test = await harness({
      rows: [
        sessionRow(),
        sessionRow({ id: "session-2", title: "Release plan" }),
        sessionRow({ id: "session-3", agentId: "reader", title: "Notes too" }),
      ],
      agentFolder: async (agentId) => (agentId === "reader" ? undefined : "/"),
    })
    const search = (query: string) =>
      test.agent.request(HGW_METHODS.sessions.search, {
        _meta: { [HGW_META_KEY]: { query } },
      })

    await expect(search("notes")).resolves.toEqual({
      sessions: [
        expect.objectContaining({
          sessionId: SESSION,
          cwd: "/",
          title: "Notes",
        }),
      ],
    })
    await expect(search("")).rejects.toMatchObject(INVALID_PARAMS)
    test.close()
  })

  it("offers no cursor past the catalog window", async () => {
    const test = await harness({ rows: [sessionRow()], total: 5_000 })

    const page = await test.agent.request(methods.agent.session.list, {
      cursor: Buffer.from("999").toString("base64url"),
    })

    expect(page).not.toHaveProperty("nextCursor")
    test.close()
  })

  it("pages the Session list only by a cursor it could have issued", async () => {
    const test = await harness({ rows: [sessionRow()], total: 5 })
    const encoded = (text: string) => Buffer.from(text).toString("base64url")

    await test.agent.request(methods.agent.session.list, {
      cursor: encoded("2"),
    })
    expect(test.listAllSessions).toHaveBeenLastCalledWith(50, 2)
    for (const cursor of [
      encoded("1e3"),
      encoded("0x10"),
      encoded("-1"),
      encoded(" 2"),
      `${encoded("2")}==`,
      `${encoded("2")}!`,
      "",
    ])
      await expect(
        test.agent.request(methods.agent.session.list, { cursor })
      ).rejects.toMatchObject(INVALID_PARAMS)
    test.close()
  })

  it("replays history, joins the live run, and reports its state", async () => {
    const test = await harness()
    await test.list()
    // A run this connection did not start: the coordinator owns it already.
    await test.coordinator.start(
      test.scope,
      { turnId: "run-live", messageId: "message-0", prompt: "Go" },
      {
        membershipId: "rest",
        principalId: "operator",
      }
    )
    test.sources[0]?.emit(turnStarted())

    const resumed = await test.agent.request(methods.agent.session.resume, {
      sessionId: SESSION,
      cwd: "/",
      replayFrom: { type: "start" },
    })

    // The answer carries the setup and where the replay ended; the row came
    // before it, as ACP has current session info precede a resume's answer.
    const rows = rowsSince(test.recorder, 0)
    expect(rows).toMatchObject([
      {
        update: {
          _meta: { [HGW_META_KEY]: { agentId: AGENT, status: "running" } },
        },
      },
    ])
    expect(resumed).toEqual({
      ...ANSWERED_SETUP,
      _meta: {
        [HGW_META_KEY]: {
          ...ANSWERED_SETUP._meta[HGW_META_KEY],
          history: expect.any(Object),
        },
      },
    })
    expect(updates(test.recorder)[0]).toMatchObject({
      sessionId: SESSION,
      update: { sessionUpdate: "agent_message", messageId: "message-1" },
    })
    const running = await test.recorder.wait(
      (entry) => JSON.stringify(entry.params).includes('"state":"running"'),
      'an update carrying "state":"running"'
    )
    expect(running.params).toMatchObject({
      sessionId: SESSION,
      update: {
        sessionUpdate: "state_update",
        state: "running",
        _meta: { [HGW_META_KEY]: { turnId: "run-live" } },
      },
    })
    await test.recorder.wait(
      (entry) => JSON.stringify(entry.params).includes('"configId":"model"'),
      "the Session's model options"
    )
    // The readings the join starts with do not show the same row again.
    await settled()
    expect(rowsSince(test.recorder, 0)).toEqual(rows)
    test.sources[0]?.emit({
      kind: TurnEventKind.MessageChunk,
      messageId: "assistant-1",
      text: "Live",
    })
    const streamed = await test.recorder.wait(
      (entry) => JSON.stringify(entry.params).includes("Live"),
      "an update carrying Live"
    )
    expect(streamed.params).toMatchObject({
      sessionId: SESSION,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { text: "Live" },
      },
    })
    test.close()
  })

  it("acknowledges a prompt before the turn starts and streams it to idle", async () => {
    const test = await harness()
    await test.create()

    const accepted = await test.agent.request(methods.agent.session.prompt, {
      sessionId: CREATED,
      prompt: [{ type: "text", text: "Summarize" }],
      _meta: { [HGW_META_KEY]: {} },
    })

    const messageId = accepted.messageId
    await waitFor(() => expect(test.start).toHaveBeenCalledTimes(1))
    expect(test.start.mock.calls[0]?.[0]).toMatchObject({ sessionId: CREATED })
    expect(test.start.mock.calls[0]?.[1]).toMatchObject({
      messageId,
      prompt: "Summarize",
    })
    const source = test.sources[0]
    source?.emit(turnStarted())
    source?.emit({
      kind: TurnEventKind.MessageChunk,
      messageId: "assistant-1",
      text: "Done",
    })
    source?.emit({ kind: TurnEventKind.TurnEnded })

    await test.recorder.wait(
      (entry) => JSON.stringify(entry.params).includes("end_turn"),
      "an update carrying end_turn"
    )
    // `session/new` and the settled turn each push readings out of band: the
    // new Session's row, commands, model options and usage, then the window
    // the turn grew.
    await usageOf(test, 2)
    expect(
      updates(test.recorder).filter(
        (update) =>
          ![
            "session_info_update",
            "available_commands_update",
            "usage_update",
            "config_option_update",
          ].some((reading) => JSON.stringify(update).includes(reading))
      )
    ).toMatchObject([
      {
        update: {
          sessionUpdate: "user_message",
          messageId,
          content: [{ type: "text", text: "Summarize" }],
        },
      },
      { update: { sessionUpdate: "state_update", state: "running" } },
      {
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { text: "Done" },
        },
      },
      {
        update: {
          sessionUpdate: "state_update",
          state: "idle",
          stopReason: "end_turn",
        },
      },
    ])
    // Only the gateway-minted user turn is unsequenced; the run stream is not.
    const sequences = sequencesOf(test.recorder)
    expect(sequences).toHaveLength(3)
    expect(sequences.every((value) => Number.isInteger(value))).toBe(true)
    expect([...sequences].sort((left, right) => left - right)).toEqual(
      sequences
    )
    test.close()
  })

  it("answers a permission request and starts the reply segment", async () => {
    const test = await harness()
    await test.create()
    await promptAsking(test, "Delete it", [APPROVAL], CREATED)

    const asked = await test.recorder.wait(
      (entry) => entry.method === methods.client.session.requestPermission,
      "the permission request"
    )

    expect(asked.params).toMatchObject({
      sessionId: CREATED,
      title: "permission-required",
      options: [{ optionId: "once", kind: "allow_once" }],
      _meta: { [HGW_META_KEY]: { requestId: "approval-1" } },
    })
    await waitFor(() => expect(test.start).toHaveBeenCalledTimes(2))
    expect(test.start.mock.calls[1]?.[1]).toMatchObject({
      replies: [
        {
          requestId: "approval-1",
          status: "resolved",
          payload: { outcome: "selected", optionId: "once" },
        },
      ],
    })
    // The reply segment is a turn of its own, not the one that asked.
    const asking = PromptTurnInputSchema.parse(test.start.mock.calls[0]?.[1])
    const reply = RepliesTurnInputSchema.parse(test.start.mock.calls[1]?.[1])
    expect(reply.turnId).not.toBe(asking.turnId)
    test.close()
  })

  // ACP answers a cancelled prompt with -32800 only before its message is
  // inserted; after, with its id, and only session/cancel stops its work.
  it.each([
    ["its client cancelled", (cancelled: AbortController) => cancelled.abort()],
    [
      "session/cancel stopped",
      (
        _cancelled: AbortController,
        test: Awaited<ReturnType<typeof harness>>
      ) =>
        test.agent.notify(methods.agent.session.cancel, { sessionId: CREATED }),
    ],
  ])(
    "answers a prompt %s before its runtime had it as cancelled, starting nothing",
    async (_how, cancel) => {
      const preparing = gate()
      const test = await harness()
      await test.create()
      const cleanup = vi.fn(async () => undefined)
      const attachmentStageId = test.attachmentStages.create(AGENT, CREATED, {
        public: [],
        appendTo: async (text) => {
          await preparing.held
          return text
        },
        cleanup,
      })
      const cancelled = new AbortController()
      const sent = test.agent.request(
        methods.agent.session.prompt,
        {
          sessionId: CREATED,
          prompt: [{ type: "text", text: "Long job" }],
          _meta: { [HGW_META_KEY]: { attachmentStageId } },
        },
        { cancellationSignal: cancelled.signal }
      )
      await settled()
      await cancel(cancelled, test)
      await settled()
      preparing.release()

      await expect(sent).rejects.toMatchObject({
        code: RequestError.requestCancelled().code,
      })
      expect(test.start).not.toHaveBeenCalled()
      await waitFor(() => expect(cleanup).toHaveBeenCalledOnce())
      test.close()
    }
  )

  it("answers a prompt its client cancelled once its runtime had it with its id, then reports the stop session/cancel asks and the cancelled turn", async () => {
    const admission = gate()
    const test = await harness({ onStart: () => admission.held })
    await test.create()
    const cancelled = new AbortController()
    const sent = test.agent.request(
      methods.agent.session.prompt,
      {
        sessionId: CREATED,
        prompt: [{ type: "text", text: "Long job" }],
        _meta: { [HGW_META_KEY]: {} },
      },
      { cancellationSignal: cancelled.signal }
    )
    await waitFor(() => expect(test.start).toHaveBeenCalledTimes(1))
    cancelled.abort()
    // The runtime has the prompt, which may already stand: a cancelled request
    // cannot take it back, so the start runs on to its answer.
    admission.release()
    await expect(sent).resolves.toMatchObject({
      messageId: expect.any(String),
    })
    expect(test.start.mock.calls[0]?.[3]).toMatchObject({ aborted: false })
    const source = test.sources[0]
    source?.emit(turnStarted())
    await test.recorder.wait(
      (entry) => JSON.stringify(entry.params).includes('"state":"running"'),
      'an update carrying "state":"running"'
    )

    await test.agent.notify(methods.agent.session.cancel, {
      sessionId: CREATED,
    })

    const stopping = await test.recorder.wait(
      (entry) => JSON.stringify(entry.params).includes("stopping"),
      "an update carrying stopping"
    )
    expect(stopping.params).toMatchObject({
      sessionId: CREATED,
      update: {
        sessionUpdate: "state_update",
        state: "running",
        _meta: { [HGW_META_KEY]: { execution: "stopping" } },
      },
    })
    expect(source?.stop).toHaveBeenCalledTimes(1)
    source?.emit({ kind: TurnEventKind.TurnEnded })
    const settled = await test.recorder.wait(
      (entry) => JSON.stringify(entry.params).includes("cancelled"),
      "an update carrying cancelled"
    )
    expect(settled.params).toMatchObject({
      sessionId: CREATED,
      update: {
        sessionUpdate: "state_update",
        state: "idle",
        stopReason: "cancelled",
      },
    })
    test.close()
  })

  it("stops a prompt's turn that session/cancel reached before its runtime answered the start, and shows it cancelled", async () => {
    const admission = gate()
    const test = await harness({ onStart: () => admission.held })
    await test.create()
    const sent = test.agent.request(methods.agent.session.prompt, {
      sessionId: CREATED,
      prompt: [{ type: "text", text: "Long job" }],
      _meta: { [HGW_META_KEY]: {} },
    })
    await waitFor(() => expect(test.start).toHaveBeenCalledTimes(1))
    const from = test.recorder.entries.length

    await test.agent.notify(methods.agent.session.cancel, {
      sessionId: CREATED,
    })
    await settled()
    // No turn stands yet, so no state is reported for one.
    expect(
      test.recorder.entries
        .slice(from)
        .filter((entry) =>
          JSON.stringify(entry.params).includes("state_update")
        )
    ).toEqual([])
    admission.release()

    await expect(sent).resolves.toMatchObject({
      messageId: expect.any(String),
    })
    const source = test.sources[0]
    await waitFor(() => expect(source?.stop).toHaveBeenCalledTimes(1))
    source?.emit(turnStarted())
    source?.emit({ kind: TurnEventKind.TurnEnded })
    const ended = await test.recorder.wait(
      (entry) => JSON.stringify(entry.params).includes('"state":"idle"'),
      'an update carrying "state":"idle"'
    )
    expect(ended.params).toMatchObject({
      sessionId: CREATED,
      update: {
        sessionUpdate: "state_update",
        state: "idle",
        stopReason: "cancelled",
      },
    })
    test.close()
  })

  it("closes a Session whose prompt's start is unanswered by stopping the turn it lands, answering once that turn ended", async () => {
    const admission = gate()
    const test = await harness({ onStart: () => admission.held })
    await test.create()
    const sent = test.agent.request(methods.agent.session.prompt, {
      sessionId: CREATED,
      prompt: [{ type: "text", text: "Long job" }],
      _meta: { [HGW_META_KEY]: {} },
    })
    await waitFor(() => expect(test.start).toHaveBeenCalledTimes(1))
    let closed = false
    const closing = test.agent
      .request(methods.agent.session.close, { sessionId: CREATED })
      .then(() => (closed = true))
    await settled()
    expect(closed).toBe(false)
    admission.release()

    await sent
    const source = test.sources[0]
    await waitFor(() => expect(source?.stop).toHaveBeenCalledTimes(1))
    expect(closed).toBe(false)
    source?.emit({ kind: TurnEventKind.TurnEnded })
    await closing
    test.close()
  })

  it("writes the Session model a config option selects and tells every browser on the Session", async () => {
    const test = await harness()
    await test.list()
    await open(test)
    const other = await openInSecondTab(test)

    const written = await test.agent.request(
      methods.agent.session.setConfigOption,
      { sessionId: SESSION, configId: "model", type: "id", value: "opus" }
    )

    expect(test.updateModel).toHaveBeenCalledWith(AGENT, SESSION, {
      selectedId: "opus",
    })
    expect(written).toMatchObject({
      configOptions: [{ configId: "model", currentValue: "opus" }],
    })
    await other.recorder.wait(selects("opus"), "the switched model options")
    test.close()
    other.close()
  })

  // `offers` decides which writes an option takes; this proves its refusal
  // reaches the wire and changes nothing.
  it("refuses a config write of a model the Session does not offer, changing nothing", async () => {
    const test = await harness()
    await test.list()
    await open(test)

    await expect(
      test.agent.request(methods.agent.session.setConfigOption, {
        sessionId: SESSION,
        configId: "model",
        type: "id",
        value: "gpt",
      })
    ).rejects.toMatchObject(INVALID_PARAMS)
    expect(test.updateModel).not.toHaveBeenCalled()
    test.close()
  })

  // ACP has a Session active on a connection from a create or resume there
  // that succeeded until its close; a prompt or config write of any other is
  // `-32002`, naming it.
  it.each([
    ["it only listed", async () => undefined],
    [
      "it closed",
      async (test: Awaited<ReturnType<typeof harness>>) => {
        await open(test)
        await test.agent.request(methods.agent.session.close, {
          sessionId: SESSION,
        })
      },
    ],
    [
      "it parted",
      async (test: Awaited<ReturnType<typeof harness>>) => {
        await open(test)
        await test.agent.request(HGW_METHODS.session.part, {
          sessionId: SESSION,
        })
      },
    ],
    [
      "its resume failed",
      async (test: Awaited<ReturnType<typeof harness>>) => {
        test.faults.failOnce("history")
        await expect(
          open(test, { replayFrom: { type: "start" } })
        ).rejects.toThrow()
      },
    ],
  ])(
    "refuses a prompt and a config write of a Session %s, naming it",
    async (_label, leave) => {
      const test = await harness()
      await test.list()
      await leave(test)

      for (const request of [
        prompt(test, "Summarize"),
        test.agent.request(methods.agent.session.setConfigOption, {
          sessionId: SESSION,
          configId: "model",
          type: "id",
          value: "opus",
        }),
      ])
        await expect(request).rejects.toMatchObject({
          code: notFound().code,
          data: { sessionId: SESSION },
        })
      expect(test.start).not.toHaveBeenCalled()
      expect(test.updateModel).not.toHaveBeenCalled()
      test.close()
    }
  )

  // ACP has the writer sent the switch's own update before its answer, and
  // the changes that follow after it.
  it("restates the model options to the browser that changed them before the answer, and context usage after it", async () => {
    const test = await harness()
    await test.list()
    await test.agent.request(methods.agent.session.resume, {
      sessionId: SESSION,
      cwd: "/",
    })
    await usageOf(test)

    await test.agent.request(methods.agent.session.setConfigOption, {
      sessionId: SESSION,
      configId: "model",
      type: "id",
      value: "opus",
    })
    test.recorder.add({ method: "switch-answered", params: undefined })

    // The window's size belongs to the model, so a switch owes a fresh reading.
    await usageOf(test, 2)
    await settled()
    const order = test.recorder.entries.map((entry) =>
      entry.method === "switch-answered"
        ? entry.method
        : selects("opus")(entry)
          ? "config_option_update"
          : JSON.stringify(entry.params).includes("usage_update")
            ? "usage_update"
            : undefined
    )
    expect(order.filter(Boolean)).toEqual([
      "usage_update",
      "config_option_update",
      "switch-answered",
      "usage_update",
    ])
    test.close()
  })

  it("reports context usage on resume so a returning composer has a window", async () => {
    const test = await harness()
    await test.list()

    await test.agent.request(methods.agent.session.resume, {
      sessionId: SESSION,
      cwd: "/",
    })

    expect(await usageOf(test)).toMatchObject({
      sessionId: SESSION,
      update: {
        sessionUpdate: "usage_update",
        used: 1_200,
        size: 20_000,
        _meta: { [HGW_META_KEY]: { source: "provider-usage" } },
      },
    })
    test.close()
  })

  it("writes the resume response before the usage it pushes, however slow the provider reads", async () => {
    // A real provider answers the model catalog in its own time. The browser
    // starts listening for a Session's updates only once the resume response
    // arrives, so a reading that overtakes the response is simply lost.
    const test = await harness({
      beforeModels: () => new Promise((resolve) => setTimeout(resolve, 50)),
    })
    await test.list()

    await test.agent.request(methods.agent.session.resume, {
      sessionId: SESSION,
      cwd: "/",
    })
    test.recorder.add({ method: "resume-resolved", params: undefined })

    await usageOf(test)
    const order = test.recorder.entries.map((entry) =>
      entry.method === "resume-resolved"
        ? entry.method
        : JSON.stringify(entry.params).includes("usage_update")
          ? "usage_update"
          : undefined
    )
    expect(order.filter(Boolean)).toEqual(["resume-resolved", "usage_update"])
    test.close()
  })

  it("reads a resume's setup beside its replay, and answers with it after the replay", async () => {
    const page = gate()
    const test = await harness({ beforeHistory: () => page.held })
    await test.list()

    const resumed = test.agent.request(methods.agent.session.resume, {
      sessionId: SESSION,
      cwd: "/",
      replayFrom: { type: "start" },
    })
    await waitFor(() => expect(test.faults.calls("models")).toHaveLength(1))
    expect(test.faults.calls("workspaceCapabilities")).toHaveLength(1)
    page.release()

    expect(await resumed).toMatchObject(ANSWERED_SETUP)
    test.close()
  })

  it("defers the reading a resumed Session cannot take yet", async () => {
    const test = await harness({ context: coldWindow(3) })
    await test.list()
    useUsageTimers()
    vi.spyOn(Math, "random").mockReturnValue(0.5)
    try {
      await test.agent.request(methods.agent.session.resume, {
        sessionId: SESSION,
        cwd: "/",
      })

      // The first two reads find a provider still building its agent; the
      // backoff waits its first two steps before the third one succeeds.
      const backoff =
        backoffDelay(0, READING_BACKOFF) + backoffDelay(1, READING_BACKOFF)
      await vi.advanceTimersByTimeAsync(backoff - 1)
      expect(usages(test.recorder)).toEqual([])

      await vi.advanceTimersByTimeAsync(1)
      expect(usages(test.recorder)).toMatchObject([
        {
          sessionId: SESSION,
          update: { sessionUpdate: "usage_update", used: 1_200, size: 20_000 },
        },
      ])

      // One reading settles the report: nothing is pending and nothing repeats.
      await vi.advanceTimersByTimeAsync(60_000)
      expect(usages(test.recorder)).toHaveLength(1)
      expect(vi.getTimerCount()).toBe(0)
      test.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it("leaves the last reading standing when the provider cannot report usage", async () => {
    const test = await harness({ context: coldWindow(Infinity) })
    await test.list()
    useUsageTimers()
    try {
      await test.agent.request(methods.agent.session.resume, {
        sessionId: SESSION,
        cwd: "/",
      })
      await vi.advanceTimersByTimeAsync(60_000)

      // An unreadable window is not an outcome the operator is owed a notice
      // about, and no reading is sent rather than one claiming an empty context.
      // The backoff gives up after its budget instead of retrying forever.
      expect(usages(test.recorder)).toEqual([])
      expect(
        test.recorder.of(HGW_METHODS.notify.error).map((entry) => entry.params)
      ).toEqual([])
      expect(vi.getTimerCount()).toBe(0)
      test.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it("drops a deferred reading once the client closes the Session", async () => {
    const test = await harness({ context: coldWindow(2) })
    await test.list()
    useUsageTimers()
    try {
      await test.agent.request(methods.agent.session.resume, {
        sessionId: SESSION,
        cwd: "/",
      })
      await vi.advanceTimersByTimeAsync(0)

      await test.agent.request(methods.agent.session.close, {
        sessionId: SESSION,
      })

      // A left member has no client to report a window to, so closing
      // the Session cancels the deferred attempt instead of leaving it pending.
      expect(vi.getTimerCount()).toBe(0)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(usages(test.recorder)).toEqual([])
      test.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it("replaces a deferred reading with the one a later trigger takes", async () => {
    const test = await harness({ context: coldWindow(2) })
    await test.list()
    useUsageTimers()
    try {
      await test.agent.request(methods.agent.session.resume, {
        sessionId: SESSION,
        cwd: "/",
      })
      await vi.advanceTimersByTimeAsync(0)
      expect(usages(test.recorder)).toEqual([])

      await test.agent.request(methods.agent.session.setConfigOption, {
        sessionId: SESSION,
        configId: "model",
        type: "id",
        value: "opus",
      })
      await vi.advanceTimersByTimeAsync(0)

      // The model switch takes the reading the resume was still waiting for, so
      // the deferred attempt is cancelled rather than left to report a second.
      expect(usages(test.recorder)).toHaveLength(1)
      expect(vi.getTimerCount()).toBe(0)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(usages(test.recorder)).toHaveLength(1)
      test.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it("brings every operator browser its usage and model options once on joining and once after each switch", async () => {
    const test = await harness({ providerIds: true })
    await test.list()
    await open(test)
    await usageOf(test)
    const other = await openInSecondTab(test)
    await usageOf(other)

    await prompt(test, "Summarize")
    await waitFor(() => expect(test.start).toHaveBeenCalledTimes(1))
    const source = test.sources[0]
    source?.emit(turnStarted())
    source?.emit({ kind: TurnEventKind.ModelChanged, modelId: "opus" })
    source?.emit({
      kind: TurnEventKind.MessageChunk,
      messageId: "assistant-1",
      text: "Done",
    })
    source?.emit({ kind: TurnEventKind.TurnEnded })
    for (const browser of [test, other]) {
      await browser.recorder.wait(endedTurn, "the turn to end")
      await usageOf(browser, 2)
    }

    await test.agent.request(methods.agent.session.setConfigOption, {
      sessionId: SESSION,
      configId: "model",
      type: "id",
      value: "sonnet",
    })
    await usageOf(test, 3)
    await usageOf(other, 3)
    await settled()

    // One reading of each on joining, one after the switch the turn made, and
    // one after the config change, which moved both for every browser on the
    // Session.
    for (const browser of [test, other]) {
      expect(usages(browser.recorder)).toHaveLength(3)
      const options = updates(browser.recorder).filter((update) =>
        JSON.stringify(update).includes("config_option_update")
      )
      expect(options).toHaveLength(3)
      // The switch restates the options with the model the provider moved to.
      expect(options[1]).toMatchObject({
        update: {
          sessionUpdate: "config_option_update",
          configOptions: [{ configId: "model", currentValue: "opus" }],
        },
      })
    }
    test.close()
    other.close()
  })

  it("renames a Session for every browser on it, leaving the one that renamed it no membership", async () => {
    const test = await harness()
    await test.list()
    const other = await openInSecondTab(test)
    const clock = useFakeClock()

    await test.agent.request(HGW_METHODS.session.update, {
      sessionId: SESSION,
      title: "Renamed",
    })

    expect(test.updateSession).toHaveBeenCalledWith(AGENT, SESSION, {
      title: "Renamed",
    })
    const renamed = await other.recorder.wait(
      (entry) => JSON.stringify(entry.params).includes("Renamed"),
      "the renamed row"
    )
    expect(renamed.params).toMatchObject({
      sessionId: SESSION,
      update: {
        sessionUpdate: "session_info_update",
        title: "Renamed",
        _meta: { [HGW_META_KEY]: { agentId: AGENT, status: "idle" } },
      },
    })
    // A membership the rename made would wait out its join deadline.
    await clock.advance(30_000)
    expect(
      test.logs.transitions({ owner: "membership", sessionId: SESSION })
    ).not.toContainEqual(["joining", "detached"])
    test.close()
    other.close()
  })

  it("pins a Session, shows the browser that pinned it the row once, and asks it to relist", async () => {
    const test = await harness()
    await test.list()
    await open(test)
    await test.recorder.wait(
      (entry) => JSON.stringify(entry.params).includes("session_info"),
      "the Session's row"
    )
    const from = test.recorder.entries.length

    await test.agent.request(HGW_METHODS.session.update, {
      sessionId: SESSION,
      pinned: true,
    })
    await settled()

    expect(test.updateSession).toHaveBeenCalledWith(AGENT, SESSION, {
      pinned: true,
    })
    expect(rowsSince(test.recorder, from)).toMatchObject([
      {
        sessionId: SESSION,
        update: {
          sessionUpdate: "session_info_update",
          _meta: { [HGW_META_KEY]: { agentId: AGENT, pinned: true } },
        },
      },
    ])
    expect(relists(test.recorder)).toHaveLength(1)
    test.close()
  })

  it("asks for a relist after archiving a Session but not after renaming one", async () => {
    const test = await harness()
    await test.list()

    await test.agent.request(HGW_METHODS.session.update, {
      sessionId: SESSION,
      archived: true,
    })
    await settled()

    expect(test.updateSession).toHaveBeenCalledWith(AGENT, SESSION, {
      archived: true,
    })
    expect(relists(test.recorder)).toHaveLength(1)

    await test.agent.request(HGW_METHODS.session.update, {
      sessionId: SESSION,
      title: "Renamed",
    })
    await settled()

    // A title leaves the catalog's membership and order alone.
    expect(relists(test.recorder)).toHaveLength(1)
    test.close()
  })

  it("deletes a Session, asking every operator connection to relist and telling every other member it is gone", async () => {
    const test = await harness()
    await test.list()
    await open(test)
    const other = await openInSecondTab(test)

    await test.agent.request(methods.agent.session.delete, {
      sessionId: SESSION,
    })
    await other.recorder.wait(
      (entry) => entry.method === HGW_METHODS.notify.error,
      "the Session gone"
    )
    await settled()

    expect(test.deleteSession).toHaveBeenCalledWith(AGENT, SESSION)
    expect(relists(test.recorder)).toHaveLength(1)
    expect(relists(other.recorder)).toHaveLength(1)
    expect(other.recorder.of(HGW_METHODS.notify.error)).toEqual([
      {
        method: HGW_METHODS.notify.error,
        params: { sessionId: SESSION, code: "not_found", message: "not_found" },
      },
    ])
    // The deleter left the Session as its close would: told nothing more.
    expect(test.recorder.of(HGW_METHODS.notify.error)).toEqual([])
    // The shared address cannot tell whose Session it never listed, so it
    // holds none by that id: ACP has such a delete succeed silently.
    await expect(
      test.agent.request(methods.agent.session.delete, {
        sessionId: "session-unlisted",
      })
    ).resolves.toEqual({})
    expect(test.deleteSession).toHaveBeenCalledTimes(1)
    test.close()
    other.close()
  })

  // As ACP deletes a Session active anywhere: closed first, then deleted, so
  // no runtime is asked to delete one still running.
  it("deletes a Session while its turn runs once the turn stopped and every member was shown its end", async () => {
    const test = await harness()
    await test.list()
    await open(test)
    const other = await openInSecondTab(test)
    await liveTurn(test, [test, other])

    const deleting = test.agent.request(methods.agent.session.delete, {
      sessionId: SESSION,
    })
    await waitFor(() => expect(test.sources[0]?.stop).toHaveBeenCalledOnce())
    await settled()
    expect(test.deleteSession).not.toHaveBeenCalled()
    test.sources[0]?.emit({ kind: TurnEventKind.TurnEnded })

    await expect(deleting).resolves.toEqual({})
    expect(test.deleteSession).toHaveBeenCalledWith(AGENT, SESSION)
    await other.recorder.wait(
      (entry) => entry.method === HGW_METHODS.notify.error,
      "the Session gone"
    )
    for (const { recorder } of [test, other])
      expect(flow(recorder).at(-1)).toBe("state idle")
    const ended = other.recorder.entries.findIndex(endedTurn)
    const gone = other.recorder.entries.findIndex(
      (entry) => entry.method === HGW_METHODS.notify.error
    )
    expect(ended).toBeGreaterThanOrEqual(0)
    expect(ended).toBeLessThan(gone)
    test.close()
    other.close()
  })

  // A delete that fails changes nothing, as a failed close changes nothing.
  it("keeps the deleter on the Session when its runtime refuses the delete", async () => {
    const test = await harness({ providerIds: true })
    await test.list()
    await open(test)
    test.deleteSession.mockRejectedValueOnce(new Error("Dashboard down"))

    await expect(
      test.agent.request(methods.agent.session.delete, { sessionId: SESSION })
    ).rejects.toMatchObject({ code: RequestError.internalError().code })
    // The deleter is still a member: it prompts, and its turn reaches it.
    await prompt(test, "Summarize")
    await waitFor(() => expect(test.start).toHaveBeenCalledOnce())
    reply(test.sources[0], "Still here")
    await test.recorder.wait(said("Still here"), "the turn's words")
    test.close()
  })

  // One deadline bounds the whole delete, its runtime call too, so the
  // browser is answered before it gives the request up.
  it("answers a delete its runtime does not confirm in time as unconfirmed, and tells the deleter once it lands", async () => {
    const test = await harness()
    await test.list()
    await open(test)
    const landing = Promise.withResolvers<void>()
    test.deleteSession.mockImplementationOnce(() => landing.promise)
    const clock = useFakeClock()

    const deleting = test.agent
      .request(methods.agent.session.delete, { sessionId: SESSION })
      .catch((cause: unknown) => cause)
    await clock.advance(CLOSE_DEADLINE_MS)
    expect(await deleting).toMatchObject({
      code: HGW_JSONRPC_ERRORS.uncertainMutation,
    })
    expect(test.recorder.of(HGW_METHODS.notify.error)).toEqual([])

    // Answered that it may not have, the deleter hears it gone once it lands.
    landing.resolve()
    await clock.advance(0)
    expect(test.recorder.of(HGW_METHODS.notify.error)).toEqual([
      {
        method: HGW_METHODS.notify.error,
        params: { sessionId: SESSION, code: "not_found", message: "not_found" },
      },
    ])
    test.close()
  })

  // ACP fails a later request for a deleted Session, a resume included, with
  // -32002; Hermes would make the draft anew for a resume of its key.
  it("discards nothing of a created Session once its delete removed it, and finds it gone after", async () => {
    const test = await harness()
    await test.create()
    const clock = useFakeClock()

    await test.agent.request(methods.agent.session.delete, {
      sessionId: CREATED,
    })
    await clock.advance(UNPROMPTED_IDLE_MS)

    expect(test.deleteSession).toHaveBeenCalledWith(AGENT, CREATED)
    expect(test.discardSession).not.toHaveBeenCalled()
    // A client that still holds it names its Agent, as one that never
    // listed it does.
    await expect(
      test.agent.request(methods.agent.session.resume, {
        sessionId: CREATED,
        cwd: "/",
        replayFrom: { type: "start" },
        _meta: { [HGW_META_KEY]: { agentId: AGENT } },
      })
    ).rejects.toMatchObject({ code: notFound().code })
    expect(test.history).not.toHaveBeenCalled()
    test.close()
  })

  it.each([
    {
      marks: "read at once, ending what this connection kept unread",
      unread: false,
      refusal: undefined,
      kept: [],
      reexposed: [[AGENT, SESSION]],
    },
    {
      marks: "unread, kept so for this connection first",
      unread: true,
      refusal: undefined,
      kept: [[AGENT, SESSION]],
      reexposed: [],
    },
    {
      marks: "unread, keeping nothing once the runtime refuses",
      unread: true,
      refusal: new Error("Upstream request failed"),
      kept: [[AGENT, SESSION]],
      reexposed: [[AGENT, SESSION]],
    },
  ])(
    "marks a Session $marks, and tells the runtime",
    async ({ unread, refusal, kept, reexposed }) => {
      const test = await harness()
      await test.list()
      if (refusal) test.updateSession.mockRejectedValueOnce(refusal)

      const updating = test.agent.request(HGW_METHODS.session.update, {
        sessionId: SESSION,
        unread,
      })
      await (refusal
        ? expect(updating).rejects.toMatchObject({
            code: RequestError.internalError().code,
          })
        : expect(updating).resolves.toEqual({}))

      expect(test.updateSession).toHaveBeenCalledWith(AGENT, SESSION, {
        unread,
      })
      expect(test.readState.keepUnread.mock.calls).toEqual(kept)
      expect(test.readState.reexpose.mock.calls).toEqual(reexposed)
      // No acknowledgement already on its way may read it again, and the
      // write is settled before a fresh exposure starts.
      const [written] = test.updateSession.mock.invocationCallOrder
      for (const order of test.readState.keepUnread.mock.invocationCallOrder)
        expect(order).toBeLessThan(written!)
      for (const order of test.readState.reexpose.mock.invocationCallOrder)
        expect(order).toBeGreaterThan(written!)
      test.close()
    }
  )

  describe("a prompt sent during a turn", () => {
    const send = (
      test: Awaited<ReturnType<typeof harness>>,
      text: string,
      cancellationSignal?: AbortSignal
    ) =>
      test.agent.request(
        methods.agent.session.prompt,
        {
          sessionId: CREATED,
          prompt: [{ type: "text", text }],
          _meta: { [HGW_META_KEY]: { clientId: `client-${text}` } },
        },
        cancellationSignal ? { cancellationSignal } : {}
      )
    const listed = (recorder: Recorder) =>
      recorder.of(HGW_METHODS.notify.waiting).at(-1)?.params

    /** Two browsers on a running turn, the first with a prompt waiting. */
    async function waiting() {
      const runtime = fakePromptQueue()
      const test = await harness({ queue: runtime.queue })
      await test.create()
      await send(test, "first")
      const other = await test.connect("connection-2")
      await other.list()
      await other.agent.request(methods.agent.session.resume, {
        sessionId: CREATED,
        cwd: "/",
        replayFrom: { type: "start" },
      })
      const cancel = new AbortController()
      const second = send(test, "second", cancel.signal)
      second.catch(() => undefined)
      await waitFor(() => expect(runtime.waiting.has("second")).toBe(true))
      return { runtime, test, other, second, cancel }
    }

    it("lists on every device, and shows in the turn on each once inserted", async () => {
      const { runtime, test, other, second } = await waiting()
      const row = {
        id: "second",
        text: "second",
        clientId: "client-second",
        withdrawable: true,
      }
      await waitFor(() =>
        expect([test, other].map(({ recorder }) => listed(recorder))).toEqual([
          { sessionId: CREATED, waiting: [row] },
          { sessionId: CREATED, waiting: [row] },
        ])
      )
      test.sources[0]?.emit({
        kind: TurnEventKind.PromptInserted,
        promptId: "second",
        messageId: "stored-second",
        text: "second",
      })
      runtime.insert("second")
      await expect(second).resolves.toEqual({ messageId: "stored-second" })
      for (const { recorder } of [test, other])
        await recorder.wait(said("stored-second"), "the inserted prompt")
      await waitFor(() =>
        expect(listed(other.recorder)).toEqual({
          sessionId: CREATED,
          waiting: [],
        })
      )
      test.close()
      other.close()
    })

    it("is taken back by any device, and by its sender's cancel", async () => {
      const { runtime, test, other, second, cancel } = await waiting()
      const withdraw = () =>
        other.agent.request(HGW_METHODS.session.withdraw, {
          sessionId: CREATED,
          promptId: "second",
        })
      await expect(withdraw()).resolves.toEqual({ status: "withdrawn" })
      await expect(second).rejects.toMatchObject({ code: -32800 })
      await expect(withdraw()).resolves.toEqual({ status: "inserted" })
      const third = send(test, "third", cancel.signal)
      third.catch(() => undefined)
      await waitFor(() => expect(runtime.waiting.has("third")).toBe(true))
      cancel.abort()
      await expect(third).rejects.toMatchObject({ code: -32800 })
      expect(runtime.waiting.size).toBe(0)
      test.close()
      other.close()
    })

    it("outlives the connection that sent it", async () => {
      const { runtime, test, other } = await waiting()
      test.close()
      await other.agent.request(methods.agent.session.list, {})
      expect([...runtime.waiting.keys()]).toEqual(["second"])
      other.close()
    })
  })

  it("steers only the run a browser follows, and reports the delivery", async () => {
    const opening = gate()
    const test = await harness({ beforeHistory: () => opening.held })
    await test.create()
    await test.agent.request(methods.agent.session.prompt, {
      sessionId: CREATED,
      prompt: [{ type: "text", text: "Start" }],
      _meta: { [HGW_META_KEY]: {} },
    })
    // A message this connection sends reads a Session it kept unread.
    expect(test.readState.reexpose.mock.calls).toEqual([[AGENT, CREATED]])
    await waitFor(() => expect(test.start).toHaveBeenCalledTimes(1))
    test.sources[0]?.emit(turnStarted())
    await waitFor(() =>
      expect(
        test.coordinator.state({
          agentId: AGENT,
          providerSessionId: providerSessionId(CREATED),
        })
      ).toBe("running")
    )
    // A browser still opening the Session follows no turn, so it steers none.
    const other = await test.connect("connection-2")
    await other.list()
    const opened = other.agent.request(methods.agent.session.resume, {
      sessionId: CREATED,
      cwd: "/",
      replayFrom: { type: "start" },
    })
    await waitFor(() => expect(test.history).toHaveBeenCalled())
    await expect(
      other.agent.request(HGW_METHODS.session.steer, {
        sessionId: CREATED,
        requestId: "steer-0",
        text: "Stop there",
      })
    ).rejects.toMatchObject({ code: HGW_JSONRPC_ERRORS.turnInProgress })
    opening.release()
    await opened

    const steered = await test.agent.request(HGW_METHODS.session.steer, {
      sessionId: CREATED,
      requestId: "steer-1",
      text: "Also check the tests",
    })

    expect(steered).toEqual({ status: "steered" })
    // A steer is a message too; a refused one is none.
    expect(test.readState.reexpose.mock.calls).toEqual([
      [AGENT, CREATED],
      [AGENT, CREATED],
    ])
    // The steer goes out as the user message it adds to the turn.
    const accepted = await test.recorder.wait(
      said("steer-1"),
      "the steer acknowledgement"
    )
    expect(accepted.params).toMatchObject({
      sessionId: CREATED,
      update: {
        sessionUpdate: "user_message",
        messageId: "steer-1",
        content: [{ type: "text", text: "Also check the tests" }],
        _meta: { [HGW_META_KEY]: { delivery: "steered" } },
      },
    })
    test.close()
    other.close()
  })

  it("reports Session focus and blur to read state, and a report naming no Session as no change", async () => {
    const test = await harness()
    await test.list()

    await test.agent.request(HGW_METHODS.session.focus, { sessionId: SESSION })
    expect(test.readState.focus).toHaveBeenCalledWith(AGENT, SESSION)
    // The report the browser probes its link with.
    await expect(
      test.agent.request(HGW_METHODS.session.focus, {})
    ).resolves.toEqual({})
    expect(test.readState.focus).toHaveBeenCalledTimes(1)
    expect(test.readState.blur).not.toHaveBeenCalled()
    expect(test.presence.set).toHaveBeenCalledTimes(1)
    await test.agent.request(HGW_METHODS.session.focus, { sessionId: null })
    expect(test.readState.blur).toHaveBeenCalled()
    test.close()
  })

  it.each([
    [
      "an exposed Session",
      { sessionId: SESSION },
      { sessionId: SESSION, foreground: true, idle: false },
      "focus",
    ],
    [
      "a background, idle workspace as reported",
      { sessionId: SESSION, foreground: false, idle: true },
      { sessionId: SESSION, foreground: false, idle: true },
      "focus",
    ],
    [
      "a foreground workspace showing no Session, and still blurs",
      { sessionId: null, foreground: true },
      { sessionId: null, foreground: true, idle: false },
      "blur",
    ],
  ] as const)(
    "records the presence of %s",
    async (_case, params, presence, readState) => {
      const test = await harness()
      await test.list()

      await test.agent.request(HGW_METHODS.session.focus, params)

      expect(test.presence.set).toHaveBeenCalledWith(
        PRINCIPAL,
        CONNECTION,
        presence
      )
      expect(test.readState[readState]).toHaveBeenCalled()
      test.close()
    }
  )

  it("acknowledges an exposure once, however often its heartbeat repeats it", async () => {
    const test = await harness()
    await test.list()

    await test.agent.request(HGW_METHODS.session.focus, { sessionId: SESSION })
    await test.agent.request(HGW_METHODS.session.focus, { sessionId: SESSION })
    await test.agent.request(HGW_METHODS.session.focus, {
      sessionId: SESSION,
      foreground: true,
      idle: false,
    })

    expect(test.presence.set).toHaveBeenCalledTimes(3)
    expect(test.readState.focus).toHaveBeenCalledTimes(1)
    test.close()
  })

  it("forgets this connection's presence when it closes", async () => {
    const test = await harness()
    await test.agent.request(HGW_METHODS.session.focus, { sessionId: SESSION })
    expect(test.presence.set).toHaveBeenCalled()

    test.close()

    await waitFor(() =>
      expect(test.presence.clear).toHaveBeenCalledWith(PRINCIPAL, CONNECTION)
    )
  })

  it("hydrates the connection with the activity snapshot", async () => {
    const event: HgwActivityNotification = {
      type: "turn-started",
      agentId: AGENT,
      sessionId: SESSION,
      occurredAt: NOW,
      turnId: "lifecycle-1",
    }
    const test = await harness({ activity: [event] })

    const hydrated = await test.recorder.wait(
      (entry) => entry.method === HGW_METHODS.notify.activity,
      "an activity notification"
    )

    expect(hydrated.params).toEqual(event)
    test.publishActivity({ ...event, turnId: "lifecycle-2" })
    await test.recorder.wait(
      (entry) => JSON.stringify(entry.params).includes("lifecycle-2"),
      "an update carrying lifecycle-2"
    )
    test.close()
  })

  it("starts a prompt once the coordinator settled the uncertain turn before it", async () => {
    const test = await harness({ providerIds: true })
    await test.list()
    await open(test)
    await prompt(test, "Long job")
    await waitFor(() => expect(test.start).toHaveBeenCalledTimes(1))
    const lost = test.sources[0]
    // Recovered, the provider reports the lost turn ended.
    const recovered = new EventSource()
    recovered.emit({ kind: TurnEventKind.TurnEnded })
    test.sources.push(recovered)
    lost?.emit(turnStarted())
    lost?.emit({
      kind: TurnEventKind.TurnFailed,
      message: "the transport dropped",
      code: "HGW_CONNECTION_INTERRUPTED",
    })
    lost?.finish()
    await waitFor(() => expect(test.coordinator.state(test.scope)).toBe("idle"))

    await prompt(test, "Again")

    expect(test.start).toHaveBeenCalledTimes(2)
    test.close()
  })

  it("makes one turn of a prompt its client repeats after reconnecting", async () => {
    const test = await harness({ providerIds: true })
    await test.list()
    await open(test)
    const attachmentStageId = test.attachmentStages.create(AGENT, SESSION, {
      public: [],
      appendTo: (text) => text,
      cleanup: async () => undefined,
    })
    const meta = { clientId: "send-1", attachmentStageId }
    const messageId = await prompt(test, "Summarize", SESSION, meta)
    // The reconnected browser sends again what it never saw answered, naming
    // the stage the first send took.
    const other = await test.connect("connection-2")
    await other.list()
    await open(other)

    expect(await prompt(other, "Summarize", SESSION, meta)).toBe(messageId)
    await replyWhileWatched(test.sources[0], "Done", [test, other])
    expect(test.start).toHaveBeenCalledTimes(1)
    expect(prompts(test.recorder)).toHaveLength(1)
    expect(prompts(other.recorder)).toHaveLength(1)
    test.close()
    other.close()
  })

  it("refuses a prompt while a turn is in progress", async () => {
    const test = await harness()
    await test.create()
    await test.agent.request(methods.agent.session.prompt, {
      sessionId: CREATED,
      prompt: [{ type: "text", text: "First" }],
      _meta: { [HGW_META_KEY]: {} },
    })
    await waitFor(() => expect(test.start).toHaveBeenCalledTimes(1))

    await expect(
      test.agent.request(methods.agent.session.prompt, {
        sessionId: CREATED,
        prompt: [{ type: "text", text: "Second" }],
        _meta: { [HGW_META_KEY]: {} },
      })
    ).rejects.toMatchObject({ code: HGW_JSONRPC_ERRORS.turnInProgress })
    expect(test.start).toHaveBeenCalledTimes(1)
    test.close()
  })

  it("withdraws a request the provider no longer holds and drops its reply", async () => {
    const answer = Promise.withResolvers<RequestPermissionResponse>()
    const withdrawal = Promise.withResolvers<AbortSignal>()
    const test = await harness({
      permission: (_params, signal) => {
        withdrawal.resolve(signal)
        return answer.promise
      },
      subscribeTurns: () => () => undefined,
    })
    await test.create()
    await promptAsking(test, "Delete it", [APPROVAL], CREATED)
    await test.recorder.wait(
      (entry) => entry.method === methods.client.session.requestPermission,
      "the permission request"
    )

    // The provider authoritatively clears the recovered wait.
    await test.agent.request(methods.agent.session.resume, {
      sessionId: CREATED,
      cwd: "/",
    })
    await waitFor(() => expect(test.discover).toHaveBeenCalled())
    const signal = await withdrawal.promise
    await waitFor(() => expect(signal.aborted).toBe(true))
    answer.resolve({ outcome: { outcome: "selected", optionId: "once" } })

    await settled()
    expect(test.recorder.of(HGW_METHODS.notify.error)).toEqual([])
    expect(test.start).toHaveBeenCalledTimes(1)
    test.close()
  })

  it("reports nothing for a browser that left with a request outstanding", async () => {
    // A server→client request the operator never answered rejects when the tab
    // carrying it closes. That is the operator moving on, not a failure this
    // deployment has to answer for, and reporting it as one buries the failures
    // that are real.
    const answer = Promise.withResolvers<RequestPermissionResponse>()
    const test = await harness({ permission: () => answer.promise })
    await test.create()
    await promptAsking(test, "Delete it", [APPROVAL], CREATED)
    await test.recorder.wait(
      (entry) => entry.method === methods.client.session.requestPermission,
      "the permission request"
    )

    test.close()
    // Long enough for the abandoned request to reject and settle its handlers.
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(test.logged()).not.toContainEqual(
      expect.objectContaining({ event: "acp.error" })
    )
  })

  it("logs the connection, its Session's membership, the Stop it received, and the reply it settled", async () => {
    const test = await harness()
    await test.create()
    await promptAsking(test, "Delete it", [APPROVAL], CREATED)
    await waitFor(() => expect(test.start).toHaveBeenCalledTimes(2))

    await test.agent.notify(methods.agent.session.cancel, {
      sessionId: CREATED,
    })
    await waitFor(() =>
      expect(test.logged()).toContainEqual({
        event: "acp.turn.cancel",
        connectionId: "connection-1",
        role: "operator",
        sessionId: CREATED,
      })
    )

    expect(test.logged()).toContainEqual({
      event: "acp.connection.opened",
      connectionId: "connection-1",
      role: "operator",
    })
    expect(test.logs.records()).toContainEqual(
      expect.objectContaining({
        message: "membership.transition",
        fields: expect.objectContaining({
          connectionId: "connection-1",
          sessionId: CREATED,
          to: "joined",
        }),
      })
    )
    expect(test.logged()).toContainEqual({
      event: "membership.request.answered",
      connectionId: "connection-1",
      role: "operator",
      sessionId: CREATED,
      requestId: "approval-1",
      status: "resolved",
    })

    test.close()
    await waitFor(() =>
      expect(test.logged()).toContainEqual({
        event: "acp.connection.closed",
        connectionId: "connection-1",
        role: "operator",
      })
    )
  })

  it("logs the code and message a failed run reported, not only its class", async () => {
    const test = await harness()
    await test.create()
    await test.agent.request(methods.agent.session.prompt, {
      sessionId: CREATED,
      prompt: [{ type: "text", text: "Long job" }],
      _meta: { [HGW_META_KEY]: {} },
    })
    await waitFor(() => expect(test.start).toHaveBeenCalledTimes(1))
    const source = test.sources[0]
    source?.emit(turnStarted())
    source?.emit({
      kind: TurnEventKind.TurnFailed,
      message: "the transport dropped",
      code: "HGW_CONNECTION_INTERRUPTED",
    })
    source?.finish()

    // The gateway mints the run id the browser sees, so the line reports that one.
    await waitFor(() =>
      expect(test.logged()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            event: "acp.turn.failed",
            connectionId: "connection-1",
            sessionId: CREATED,
            state: "unknown",
            errorCode: "HGW_CONNECTION_INTERRUPTED",
            message: "the transport dropped",
            turnId: expect.any(String),
          }),
        ])
      )
    )
    test.close()
  })
})

const QUESTION: PendingRequest = {
  requestId: "question-1",
  kind: PendingRequestKind.Elicitation,
  message: "Which one?",
}

const APPROVAL: PendingRequest = {
  requestId: "approval-1",
  kind: PendingRequestKind.Permission,
  message: "permission-required",
}

describe("Agent updates", () => {
  const entry = {
    summary: { kind: "ready" as const, id: AGENT, name: "Researcher" },
    visibility: "hidden" as const,
    selectable: false,
    editable: true,
    avatarEditable: true,
    muteEditable: true,
    revision: "rev-2",
  }

  it("writes the fields an operator changes with the revision it observed", async () => {
    const test = await harness({
      updateAgent: async () => ({ revision: "rev-2", agent: entry }),
    })

    const result = await test.agent.request(HGW_METHODS.agents.update, {
      agentId: AGENT,
      revision: "rev-1",
      visibility: "hidden",
      avatar: null,
    })

    expect(result).toEqual({ revision: "rev-2", agent: entry })
    expect(test.updateAgent).toHaveBeenCalledWith(
      AGENT,
      { visibility: "hidden", avatar: null },
      "rev-1"
    )
    test.close()
  })

  it("refuses a malformed avatar before the runtime sees it", async () => {
    const test = await harness()

    for (const params of [
      { agentId: AGENT, revision: "rev-1", avatar: "Ring/Blue" },
      { agentId: AGENT, revision: "rev-1" },
    ])
      await expect(
        test.agent.request(HGW_METHODS.agents.update, params)
      ).rejects.toMatchObject({ code: invalidParams().code })
    expect(test.updateAgent).not.toHaveBeenCalled()
    test.close()
  })

  it("reports a field the runtime cannot store as unsupported", async () => {
    const test = await harness({
      updateAgent: async () => {
        throw new ServerAgentUpdateUnsupportedError()
      },
    })

    await expect(
      test.agent.request(HGW_METHODS.agents.update, {
        agentId: AGENT,
        revision: "rev-1",
        avatar: "ring/blue",
      })
    ).rejects.toMatchObject(INVALID_PARAMS)
    test.close()
  })
})

describe("Session channel", () => {
  it("shows an open Session another browser's prompt, then its stream", async () => {
    const test = await harness({ providerIds: true })
    await test.list()
    await open(test)
    const sent = test.recorder.entries.length
    const other = await openInSecondTab(test)
    const from = other.recorder.entries.length

    const messageId = await prompt(test, "Summarize")
    await waitFor(() => expect(test.start).toHaveBeenCalledTimes(1))
    await replyWhileWatched(test.sources[0], "Done", [other, test])

    const turn = [
      `prompt ${messageId}`,
      "state running",
      "chunk Done",
      "state idle",
    ]
    expect(flow(other.recorder, SESSION, from)).toEqual(turn)
    expect(flow(test.recorder, SESSION, sent)).toEqual(turn)
    expect(prompts(other.recorder)).toEqual([
      [{ type: "text", text: "Summarize" }],
    ])
    test.close()
    other.close()
  })

  it("answers each failure with its kind's code: a lost Session, a read past its deadline, a start nobody answered, which keeps its stage until its turn settles", async () => {
    const watchers: ServerTurnListener[] = []
    const test = await harness({
      providerIds: true,
      onStart: () => {
        throw new ServerSessionNotFoundError()
      },
      subscribeTurns: (_scope, watcher) => {
        watchers.push(watcher)
        return () => undefined
      },
    })
    await test.list()
    await open(test)

    await expect(
      test.agent.request(methods.agent.session.resume, {
        sessionId: "missing",
        cwd: "/",
      })
    ).rejects.toMatchObject({ code: -32002, data: { sessionId: "missing" } })
    await expect(prompt(test, "Summarize")).rejects.toMatchObject({
      code: -32002,
      data: { sessionId: SESSION },
    })
    // A start that found its Session gone tells its sender, who holds no
    // readings yet, and asks the runtime after it no more.
    await test.recorder.wait(
      (entry) => entry.method === HGW_METHODS.notify.error,
      "the not_found notice"
    )
    expect(test.recorder.of(HGW_METHODS.notify.error)).toEqual([
      {
        method: HGW_METHODS.notify.error,
        params: { sessionId: SESSION, code: "not_found", message: "not_found" },
      },
    ])
    expect(test.discover).not.toHaveBeenCalled()
    // The runtime reports a turn it started by itself, and the read that asks
    // for it never answers.
    await open(test)
    const clock = useFakeClock()
    test.faults.hangUntilAborted("discover")
    watchers.at(-1)?.onTurn()
    // A read past its deadline changed nothing, so it is worth trying again.
    await clock.advance(ADMISSION_DEADLINE_MS)
    expect(
      test.logs.records().filter(({ message }) => message === "channel.failed")
    ).toMatchObject([{ fields: { errorCode: "temporarily_unavailable" } }])

    // A start past its deadline may have landed: reconcile, never resend, and
    // keep what it staged while the provider may be reading it.
    test.faults.hangUntilAborted("start")
    test.recover.mockRejectedValue(new Error("provider unavailable"))
    const cleanup = vi.fn(async () => undefined)
    const attachmentStageId = test.attachmentStages.create(AGENT, SESSION, {
      public: [],
      appendTo: (text) => text,
      cleanup,
    })
    const from = test.recorder.entries.length
    const unanswered = prompt(test, "Again", SESSION, { attachmentStageId })
    await clock.advance(ADMISSION_DEADLINE_MS)
    // The provider may have taken it, so ACP owes it an id: the gateway's,
    // and the Session reports what it cannot observe as unknown.
    await expect(unanswered).resolves.toEqual(expect.any(String))
    await clock.advance(10)
    await test.recorder.wait(
      (entry) => JSON.stringify(entry.params).includes('"state":"unknown"'),
      "the unknown state"
    )
    expect(cleanup).not.toHaveBeenCalled()
    // No reconcile confirmed the turn by its deadline, so it never started.
    await clock.advance(UNCERTAINTY_DEADLINE_MS)
    expect(cleanup).toHaveBeenCalledOnce()
    await clock.advance(10)
    await test.recorder.wait(
      (entry) => JSON.stringify(entry.params).includes('"stopReason":"error"'),
      "the error stop reason"
    )
    expect(
      flow(test.recorder, SESSION, from).filter((item) =>
        item.startsWith("state")
      )
    ).toEqual(["state unknown", "state idle"])
    expect(JSON.stringify(test.recorder.entries.slice(from))).toContain(
      "HGW_OUTCOME_UNKNOWN"
    )
    test.close()
  })

  it("answers a prompt the provider refused with its error, releasing its stage and showing nobody the prompt", async () => {
    const test = await harness({
      providerIds: true,
      onStart: () => {
        throw new Error("refused")
      },
    })
    await test.list()
    await open(test)
    const other = await openInSecondTab(test)
    const cleanup = vi.fn(async () => undefined)
    const attachmentStageId = test.attachmentStages.create(AGENT, SESSION, {
      public: [],
      appendTo: (text) => text,
      cleanup,
    })

    await expect(
      prompt(test, "Summarize", SESSION, { attachmentStageId })
    ).rejects.toMatchObject({ code: RequestError.internalError().code })
    // The composer keeps its attachments and stages them anew.
    expect(cleanup).toHaveBeenCalledOnce()
    expect(test.recorder.of(HGW_METHODS.notify.error)).toEqual([])
    const late = await test.connect("connection-3")
    await late.list()
    await open(late)

    expect(prompts(test.recorder)).toEqual([])
    expect(prompts(other.recorder)).toEqual([])
    expect(prompts(late.recorder)).toEqual([])
    test.close()
    other.close()
    late.close()
  })

  it("lets another operator browser stop the turn", async () => {
    const test = await harness({ providerIds: true })
    await test.list()
    await open(test)
    const other = await openInSecondTab(test)
    await prompt(test, "Long job")
    await waitFor(() => expect(test.start).toHaveBeenCalledTimes(1))
    test.sources[0]?.emit(turnStarted())
    await other.recorder.wait(
      (entry) => JSON.stringify(entry.params).includes('"state":"running"'),
      'an update carrying "state":"running"'
    )

    await other.agent.notify(methods.agent.session.cancel, {
      sessionId: SESSION,
    })

    await waitFor(() => expect(test.sources[0]?.stop).toHaveBeenCalledOnce())
    test.close()
    other.close()
  })

  it("asks every browser, takes the first answer, and streams the rest to all", async () => {
    const late = gate()
    const withdrawal = Promise.withResolvers<AbortSignal>()
    const test = await harness({ providerIds: true })
    await test.list()
    await open(test)
    const other = await test.connect("connection-2", {
      permission: async (_params, signal) => {
        withdrawal.resolve(signal)
        await late.held
        return { outcome: { outcome: "selected", optionId: "once" } }
      },
    })
    await other.list()
    await open(other)
    await promptAsking(test, "Delete it", [APPROVAL])
    const asked = (entry: Recorded) =>
      entry.method === methods.client.session.requestPermission
    await other.recorder.wait(asked, "the request both browsers are asked")
    await test.recorder.wait(asked, "the request both browsers are asked")

    await waitFor(() => expect(test.start).toHaveBeenCalledTimes(2))
    await replyWhileWatched(test.sources[1], "Resumed", [other])
    expect(flow(other.recorder)).toContain("chunk Resumed")

    // The first answer withdrew the request from the other browser, so the
    // answer it gives anyway is dropped rather than refused.
    const signal = await withdrawal.promise
    await waitFor(() => expect(signal.aborted).toBe(true))
    late.release()
    await settled()
    expect(other.recorder.of(HGW_METHODS.notify.error)).toEqual([])
    expect(test.start).toHaveBeenCalledTimes(2)
    test.close()
    other.close()
  })

  it("withdraws a question from the other browser once one answers it", async () => {
    const answer = gate()
    const withdrawal = Promise.withResolvers<AbortSignal>()
    const test = await harness({
      providerIds: true,
      question: async () => {
        await answer.held
        return { action: "accept", content: {} }
      },
    })
    await test.list()
    await open(test)
    const other = await test.connect("connection-2", {
      question: (_params, signal) => {
        withdrawal.resolve(signal)
        return heldUntilWithdrawn(signal)
      },
    })
    await other.list()
    await open(other)
    await promptAsking(test, "Pick one", [QUESTION])
    const asked = (entry: Recorded) =>
      entry.method === methods.client.elicitation.create
    await other.recorder.wait(asked, "the request both browsers are asked")
    await test.recorder.wait(asked, "the request both browsers are asked")
    answer.release()

    const signal = await withdrawal.promise
    await waitFor(() => expect(signal.aborted).toBe(true))
    await waitFor(() => expect(test.start).toHaveBeenCalledTimes(2))
    await replyWhileWatched(test.sources[1], "Resumed", [other])
    expect(flow(other.recorder)).toContain("chunk Resumed")
    expect(other.recorder.of(HGW_METHODS.notify.error)).toEqual([])
    test.close()
    other.close()
  })

  // Incident 2026-09-27: a question Hermes still held across a gateway restart
  // was discovered, and each open browser followed a turn whose journal could
  // not replay the wait, so none of them was asked it.
  it("asks every open browser a question the runtime was already waiting on", async () => {
    let watcher: ServerTurnListener | undefined
    const discovered = new EventSource()
    const test = await harness({
      providerIds: true,
      subscribeTurns: (_scope, listener) => {
        watcher = listener
        return () => undefined
      },
      discover: async () => ({
        handle: discovered,
        state: "waiting-for-input",
        requests: [QUESTION],
      }),
      question: (_params, signal) => heldUntilWithdrawn(signal),
    })
    await test.list()
    const other = await test.connect("connection-2", {
      question: (_params, signal) => heldUntilWithdrawn(signal),
    })
    await other.list()
    await open(test)
    await open(other)

    watcher?.onTurn()
    discovered.emit(turnStarted())
    discovered.emit({
      kind: TurnEventKind.TurnRequiresAction,
      requests: [QUESTION],
    })
    discovered.finish()

    const asked = (entry: Recorded) =>
      entry.method === methods.client.elicitation.create
    await test.recorder.wait(asked, "the request every browser is asked")
    await other.recorder.wait(asked, "the request every browser is asked")
    test.close()
    other.close()
  })

  it("continues a two-question turn once two browsers each answer one", async () => {
    const SECOND: PendingRequest = { ...QUESTION, requestId: "question-2" }
    const withdrawn: AbortSignal[] = []
    // Neither browser answers before both were asked both questions.
    const everyoneAsked = gate()
    let asks = 0
    /**
     * Answers the question asked `mine`th, in the order the turn asks them, and
     * holds the other until it is withdrawn.
     */
    const answering = (mine: number) => {
      let asked = 0
      return (_params: unknown, signal: AbortSignal) => {
        if (++asks === 4) everyoneAsked.release()
        if (asked++ === mine)
          return everyoneAsked.held.then(() => ({
            action: "accept" as const,
            content: {},
          }))
        withdrawn.push(signal)
        return heldUntilWithdrawn(signal)
      }
    }
    const test = await harness({ providerIds: true, question: answering(0) })
    await test.list()
    await open(test)
    const other = await test.connect("connection-2", {
      question: answering(1),
    })
    await other.list()
    await open(other)
    await promptAsking(test, "Pick two", [QUESTION, SECOND])

    await waitFor(() => expect(test.start).toHaveBeenCalledTimes(2))
    expect(test.start.mock.calls[1]?.[1]).toMatchObject({
      replies: [
        { requestId: QUESTION.requestId },
        { requestId: SECOND.requestId },
      ],
    })
    // Each answer withdrew its question from the browser that held it.
    expect(withdrawn.map(({ aborted }) => aborted)).toEqual([true, true])
    await replyWhileWatched(test.sources[1], "Resumed", [test, other])
    expect(flow(test.recorder)).toContain("chunk Resumed")
    expect(flow(other.recorder)).toContain("chunk Resumed")
    expect(test.recorder.of(HGW_METHODS.notify.error)).toEqual([])
    expect(other.recorder.of(HGW_METHODS.notify.error)).toEqual([])
    test.close()
    other.close()
  })

  it("withdraws every browser's request when Stop ends the wait", async () => {
    const signals: AbortSignal[] = []
    const holding = async (_params: unknown, signal: AbortSignal) => {
      signals.push(signal)
      return heldUntilWithdrawn(signal)
    }
    const test = await harness({ providerIds: true, permission: holding })
    await test.list()
    await open(test)
    const other = await test.connect("connection-2", { permission: holding })
    await other.list()
    await open(other)
    await prompt(test, "Delete it")
    await waitFor(() => expect(test.start).toHaveBeenCalledTimes(1))
    test.sources[0]?.stop.mockResolvedValue("idle")
    test.sources[0]?.emit(turnStarted())
    test.sources[0]?.emit({
      kind: TurnEventKind.TurnRequiresAction,
      requests: [APPROVAL],
    })
    test.sources[0]?.finish()
    await waitFor(() => expect(signals).toHaveLength(2))

    await test.agent.notify(methods.agent.session.cancel, {
      sessionId: SESSION,
    })

    await waitFor(() =>
      expect(signals.map(({ aborted }) => aborted)).toEqual([true, true])
    )
    await settled()
    expect(test.recorder.of(HGW_METHODS.notify.error)).toEqual([])
    expect(other.recorder.of(HGW_METHODS.notify.error)).toEqual([])
    expect(test.start).toHaveBeenCalledTimes(1)
    test.close()
    other.close()
  })

  it("takes the first of two answers given at once and continues the turn once", async () => {
    const test = await harness({ providerIds: true })
    await test.list()
    await open(test)
    const other = await openInSecondTab(test)
    await promptAsking(test, "Delete it", [APPROVAL])

    await waitFor(() => expect(test.start).toHaveBeenCalledTimes(2))
    await replyWhileWatched(test.sources[1], "Resumed", [test, other])

    // The later answer lands on a withdrawn request, which is no failure.
    await settled()
    expect(test.start).toHaveBeenCalledTimes(2)
    expect(test.recorder.of(HGW_METHODS.notify.error)).toEqual([])
    expect(other.recorder.of(HGW_METHODS.notify.error)).toEqual([])
    expect(flow(test.recorder)).toContain("chunk Resumed")
    expect(flow(other.recorder)).toContain("chunk Resumed")
    test.close()
    other.close()
  })

  it("joins a live turn with its history, then its prompt, then its stream, then its state", async () => {
    const test = await harness({ providerIds: true })
    await test.list()
    await open(test)
    const messageId = await prompt(test, "Summarize")
    await waitFor(() => expect(test.start).toHaveBeenCalledTimes(1))
    test.sources[0]?.emit(turnStarted())
    test.sources[0]?.emit({
      kind: TurnEventKind.MessageChunk,
      messageId: "assistant-1",
      text: "Live",
    })
    await test.recorder.wait(
      (entry) => JSON.stringify(entry.params).includes("Live"),
      "an update carrying Live"
    )

    const other = await test.connect("connection-2")
    await other.list()
    await open(other, { replayFrom: { type: "start" } })
    await other.recorder.wait(
      (entry) => JSON.stringify(entry.params).includes("Live"),
      "an update carrying Live"
    )

    const seen = flow(other.recorder)
    expect(seen.slice(0, 5)).toEqual([
      "history message-1",
      `prompt ${messageId}`,
      "chunk Live",
      "replay complete",
      "state running",
    ])
    expect(seen.filter((item) => item.startsWith("prompt"))).toHaveLength(1)
    expect(seen.filter((item) => item === "chunk Live")).toHaveLength(1)
    test.close()
    other.close()
  })

  // ACP has only replayed history precede `replay_complete`: what the
  // runtime announces while the replay reads history follows it.
  it("holds a notice announced while a resume replays until its replay is complete", async () => {
    const watchers: ServerTurnListener[] = []
    const reading = gate()
    const page = gate()
    let holding = false
    const test = await harness({
      providerIds: true,
      subscribeTurns: (_scope, watcher) => {
        watchers.push(watcher)
        return () => undefined
      },
      beforeHistory: () => {
        if (!holding) return Promise.resolve()
        reading.release()
        return page.held
      },
    })
    await test.list()
    await open(test)
    const messageId = await liveTurn(test, [test])

    holding = true
    const from = test.recorder.entries.length
    const reopened = open(test, { replayFrom: { type: "start" } })
    await reading.held
    watchers[0]!.onNotice?.({ severity: "info", title: "Heartbeat" })
    await settled()
    page.release()
    await reopened

    expect(flow(test.recorder, SESSION, from)).toEqual([
      "history message-1",
      `prompt ${messageId}`,
      "chunk Live",
      "replay complete",
      "notice Heartbeat",
      "state running",
    ])
    test.close()
  })

  // ACP: a replayed prompt "MUST use the ID returned in that prompt
  // response". One whose receipt outran its answer is stored under the
  // provider's own id, which the page names by the answer's.
  it("shows a live turn history already stored once, after its prompt, under the id its answer named", async () => {
    const history: StoredMessages = []
    let store!: (storedId: string) => void
    const test = await harness({
      providerIds: true,
      history,
      onStart: (source) => {
        Object.assign(source, {
          stored: new Promise<string>((resolve) => (store = resolve)),
        })
      },
    })
    await test.list()
    await open(test)
    const other = await test.connect("connection-2")
    await other.list()
    const clock = useFakeClock()
    const answered = prompt(test, "Summarize")
    await clock.advance(ADMISSION_DEADLINE_MS)
    const messageId = await answered
    test.sources[0]?.emit(turnStarted())
    chunk(test.sources[0], "Live")
    await clock.advance(10)
    await test.recorder.wait(said("Live"), "an update carrying Live")
    store("stored-prompt")
    history.push(...storedLiveTurn({ promptId: "stored-prompt" }))
    await clock.advance(0)

    await open(other, { replayFrom: { type: "start" } })
    chunk(test.sources[0], "More")
    test.sources[0]?.emit({ kind: TurnEventKind.TurnEnded })
    await other.recorder.wait(endedTurn, "the turn to end")

    // Joined by id: the stored prompt stands for the live one, and the stored
    // reply is left to the stream.
    expect(withoutStates(flow(other.recorder))).toEqual([
      `history ${messageId}`,
      "chunk Live",
      "chunk More",
    ])
    test.close()
    other.close()
  })

  it("keeps a page that ends on an earlier prompt with the same text", async () => {
    const test = await harness({
      providerIds: true,
      // An earlier turn, so none of its ids is the live one's.
      history: storedLiveTurn({ replyId: "assistant-0", createdAt: NOW }),
    })
    await test.list()
    await open(test)
    const other = await test.connect("connection-2")
    await other.list()
    await liveTurn(test, [test])

    await open(other, { replayFrom: { type: "start" } })
    test.sources[0]?.emit({ kind: TurnEventKind.TurnEnded })
    await other.recorder.wait(endedTurn, "the turn to end")

    expect(flow(other.recorder)).toContain("history assistant-0")
    test.close()
    other.close()
  })

  it("keeps the page of a discovered turn nobody here sent, streaming on from where it was read", async () => {
    const background = new EventSource()
    let reading = false
    const test = await harness({
      providerIds: true,
      subscribeTurns: announceRunningTurn,
      discover: async () => ({ handle: background, state: "running" }),
      history: storedLiveTurn(),
      // The turn streams on between the page read and its follow.
      onReplay: () => {
        if (reading) chunk(background, "Between")
      },
    })
    await test.list()

    await open(test, { replayFrom: { type: "start" } })
    await waitFor(() =>
      expect(test.coordinator.state(test.scope)).toBe("running")
    )
    expect(flow(test.recorder)).toContain("history assistant-1")
    // Streamed once the turn was adopted, so the page it reloads holds it too.
    chunk(background, "Live")
    await test.recorder.wait(said("Live"), "an update carrying Live")
    reading = true
    const from = test.recorder.entries.length
    await open(test, { replayFrom: { type: "start" } })
    chunk(background, "After")
    background.emit({ kind: TurnEventKind.TurnEnded })
    await test.recorder.wait(endedTurn, "the turn to end")

    // Its end rebuilds the view again, since nobody was shown its prompt.
    const seen = flow(test.recorder, SESSION, from)
    expect(withoutStates(seen.slice(0, seen.indexOf("state idle")))).toEqual([
      "history user-1",
      "history assistant-1",
      "chunk Between",
      "chunk After",
    ])
    test.close()
  })

  it("shows a joining tab what a resumed turn streamed before its question, once", async () => {
    const history: StoredMessages = []
    const test = await harness({ providerIds: true, history })
    await test.list()
    await open(test)
    const messageId = await liveTurn(test, [test])
    history.push(...storedLiveTurn({ promptId: messageId }))
    test.sources[0]?.emit({
      kind: TurnEventKind.TurnRequiresAction,
      requests: [APPROVAL],
    })
    test.sources[0]?.finish()
    await waitFor(() => expect(test.start).toHaveBeenCalledTimes(2))
    test.sources[1]?.emit(turnStarted())
    chunk(test.sources[1], "Resumed")
    await test.recorder.wait(said("Resumed"), "an update carrying Resumed")

    const other = await test.connect("connection-2")
    await other.list()
    await open(other, { replayFrom: { type: "start" } })
    test.sources[1]?.emit({ kind: TurnEventKind.TurnEnded })
    await other.recorder.wait(endedTurn, "the turn to end")

    // The journal outlives the question, so the stream carries the whole turn.
    expect(withoutStates(flow(other.recorder))).toEqual([
      `history ${messageId}`,
      "chunk Live",
      "chunk Resumed",
    ])
    test.close()
    other.close()
  })

  it("streams a resumed turn once to the tab that reopens it", async () => {
    const history: StoredMessages = []
    const test = await harness({ providerIds: true, history })
    await test.list()
    await open(test)
    const messageId = await liveTurn(test, [test])
    history.push(...storedLiveTurn({ promptId: messageId }))
    test.sources[0]?.emit({
      kind: TurnEventKind.TurnRequiresAction,
      requests: [APPROVAL],
    })
    test.sources[0]?.finish()
    await waitFor(() => expect(test.start).toHaveBeenCalledTimes(2))
    test.sources[1]?.emit(turnStarted())
    chunk(test.sources[1], "Resumed")
    await test.recorder.wait(said("Resumed"), "an update carrying Resumed")

    const from = test.recorder.entries.length
    await open(test, { replayFrom: { type: "start" } })
    chunk(test.sources[1], "After")
    test.sources[1]?.emit({ kind: TurnEventKind.TurnEnded })
    await test.recorder.wait(
      () => flow(test.recorder, SESSION, from).includes("state idle"),
      "the reloaded turn to settle idle"
    )

    expect(withoutStates(flow(test.recorder, SESSION, from))).toEqual([
      `history ${messageId}`,
      "chunk Live",
      "chunk Resumed",
      "chunk After",
    ])
    test.close()
  })

  it.each([
    ["read", "beforeHistory"],
    ["replayed", "onReplay"],
  ] as const)(
    "streams the live turn to a reopened tab whose page fails again to be %s",
    async (_step, hook) => {
      let unreadable = false
      const test = await harness({
        providerIds: true,
        // Throws synchronously, failing the step its hook runs in.
        [hook]: () => {
          if (unreadable) throw new Error("history unavailable")
          return Promise.resolve()
        },
      })
      await test.list()
      await open(test)
      const messageId = await liveTurn(test, [test])

      unreadable = true
      await expect(
        open(test, { replayFrom: { type: "start" } })
      ).rejects.toThrow()
      // A second reopen fails the same way.
      const from = test.recorder.entries.length
      await expect(
        open(test, { replayFrom: { type: "start" } })
      ).rejects.toThrow()
      chunk(test.sources[0], "After")
      await test.recorder.wait(said("After"), "an update carrying After")

      expect(
        flow(test.recorder, SESSION, from).filter(isPromptOrChunk)
      ).toEqual([`prompt ${messageId}`, "chunk Live", "chunk After"])
      test.close()
    }
  )

  it("streams a turn admitted while a reopen's page fails to that tab", async () => {
    const reading = gate()
    const page = gate()
    let held = false
    const test = await harness({
      providerIds: true,
      beforeHistory: async () => {
        if (!held) return
        reading.release()
        await page.held
        throw new Error("history unavailable")
      },
    })
    await test.list()
    await open(test)
    const other = await openInSecondTab(test)

    held = true
    const from = other.recorder.entries.length
    const reopened = expect(
      open(other, { replayFrom: { type: "start" } })
    ).rejects.toThrow()
    await reading.held
    const messageId = await liveTurn(test, [test])
    await settled()
    page.release()
    await reopened
    await other.recorder.wait(said("Live"), "an update carrying Live")

    expect(flow(other.recorder, SESSION, from).filter(isPromptOrChunk)).toEqual(
      [`prompt ${messageId}`, "chunk Live"]
    )
    test.close()
    other.close()
  })

  it("streams a later turn to a tab whose reopened page fails to replay", async () => {
    let failing = false
    const test = await harness({
      providerIds: true,
      onReplay: () => {
        if (failing) throw new Error("unreadable page")
      },
    })
    await test.list()
    await open(test)
    const other = await openInSecondTab(test)

    failing = true
    await expect(
      open(other, { replayFrom: { type: "start" } })
    ).rejects.toThrow()
    failing = false
    const from = other.recorder.entries.length
    const messageId = await liveTurn(test, [test, other])

    expect(flow(other.recorder, SESSION, from).filter(isPromptOrChunk)).toEqual(
      [`prompt ${messageId}`, "chunk Live"]
    )
    test.close()
    other.close()
  })

  it("shows a turn admitted while a reopen reads history after that page", async () => {
    const reading = gate()
    const page = gate()
    let held = false
    const test = await harness({
      providerIds: true,
      beforeHistory: () => {
        if (!held) return Promise.resolve()
        reading.release()
        return page.held
      },
    })
    await test.list()
    await open(test)
    const other = await openInSecondTab(test)

    held = true
    const from = other.recorder.entries.length
    const reopened = open(other, { replayFrom: { type: "start" } })
    await reading.held
    const messageId = await liveTurn(test, [test])
    await settled()
    page.release()
    await reopened
    await other.recorder.wait(said("Live"), "an update carrying Live")

    const seen = flow(other.recorder, SESSION, from)
    expect(seen[0]).toBe("history message-1")
    expect(seen.filter(isPromptOrChunk)).toEqual([
      `prompt ${messageId}`,
      "chunk Live",
    ])
    test.close()
    other.close()
  })

  it("rebuilds a reopen whose turn ends before it follows from history, closed", async () => {
    const history: StoredMessages = []
    let messageId = ""
    const test: Awaited<ReturnType<typeof harness>> = await harness({
      providerIds: true,
      history,
      // The turn ends, and is stored, once the page left its rows to the stream.
      onReplay: () => {
        if (history.length) return
        history.push(...storedLiveTurn({ promptId: messageId }))
        test.sources[0]?.emit({ kind: TurnEventKind.TurnEnded })
      },
    })
    await test.list()
    await open(test)
    messageId = await liveTurn(test, [test])
    const from = test.recorder.entries.length

    await test.agent.request(methods.agent.session.resume, {
      sessionId: SESSION,
      cwd: "/",
      replayFrom: { type: "start" },
    })

    expect(flow(test.recorder, SESSION, from)).toEqual([
      `history ${messageId}`,
      "history assistant-1",
      "replay complete",
      "state idle",
    ])
    test.close()
  })

  it("adds no prompt to a resume whose cursor is inside the turn", async () => {
    const test = await harness({ providerIds: true })
    await test.list()
    await open(test)
    await prompt(test, "Summarize")
    await waitFor(() => expect(test.start).toHaveBeenCalledTimes(1))
    test.sources[0]?.emit(turnStarted())
    await test.recorder.wait(
      (entry) => JSON.stringify(entry.params).includes('"state":"running"'),
      'an update carrying "state":"running"'
    )
    const { turnId } = test.coordinator.snapshot(test.scope)

    const other = await test.connect("connection-2")
    await other.list()
    await open(other, {
      replayFrom: { type: HGW_REPLAY_POSITION, turnId, from: 2 },
    })
    await replyWhileWatched(test.sources[0], "Done", [other])

    expect(prompts(other.recorder)).toEqual([])
    expect(flow(other.recorder)).toContain("chunk Done")
    test.close()
    other.close()
  })

  // ACP cursors are inclusive: `from` names the first event still needed.
  it("replays a positioned resume from the event its cursor names", async () => {
    const test = await harness({ providerIds: true })
    await test.list()
    await open(test)
    await liveTurn(test, [test])
    const live = sequencesOf(test.recorder).at(-1)!
    const { turnId } = test.coordinator.snapshot(test.scope)

    const named = await test.connect("connection-2")
    await named.list()
    await open(named, {
      replayFrom: { type: HGW_REPLAY_POSITION, turnId, from: live },
    })
    const past = await test.connect("connection-3")
    await past.list()
    await open(past, {
      replayFrom: { type: HGW_REPLAY_POSITION, turnId, from: live + 1 },
    })

    expect(flow(named.recorder).filter(isPromptOrChunk)).toEqual(["chunk Live"])
    expect(flow(past.recorder).filter(isPromptOrChunk)).toEqual([])
    test.close()
    named.close()
    past.close()
  })

  // ACP replays nothing to a resume that names no cursor.
  it("follows a resume naming no cursor from the turn's next event", async () => {
    const test = await harness({ providerIds: true })
    await test.list()
    await open(test)
    await liveTurn(test, [test])

    const other = await test.connect("connection-2")
    await other.list()
    await open(other, { replayFrom: undefined })
    chunk(test.sources[0], "More")
    test.sources[0]?.emit({ kind: TurnEventKind.TurnEnded })
    await other.recorder.wait(endedTurn, "the turn to end")

    const seen = flow(other.recorder)
    expect(seen.filter(isPromptOrChunk)).toEqual(["chunk More"])
    expect(seen.at(-1)).toBe("state idle")
    test.close()
    other.close()
  })

  it("rebuilds nothing for a resume naming no cursor past its journal's start", async () => {
    const test = await harness({ providerIds: true, maxSubscriberEvents: 2 })
    await test.list()
    await open(test)
    await liveTurn(test, [test])
    // A third event outgrows the journal, so the turn's start is gone.
    chunk(test.sources[0], "Aside", "assistant-2")
    await test.recorder.wait(said("Aside"), "an update carrying Aside")

    const other = await test.connect("connection-2")
    await other.list()
    await open(other, { replayFrom: undefined })
    chunk(test.sources[0], "More", "assistant-2")
    test.sources[0]?.emit({ kind: TurnEventKind.TurnEnded })
    await other.recorder.wait(endedTurn, "the turn to end")

    const seen = flow(other.recorder)
    expect(seen.filter((item) => item.startsWith("history"))).toEqual([])
    expect(seen.filter(isPromptOrChunk)).toEqual(["chunk More"])
    test.close()
    other.close()
  })

  // The operator listener authenticates its upgrade, so it has no ACP login
  // to end.
  it("refuses an operator's logout as a method it does not serve", async () => {
    const test = await harness()

    await expect(
      test.agent.request(methods.agent.auth.logout, {})
    ).rejects.toMatchObject({ code: RequestError.methodNotFound("").code })
    test.close()
  })

  it("refuses a resume that names its position in metadata", async () => {
    const test = await harness({ providerIds: true })
    await test.list()

    await expect(
      test.agent.request(methods.agent.session.resume, {
        sessionId: SESSION,
        cwd: "/",
        _meta: { [HGW_META_KEY]: { turnId: "run-1", after: 1 } },
      })
    ).rejects.toMatchObject(INVALID_PARAMS)
    test.close()
  })

  it("gives a reconnect without a cursor the prompt once, then the stream", async () => {
    const test = await harness({ providerIds: true })
    await test.list()
    await open(test)
    const messageId = await prompt(test, "Summarize")
    await waitFor(() => expect(test.start).toHaveBeenCalledTimes(1))
    test.sources[0]?.emit(turnStarted())

    const other = await openInSecondTab(test)
    await replyWhileWatched(test.sources[0], "Done", [other])

    const seen = flow(other.recorder)
    expect(seen.slice(0, 3)).toEqual([
      `prompt ${messageId}`,
      "replay complete",
      "state running",
    ])
    expect(seen.filter((item) => item.startsWith("prompt"))).toHaveLength(1)
    expect(seen).toContain("chunk Done")
    test.close()
    other.close()
  })

  it("invents no prompt for a discovered turn nobody here sent", async () => {
    // A follow without a journal reloads history instead of streaming.
    const test = await harness({
      providerIds: true,
      subscribeTurns: announceRunningTurn,
      discover: async () => ({ handle: new EventSource(), state: "running" }),
    })
    await test.list()
    await open(test)
    await waitFor(() =>
      expect(test.coordinator.state(test.scope)).toBe("running")
    )
    const late = await test.connect("connection-3")
    await late.list()
    await open(late)

    expect(test.coordinator.state(test.scope)).toBe("running")
    expect(prompts(test.recorder)).toEqual([])
    expect(prompts(late.recorder)).toEqual([])
    test.close()
    late.close()
  })

  it("gives a browser that joins while the turn is admitted its prompt once, first", async () => {
    const admission = gate()
    const test = await harness({
      providerIds: true,
      onStart: () => admission.held,
    })
    await test.list()
    await open(test)
    const sent = prompt(test, "Summarize")
    await waitFor(() => expect(test.start).toHaveBeenCalledTimes(1))

    const other = await openInSecondTab(test)
    const from = other.recorder.entries.length
    admission.release()
    const messageId = await sent
    await replyWhileWatched(test.sources[0], "Done", [other])

    expect(flow(other.recorder, SESSION, from)).toEqual([
      `prompt ${messageId}`,
      "state running",
      "chunk Done",
      "state idle",
    ])
    test.close()
    other.close()
  })

  it("sends a turn of attachments alone as the stage's own prompt", async () => {
    const test = await harness({ providerIds: true })
    await test.list()
    await open(test)
    const stageId = test.attachmentStages.create(AGENT, SESSION, {
      public: [],
      appendTo: (text) => [text, "[image one]", "[image two]"].join(""),
      cleanup: async () => undefined,
    })
    const link = (id: string) => ({
      type: "resource_link" as const,
      uri: `${HGW_ATTACHMENT_URI_SCHEME}${stageId}/${id}`,
      name: `${id}.jpg`,
      mimeType: "image/jpeg",
    })

    await prompt(test, [link("one"), link("two")], SESSION, {
      attachmentStageId: stageId,
    })

    await waitFor(() => expect(test.start).toHaveBeenCalledTimes(1))
    expect(test.start.mock.calls[0]?.[1]).toMatchObject({
      prompt: "[image one][image two]",
    })
    test.close()
  })

  it("echoes each staged image as the artifact its history replays as", async () => {
    const test = await harness({ providerIds: true })
    await test.list()
    await open(test)
    const stageId = test.attachmentStages.create(AGENT, SESSION, {
      public: [],
      appendTo: (text) => text,
      artifactIds: () => ["image-artifact", undefined],
      cleanup: async () => undefined,
    })
    const image = {
      type: "resource_link" as const,
      uri: `${HGW_ATTACHMENT_URI_SCHEME}${stageId}/one`,
      name: "one.jpg",
      mimeType: "image/jpeg",
    }
    const file = {
      type: "resource_link" as const,
      uri: `${HGW_ATTACHMENT_URI_SCHEME}${stageId}/two`,
      name: "notes.txt",
    }

    const messageId = await prompt(test, [image, file], SESSION, {
      attachmentStageId: stageId,
    })

    await test.recorder.wait(
      (entry) => JSON.stringify(entry.params).includes('"user_message"'),
      "the prompt echo"
    )
    expect(
      updates(test.recorder).find(
        ({ update }) => update.sessionUpdate === "user_message"
      )
    ).toMatchObject({
      update: {
        messageId,
        content: [
          {
            ...image,
            uri: formatArtifactUri("image-artifact"),
          },
          file,
        ],
      },
    })
    test.close()
  })

  // A rewind resends the blocks of the message it replaces, whose files the
  // turn re-attaches from the row it replaces.
  const resentLink = {
    type: "resource_link" as const,
    uri: formatArtifactUri("notes"),
    name: "notes.txt",
  }

  // The file link a replay shows the replaced message's file under.
  const storedLink = {
    type: "resource_link" as const,
    uri: `${HGW_ATTACHMENT_URI_SCHEME}user-1%3Aattachment%3A0`,
    name: "notes.txt",
    mimeType: "text/plain",
  }
  it.each([
    ["a Retry", false],
    ["an Edit that stages a new file", true],
  ])(
    "echoes %s with what its runtime re-attached in place of the links it resent",
    async (_rewind, staging) => {
      const test = await harness({
        providerIds: true,
        onStart: (source) => {
          Object.assign(source, {
            resentAttachments: [
              {
                type: "image",
                artifactId: "plot-artifact",
                filename: "plot.png",
                mimeType: "image/png",
              },
              { type: "file", name: "notes.txt", contentType: "text/plain" },
            ],
          })
        },
      })
      await test.list()
      await open(test)
      const stageId = staging
        ? test.attachmentStages.create(AGENT, SESSION, {
            public: [],
            appendTo: (text) => text,
            cleanup: async () => undefined,
          })
        : undefined
      const staged = {
        type: "resource_link" as const,
        uri: `${HGW_ATTACHMENT_URI_SCHEME}${stageId}/one`,
        name: "draft.txt",
      }

      const messageId = await prompt(
        test,
        [
          { type: "text", text: "Again" },
          resentLink,
          storedLink,
          ...(stageId ? [staged] : []),
        ],
        SESSION,
        {
          rewindSourceId: "user-1",
          ...(stageId ? { attachmentStageId: stageId } : {}),
        }
      )

      await test.recorder.wait(
        (entry) => JSON.stringify(entry.params).includes('"user_message"'),
        "the prompt echo"
      )
      expect(
        updates(test.recorder).find(
          ({ update }) => update.sessionUpdate === "user_message"
        )?.update
      ).toEqual({
        sessionUpdate: "user_message",
        messageId,
        content: [
          { type: "text", text: "Again" },
          ...(stageId ? [staged] : []),
          {
            type: "resource_link",
            uri: formatArtifactUri("plot-artifact"),
            name: "plot.png",
            mimeType: "image/png",
          },
          {
            type: "resource_link",
            uri: `${HGW_ATTACHMENT_URI_SCHEME}resent-1`,
            name: "notes.txt",
            mimeType: "text/plain",
          },
        ],
      })
      expect(test.start.mock.calls[0]?.[1]).toMatchObject({ prompt: "Again" })
      test.close()
    }
  )

  it.each([
    [
      "a Retry of attachments alone",
      [resentLink],
      { rewindSourceId: "user-1" },
      "",
    ],
    [
      "a rewind with text",
      [{ type: "text" as const, text: "Summarize" }, resentLink],
      { rewindSourceId: "user-1" },
      "Summarize",
    ],
    [
      "a prompt that is no rewind",
      [{ type: "text" as const, text: "Summarize" }, resentLink],
      {},
      `Summarize\n[notes.txt](${resentLink.uri})`,
    ],
  ])(
    "sends %s as its text, a rewind without the links it resent",
    async (_label, blocks, meta, text) => {
      const test = await harness({ providerIds: true })
      await test.list()
      await open(test)

      await prompt(test, blocks, SESSION, meta)

      await waitFor(() => expect(test.start).toHaveBeenCalledTimes(1))
      expect(test.start.mock.calls[0]?.[1]).toMatchObject({
        prompt: text,
        ...meta,
      })
      test.close()
    }
  )

  it("refuses a prompt with neither text nor attachments", async () => {
    const test = await harness({ providerIds: true })
    await test.list()
    await open(test)

    await expect(
      prompt(test, [{ type: "text", text: "" }])
    ).rejects.toMatchObject(INVALID_PARAMS)
    expect(test.start).not.toHaveBeenCalled()
    test.close()
  })

  it("refuses a Session command sent as a prompt, saying the client runs it", async () => {
    const test = await harness({ providerIds: true })
    await test.list()
    await open(test)

    await expect(
      prompt(test, [{ type: "text", text: "/reset" }])
    ).rejects.toMatchObject({
      ...INVALID_PARAMS,
      message: expect.stringContaining(
        "Session commands run in the client, not as a prompt."
      ),
    })
    expect(test.start).not.toHaveBeenCalled()
    test.close()
  })

  // ACP reserves `_` types for extensions and the rest for later variants, so
  // a prompt carrying one is the prompt it was without it.
  it("sends a prompt without the items ACP has not defined", async () => {
    const test = await harness({ providerIds: true })
    await test.list()
    await open(test)

    await prompt(test, [
      { type: "text", text: "Summarize" },
      { type: "_vendor_note", note: "from the vendor's client" },
      // On the wire a later variant is plain JSON; only the SDK's parser
      // brands it as one.
      { type: "future_block", text: "a later ACP variant" } as ContentBlock,
    ])

    await waitFor(() => expect(test.start).toHaveBeenCalledTimes(1))
    expect(test.start.mock.calls[0]?.[1]).toMatchObject({ prompt: "Summarize" })
    test.close()
  })

  // Each needs a prompt capability the gateway never advertises.
  it("refuses an inline image, audio clip or embedded file", async () => {
    const test = await harness({ providerIds: true })
    await test.list()
    await open(test)
    const text = { type: "text" as const, text: "Summarize" }

    for (const block of [
      { type: "image" as const, data: "aW1hZ2U=", mimeType: "image/png" },
      { type: "audio" as const, data: "YXVkaW8=", mimeType: "audio/wav" },
      {
        type: "resource" as const,
        resource: { uri: "file:///notes.txt", text: "notes" },
      },
    ])
      await expect(prompt(test, [text, block])).rejects.toMatchObject(
        INVALID_PARAMS
      )
    expect(test.start).not.toHaveBeenCalled()
    test.close()
  })

  it("lets a losing prompt follow the winner it raced before admission", async () => {
    const admission = gate()
    const test = await harness({
      providerIds: true,
      onStart: () => admission.held,
    })
    await test.list()
    await open(test)
    const other = await test.connect("connection-2")
    await other.list()
    await open(other)
    const sent = prompt(test, "First")
    await waitFor(() => expect(test.start).toHaveBeenCalledTimes(1))

    // The winner is still being admitted when the loser reaches the
    // coordinator.
    await expect(prompt(other, "Second")).rejects.toMatchObject({
      code: HGW_JSONRPC_ERRORS.turnInProgress,
    })
    admission.release()
    const messageId = await sent
    await replyWhileWatched(test.sources[0], "Done", [other])

    const seen = flow(other.recorder)
    expect(seen.filter((item) => item === `prompt ${messageId}`)).toHaveLength(
      1
    )
    expect(seen.indexOf("chunk Done")).toBeGreaterThan(
      seen.indexOf(`prompt ${messageId}`)
    )
    expect(test.start).toHaveBeenCalledTimes(1)
    test.close()
    other.close()
  })

  it("lets a losing prompt follow the winner that was admitted first", async () => {
    const test = await harness({ providerIds: true })
    await test.list()
    await open(test)
    const other = await test.connect("connection-2")
    await other.list()
    await open(other)
    // The loser waits on its staged attachment while the winner is admitted
    // and announced.
    const staged = gate()
    const appendTo = vi.fn(async (text: string) => {
      await staged.held
      return text
    })
    const stageId = other.attachmentStages.create(AGENT, SESSION, {
      public: [],
      appendTo,
      cleanup: async () => undefined,
    })
    const losing = prompt(other, "Second", SESSION, {
      attachmentStageId: stageId,
    })
    await waitFor(() => expect(appendTo).toHaveBeenCalledOnce())
    const messageId = await prompt(test, "First")
    await waitFor(() =>
      expect(test.coordinator.state(test.scope)).toBe("running")
    )

    staged.release()
    await expect(losing).rejects.toMatchObject({
      code: HGW_JSONRPC_ERRORS.turnInProgress,
    })
    await replyWhileWatched(test.sources[0], "Done", [other])

    const seen = flow(other.recorder)
    expect(seen.filter((item) => item === `prompt ${messageId}`)).toHaveLength(
      1
    )
    expect(seen.indexOf("chunk Done")).toBeGreaterThan(
      seen.indexOf(`prompt ${messageId}`)
    )
    expect(test.start).toHaveBeenCalledTimes(1)
    test.close()
    other.close()
  })

  it.each([
    ["another browser in the Session's channel", "other"],
    ["the sender", "test"],
  ] as const)(
    "shows %s the prompt again when it reopens the Session from the start",
    async (_, who) => {
      const test = await harness({ providerIds: true })
      await test.list()
      await open(test)
      const other = await test.connect("connection-2")
      await other.list()
      await open(other)
      const reopening = who === "test" ? test : other
      const messageId = await liveTurn(test, [reopening])

      // The browser drops its transcript and replays a page that has not
      // persisted the in-flight prompt yet.
      const from = reopening.recorder.entries.length
      await open(reopening, { replayFrom: { type: "start" } })
      chunk(test.sources[0], "More")
      test.sources[0]?.emit({ kind: TurnEventKind.TurnEnded })
      await reopening.recorder.wait(endedTurn, "the turn to end")

      const seen = flow(reopening.recorder, SESSION, from)
      expect(seen.slice(0, 5)).toEqual([
        "history message-1",
        `prompt ${messageId}`,
        "chunk Live",
        "replay complete",
        "state running",
      ])
      expect(seen.filter(isPromptOrChunk)).toEqual([
        `prompt ${messageId}`,
        "chunk Live",
        "chunk More",
      ])
      expect(seen.filter((item) => item === "state idle")).toHaveLength(1)
      expect(seen.at(-1)).toBe("state idle")
      test.close()
      other.close()
    }
  )

  it("shows a chunk streamed while a reopen reads history once, after it", async () => {
    const reading = gate()
    const page = gate()
    const test = await harness({
      providerIds: true,
      beforeHistory: () => {
        reading.release()
        return page.held
      },
    })
    await test.list()
    await open(test)
    await liveTurn(test, [test])

    const from = test.recorder.entries.length
    const reopened = open(test, { replayFrom: { type: "start" } })
    await reading.held
    chunk(test.sources[0], "During")
    // The chunk reaches every live subscriber before the page returns.
    await settled()
    page.release()
    await reopened
    test.sources[0]?.emit({ kind: TurnEventKind.TurnEnded })
    await test.recorder.wait(endedTurn, "the turn to end")

    const seen = flow(test.recorder, SESSION, from)
    const during = seen.filter((item) => item.includes("During"))
    expect(during).toHaveLength(1)
    expect(seen.indexOf(during[0] ?? "")).toBeGreaterThan(
      seen.indexOf("history message-1")
    )
    test.close()
  })

  it("still ends a turn cancelled when it is reopened after an acknowledged Stop", async () => {
    const test = await harness({ providerIds: true })
    await test.list()
    await open(test)
    await liveTurn(test, [test])
    await test.agent.notify(methods.agent.session.cancel, {
      sessionId: SESSION,
    })
    await test.recorder.wait(
      said('"execution":"stopping"'),
      'an update carrying "execution":"stopping"'
    )

    const from = test.recorder.entries.length
    await open(test, { replayFrom: { type: "start" } })
    test.sources[0]?.emit({ kind: TurnEventKind.TurnEnded })
    const ended = await test.recorder.wait(
      (entry) =>
        test.recorder.entries.indexOf(entry) >= from &&
        JSON.stringify(entry.params).includes('"state":"idle"'),
      'an update carrying "state":"idle"'
    )

    expect(ended.params).toMatchObject({
      update: { state: "idle", stopReason: "cancelled" },
    })
    test.close()
  })

  it("streams each chunk once to a browser that reopens twice in a row", async () => {
    const test = await harness({ providerIds: true })
    await test.list()
    await open(test)
    const other = await openInSecondTab(test)
    await liveTurn(test, [other])

    const first = other.recorder.entries.length
    await open(other, { replayFrom: { type: "start" } })
    await other.recorder.wait(
      (entry) =>
        other.recorder.entries.indexOf(entry) >= first && said("Live")(entry),
      'a fresh update carrying "Live"'
    )
    const from = other.recorder.entries.length
    await open(other, { replayFrom: { type: "start" } })
    chunk(test.sources[0], "More")
    test.sources[0]?.emit({ kind: TurnEventKind.TurnEnded })
    await other.recorder.wait(endedTurn, "the turn to end")

    expect(
      flow(other.recorder, SESSION, from).filter((item) =>
        item.startsWith("chunk")
      )
    ).toEqual(["chunk Live", "chunk More"])
    test.close()
    other.close()
  })

  it("keeps streaming a reopen whose turn outgrew its journal", async () => {
    const test = await harness({ providerIds: true, maxSubscriberEvents: 2 })
    await test.list()
    await open(test)
    const other = await openInSecondTab(test)
    await liveTurn(test, [other])
    // A third event outgrows the journal, so the turn's start is gone.
    chunk(test.sources[0], "Aside", "assistant-2")
    await other.recorder.wait(said("Aside"), "an update carrying Aside")

    const from = other.recorder.entries.length
    await open(other, { replayFrom: { type: "start" } })
    chunk(test.sources[0], "More", "assistant-2")
    test.sources[0]?.emit({ kind: TurnEventKind.TurnEnded })
    await other.recorder.wait(endedTurn, "the turn to end")

    const seen = other.recorder.entries.slice(from)
    expect(JSON.stringify(seen)).not.toContain("HGW_RESET_REQUIRED")
    expect(
      flow(other.recorder, SESSION, from).filter((item) =>
        item.startsWith("chunk")
      )
    ).toEqual(["chunk More"])
    test.close()
    other.close()
  })

  it("replays only history to a browser that joins after the turn ended", async () => {
    const test = await harness({ providerIds: true })
    await test.list()
    await open(test)
    await prompt(test, "Summarize")
    await waitFor(() => expect(test.start).toHaveBeenCalledTimes(1))
    reply(test.sources[0], "Done")
    await test.recorder.wait(endedTurn, "the turn to end")
    await waitFor(() => expect(test.coordinator.state(test.scope)).toBe("idle"))

    const other = await test.connect("connection-2")
    await other.list()
    await open(other, { replayFrom: { type: "start" } })

    expect(flow(other.recorder)).toEqual([
      "history message-1",
      "replay complete",
      "state idle",
    ])
    test.close()
    other.close()
  })

  it("brings a resume held on its model read into a turn that started meanwhile", async () => {
    const models = gate()
    const test = await harness({
      providerIds: true,
      beforeModels: () => models.held,
    })
    await test.list()
    const other = await test.connect("connection-2")
    await other.list()
    const resume = (browser: Pick<Browser, "agent">) =>
      browser.agent.request(methods.agent.session.resume, {
        sessionId: SESSION,
        cwd: "/",
      })
    // A slow provider's model read: the prompting tab's resume answers once
    // its wait for it is over, and the other's, begun a second later, still
    // waits on the same read as the turn starts.
    const clock = useFakeClock()
    const opened = resume(test)
    await clock.advance(1_000)
    const resumed = resume(other)
    await clock.advance(SETUP_READ_MS - 1_000)
    await opened
    vi.useRealTimers()

    const messageId = await prompt(test, "Summarize")
    await waitFor(() => expect(test.start).toHaveBeenCalledTimes(1))
    await replyWhileWatched(test.sources[0], "Done", [other])
    models.release()
    await resumed

    // The resume states the idle Session it found before the turn reaches it.
    const seen = flow(other.recorder)
    expect(seen.slice(0, 4)).toEqual([
      "state idle",
      `prompt ${messageId}`,
      "state running",
      "chunk Done",
    ])
    expect(seen.filter((item) => item.startsWith("prompt"))).toHaveLength(1)
    test.close()
    other.close()
  })

  // A view resumes one at a time: the second of two at once is refused,
  // and the first streams the turn once.
  it("streams each event once to a browser that resumes twice at once, refusing the second", async () => {
    const test = await harness({ providerIds: true })
    await test.list()
    await open(test)
    await prompt(test, "Summarize")
    await waitFor(() => expect(test.start).toHaveBeenCalledTimes(1))
    test.sources[0]?.emit(turnStarted())

    const other = await test.connect("connection-2")
    await other.list()
    const opened = await Promise.allSettled([open(other), open(other)])
    expect(opened).toMatchObject([
      { status: "fulfilled" },
      { status: "rejected", reason: INVALID_PARAMS },
    ])
    await replyWhileWatched(test.sources[0], "Done", [other, test])

    const seen = flow(other.recorder)
    expect(seen.filter((item) => item === "chunk Done")).toHaveLength(1)
    expect(seen.filter((item) => item.startsWith("prompt"))).toHaveLength(1)
    expect(
      flow(test.recorder).filter((item) => item === "chunk Done")
    ).toHaveLength(1)
    test.close()
    other.close()
  })

  it("reports no running state ahead of the stream when a draft's resume races its prompt", async () => {
    const models = gate()
    let hold = false
    const test = await harness({
      providerIds: true,
      beforeModels: () => (hold ? models.held : Promise.resolve()),
    })
    await test.create()
    hold = true
    const resumed = test.agent.request(methods.agent.session.resume, {
      sessionId: CREATED,
      cwd: "/",
    })
    const messageId = await prompt(test, "Summarize", CREATED)
    await waitFor(() => expect(test.start).toHaveBeenCalledTimes(1))
    models.release()
    await resumed
    await settled()

    // The resume states the idle draft it found, and nothing runs ahead.
    expect(flow(test.recorder, CREATED)).toEqual([
      "state idle",
      `prompt ${messageId}`,
    ])
    reply(test.sources[0], "Done")
    await test.recorder.wait(endedTurn, "the turn to end")
    expect(flow(test.recorder, CREATED)).toEqual([
      "state idle",
      `prompt ${messageId}`,
      "state running",
      "chunk Done",
      "state idle",
    ])
    test.close()
  })

  it("shows the sender its own prompt once after session/new", async () => {
    const test = await harness({ providerIds: true })
    await test.create()

    const messageId = await prompt(test, "Summarize", CREATED)
    await waitFor(() => expect(test.start).toHaveBeenCalledTimes(1))
    reply(test.sources[0], "Done")
    await test.recorder.wait(endedTurn, "the turn to end")

    expect(flow(test.recorder, CREATED)).toEqual([
      `prompt ${messageId}`,
      "state running",
      "chunk Done",
      "state idle",
    ])
    test.close()
  })

  it("leaves another Session the same browser has open untouched", async () => {
    const test = await harness({
      providerIds: true,
      rows: [sessionRow(), sessionRow({ id: "session-2" })],
    })
    await test.list()
    await open(test)
    const other = await openInSecondTab(test)
    await open(other, { sessionId: "session-2" })
    const from = other.recorder.entries.length

    await prompt(test, "Summarize")
    await waitFor(() => expect(test.start).toHaveBeenCalledTimes(1))
    await replyWhileWatched(test.sources[0], "Done", [other])

    expect(flow(other.recorder, "session-2", from)).toEqual([])
    expect(prompts(other.recorder)).toHaveLength(1)
    test.close()
    other.close()
  })

  it("streams a turn the runtime started by itself to every open browser, and its notices", async () => {
    const watchers: ServerTurnListener[] = []
    const background = new EventSource()
    const turns: ReturnType<typeof adopted>[] = []
    const rebuilding = gate()
    let holding = false
    let rebuilds = 0
    const test = await harness({
      providerIds: true,
      subscribeTurns: (_scope, watcher) => {
        watchers.push(watcher)
        return () => undefined
      },
      discover: async () => turns.shift(),
      beforeHistory: () => {
        if (!holding) return Promise.resolve()
        rebuilds += 1
        return rebuilding.held
      },
    })
    await test.list()
    await open(test)
    const other = await openInSecondTab(test)
    // An earlier turn of this gateway's own, as a Session that ran one has.
    await prompt(test, "Summarize")
    await waitFor(() => expect(test.start).toHaveBeenCalledTimes(1))
    await replyWhileWatched(test.sources[0], "Done", [other, test])
    test.sources[0]?.finish()
    await waitFor(() => expect(test.coordinator.state(test.scope)).toBe("idle"))
    const fromTest = test.recorder.entries.length
    const fromOther = other.recorder.entries.length

    // Hermes announces its heartbeat before the turn it starts.
    watchers[0]!.onNotice?.({
      severity: "info",
      title: "Heartbeat",
      kind: "heartbeat",
    })
    turns.push(adopted(background))
    background.emit(turnStarted())
    chunk(background, "Background")
    watchers[0]!.onTurn()
    for (const browser of [test, other])
      await browser.recorder.wait(
        said("Background"),
        "an update carrying Background"
      )
    holding = true
    background.emit({ kind: TurnEventKind.TurnEnded })
    // A notice that arrives while each view is rebuilt waits for its page.
    await waitFor(() => expect(rebuilds).toBe(2))
    watchers[0]!.onNotice?.({ severity: "info", title: "Goal", kind: "goal" })
    rebuilding.release()
    // Nobody was shown its prompt, which each view is rebuilt from history for
    // once its stream showed the turn's end.
    const turn = [
      "notice Heartbeat",
      "state running",
      "chunk Background",
      "state idle",
      "history message-1",
      "notice Goal",
      "state idle",
    ]
    for (const [browser, from] of [
      [test, fromTest],
      [other, fromOther],
    ] as const)
      await waitFor(() =>
        expect(flow(browser.recorder, SESSION, from)).toEqual(turn)
      )
    await settled()
    expect(flow(test.recorder, SESSION, fromTest)).toEqual(turn)
    expect(flow(other.recorder, SESSION, fromOther)).toEqual(turn)
    expect(
      updates(test.recorder).find(
        (params) =>
          (params as { update: { sessionUpdate: string } }).update
            .sessionUpdate === "notice"
      )
    ).toEqual({
      sessionId: SESSION,
      update: {
        sessionUpdate: "notice",
        severity: "info",
        title: "Heartbeat",
        _meta: { [HGW_META_KEY]: { kind: "heartbeat" } },
      },
    })
    expect(watchers).toHaveLength(1)
    test.close()
    other.close()
  })

  it("rebuilds a browser shown a prompt from history when its turn ended first", async () => {
    const test = await harness({
      providerIds: true,
      // The provider runs the whole turn before its admission even returns.
      onStart: (source) => {
        reply(source, "Instant")
        source.finish()
      },
    })
    await test.list()
    await open(test)
    const other = await openInSecondTab(test)

    const from = other.recorder.entries.length
    const messageId = await prompt(test, "Summarize")

    await waitFor(() =>
      expect(flow(other.recorder, SESSION, from)).toEqual([
        `prompt ${messageId}`,
        "history message-1",
        "state idle",
      ])
    )
    test.close()
    other.close()
  })

  it.each([
    {
      stop: "fails before it reaches the runtime",
      code: RequestError.internalError().code,
      async close(test: Awaited<ReturnType<typeof harness>>) {
        test.sources[0]?.stop.mockRejectedValueOnce(
          new ServerTurnStopNotDispatchedError(new Error("refused"))
        )
        return await test.agent
          .request(methods.agent.session.close, { sessionId: SESSION })
          .catch((cause: unknown) => cause)
      },
    },
    {
      stop: "is never confirmed",
      code: HGW_JSONRPC_ERRORS.uncertainMutation,
      async close(test: Awaited<ReturnType<typeof harness>>) {
        const clock = useFakeClock()
        const closing = test.agent
          .request(methods.agent.session.close, { sessionId: SESSION })
          .catch((cause: unknown) => cause)
        await clock.advance(CLOSE_DEADLINE_MS)
        return await closing
      },
    },
    // The deadline bounds the whole close, its Stop's own call too.
    {
      stop: "is never answered",
      code: HGW_JSONRPC_ERRORS.uncertainMutation,
      async close(test: Awaited<ReturnType<typeof harness>>) {
        const clock = useFakeClock()
        test.sources[0]?.stop.mockImplementationOnce(
          () => new Promise<never>(() => {})
        )
        const closing = test.agent
          .request(methods.agent.session.close, { sessionId: SESSION })
          .catch((cause: unknown) => cause)
        await clock.advance(CLOSE_DEADLINE_MS)
        return await closing
      },
    },
  ])(
    "answers a close whose Stop $stop with its error, and keeps the closer on the Session",
    async ({ close, code }) => {
      const test = await harness({ providerIds: true })
      await test.list()
      await open(test)
      await liveTurn(test, [test])

      expect(await close(test)).toMatchObject({ code })
      // The closer is still a member: the turn's next words reach it.
      chunk(test.sources[0], "Still here")
      test.sources[0]?.emit({ kind: TurnEventKind.TurnEnded })
      await test.recorder.wait(said("Still here"), "the turn's next words")
      test.close()
    }
  )

  it("sends nothing to a browser that closed the Session", async () => {
    const test = await harness({ providerIds: true })
    await test.list()
    await open(test)
    const other = await openInSecondTab(test)
    await other.agent.request(methods.agent.session.close, {
      sessionId: SESSION,
    })
    const from = other.recorder.entries.length

    await prompt(test, "Summarize")
    await waitFor(() => expect(test.start).toHaveBeenCalledTimes(1))
    reply(test.sources[0], "Done")
    await test.recorder.wait(endedTurn, "the turn to end")
    await settled()

    expect(other.recorder.entries.slice(from)).toEqual([])
    test.close()
    other.close()
  })
})

/**
 * A turn the runtime started by itself at `startedAt`, adopted as it is read
 * from its start.
 */
function adopted(handle: EventSource, startedAt = Date.now()) {
  return { handle, state: "running" as const, fromStart: true, startedAt }
}

/** One stored row of a turn, dated `createdAt`. */
function storedRow(
  id: string,
  role: "user" | "assistant",
  text: string,
  createdAt: string
): SessionHistoryResponse["messages"][number] {
  return { id, role, content: [{ type: "text", text }], createdAt }
}

/** A browser that reloads the Session after its only open tab closed. */
async function reloadAlone(test: Awaited<ReturnType<typeof harness>>) {
  test.close()
  await settled()
  const reloaded = await test.connect("connection-2")
  await reloaded.list()
  await open(reloaded, { replayFrom: { type: "start" } })
  return reloaded
}

describe("Reloading a running turn", () => {
  it("shows a lone tab's reload the turn once, from its stream", async () => {
    const history: StoredMessages = []
    const test = await harness({ providerIds: true, history })
    await test.list()
    await open(test)
    const messageId = await liveTurn(test, [test])
    history.push(...storedLiveTurn({ promptId: messageId }))

    const reloaded = await reloadAlone(test)
    chunk(test.sources[0], "More")
    test.sources[0]?.emit({ kind: TurnEventKind.TurnEnded })
    await reloaded.recorder.wait(endedTurn, "the turn to end")

    expect(prompts(reloaded.recorder)).toEqual([])
    expect(withoutStates(flow(reloaded.recorder))).toEqual([
      `history ${messageId}`,
      "chunk Live",
      "chunk More",
    ])
    reloaded.close()
  })

  it("shows a reload a turn the runtime started by itself once", async () => {
    const watchers: ServerTurnListener[] = []
    const background = new EventSource()
    // The turn stored rows before this gateway adopted it.
    const startedAt = Date.now() - 60_000
    const turns = [adopted(background, startedAt)]
    const test = await harness({
      providerIds: true,
      history: storedLiveTurn({
        createdAt: new Date(startedAt + 1_000).toISOString(),
      }),
      subscribeTurns: (_scope, watcher) => {
        watchers.push(watcher)
        return () => undefined
      },
      discover: async () => turns.shift(),
    })
    await test.list()
    await open(test)
    background.emit(turnStarted())
    chunk(background, "Live")
    watchers[0]!.onTurn()
    await test.recorder.wait(said("Live"), "an update carrying Live")

    const reloaded = await reloadAlone(test)
    chunk(background, "More")
    background.emit({ kind: TurnEventKind.TurnEnded })
    await reloaded.recorder.wait(endedTurn, "the turn to end")

    expect(withoutStates(flow(reloaded.recorder))).toEqual([
      "history user-1",
      "chunk Live",
      "chunk More",
    ])
    reloaded.close()
  })

  it("dates the replayed turn where it began, not when it is replayed", async () => {
    const test = await harness({ providerIds: true, history: storedLiveTurn() })
    await test.list()
    await open(test)
    const admittedAt = Date.now() - 30_000
    const clock = vi.spyOn(Date, "now").mockReturnValue(admittedAt)
    try {
      await liveTurn(test, [test])
    } finally {
      clock.mockRestore()
    }

    const reloaded = await reloadAlone(test)
    await reloaded.recorder.wait(said("Live"), "an update carrying Live")

    const dated = updates(reloaded.recorder).flatMap((params) => {
      const { update } = params as {
        update: { state?: string; _meta?: unknown }
      }
      const meta = z
        .object({ hgw: z.object({ at: z.string() }) })
        .safeParse(update._meta)
      return update.state === "running" && meta.success
        ? [meta.data.hgw.at]
        : []
    })
    expect(dated).toEqual([new Date(admittedAt).toISOString()])
    reloaded.close()
  })

  it("shows each turn once to a reload that lands as the next adopted turn starts", async () => {
    const watchers: ServerTurnListener[] = []
    const first = new EventSource()
    const next = new EventSource()
    const turns = [adopted(first), adopted(next)]
    const earlier = new Date(Date.now() - 60_000).toISOString()
    const page: SessionHistoryResponse["messages"] = [
      storedRow("user-1", "user", "First", earlier),
      storedRow("assistant-1", "assistant", "First reply", earlier),
    ]
    const test = await harness({
      providerIds: true,
      history: page,
      subscribeTurns: (_scope, watcher) => {
        watchers.push(watcher)
        return () => undefined
      },
      discover: async () => turns.shift(),
    })
    await test.list()
    await open(test)
    first.emit(turnStarted())
    chunk(first, "First reply")
    watchers[0]!.onTurn()
    await test.recorder.wait(
      said("First reply"),
      "an update carrying First reply"
    )
    const firstTurn = test.coordinator.snapshot(test.scope).turnId

    // The runtime starts the next turn as the first one ends.
    const now = new Date().toISOString()
    page.push(
      storedRow("user-2", "user", "Next", now),
      storedRow("assistant-2", "assistant", "Next reply", now)
    )
    const ending = test.recorder.entries.length
    first.emit({ kind: TurnEventKind.TurnEnded })
    // Nobody was shown the adopted prompt, so the view is rebuilt from history.
    await waitFor(() =>
      expect(flow(test.recorder, SESSION, ending)).toContain("history user-2")
    )
    await waitFor(() =>
      expect(test.coordinator.replayStart(test.scope)?.turnId).not.toBe(
        firstTurn
      )
    )
    next.emit(turnStarted())
    chunk(next, "Next reply", "assistant-2")

    const from = test.recorder.entries.length
    await open(test, { replayFrom: { type: "start" } })
    chunk(next, "Done", "assistant-2")
    next.emit({ kind: TurnEventKind.TurnEnded })
    await test.recorder.wait(
      () => flow(test.recorder, SESSION, from).includes("state idle"),
      "the reloaded turn to settle idle"
    )

    // Its end rebuilds the view again, since nobody was shown its prompt.
    const seen = flow(test.recorder, SESSION, from)
    expect(withoutStates(seen.slice(0, seen.indexOf("state idle")))).toEqual([
      "history user-1",
      "history assistant-1",
      "history user-2",
      "chunk Next reply",
      "chunk Done",
    ])
    test.close()
  })
})

/** A Session of `count` messages, oldest first, alternating prompt and reply. */
/** A stored message a conversation holds, as against a Session activity. */
type ConversationMessage = Exclude<
  SessionHistoryResponse["messages"][number],
  { role: "activity" }
>

function conversation(count: number): ConversationMessage[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `message-${index}`,
    role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
    content: [{ type: "text" as const, text: `Message ${index}` }],
    createdAt: NOW,
  }))
}

const cursorOf = (offset: number) =>
  Buffer.from(String(offset)).toString("base64url")

const HistoryReplySchema = z.object({
  _meta: z.object({ hgw: z.object({ history: HgwHistoryCursorSchema }) }),
})

/** The history cursor a resume or page answer reports. */
function historyOf(answer: unknown) {
  return HistoryReplySchema.parse(answer)._meta.hgw.history
}

/** Reads the page older than `cursor`, as a browser scrolling back does. */
function older(
  browser: Browser,
  cursor: string,
  sessionId = SESSION,
  replayFrom: Record<string, unknown> = { type: HGW_REPLAY_BEFORE, cursor }
) {
  return browser.agent.request(methods.agent.session.resume, {
    sessionId,
    cwd: "/",
    replayFrom: replayFrom as ResumeSessionRequest["replayFrom"],
  })
}

type SentUpdate = {
  sessionUpdate?: string
  messageId?: string
  _meta?: Record<string, unknown>
}

/** Every update one browser received since `from`. */
function pageUpdates(recorder: Recorder, from: number) {
  return recorder.entries
    .slice(from)
    .filter(({ method }) => method === methods.client.session.update)
    .map(({ params }) => (params as { update: SentUpdate }).update)
}

/**
 * The messages a resume replayed since `from`, without the end of its replay
 * and the Session's row and state it closes with.
 */
const replayedIds = (recorder: Recorder, from: number) =>
  pageUpdates(recorder, from).flatMap(({ messageId }) =>
    messageId === undefined ? [] : [messageId]
  )

const pageTag = (update: SentUpdate) =>
  (update._meta?.[HGW_META_KEY] as { historyPage?: unknown } | undefined)
    ?.historyPage

/** A page's own updates since `from`: those tagged as a page's, its end aside. */
const pagedUpdates = (recorder: Recorder, from: number) =>
  pageUpdates(recorder, from).filter(
    (update) =>
      pageTag(update) !== undefined &&
      update.sessionUpdate !== "replay_complete"
  )

const INVALID_PARAMS = { code: invalidParams().code }

/** Pages of five rows reaching back twenty, so a few rows make a long Session. */
const REACH = { pageSize: 5, maxOffset: 20 }

describe("History pages", () => {
  it("gives a replaying resume the cursor of the next older page", async () => {
    const test = await harness({
      historyReach: REACH,
      transcript: conversation(12),
    })
    await test.list()

    const replayed = await test.agent.request(methods.agent.session.resume, {
      sessionId: SESSION,
      cwd: "/",
      replayFrom: { type: "start" },
    })
    const resumed = await test.agent.request(methods.agent.session.resume, {
      sessionId: SESSION,
      cwd: "/",
    })

    expect(HistoryReplySchema.parse(replayed)._meta.hgw.history).toEqual({
      nextCursor: cursorOf(5),
    })
    expect(resumed._meta?.[HGW_META_KEY]).not.toHaveProperty("history")
    test.close()
  })

  it("replays the whole Session from the start to a client that does not page history", async () => {
    const test = await harness({
      historyReach: REACH,
      transcript: conversation(12),
      pagesHistory: false,
    })
    await test.list()
    const from = test.recorder.entries.length

    const replayed = await test.agent.request(methods.agent.session.resume, {
      sessionId: SESSION,
      cwd: "/",
      replayFrom: { type: "start" },
    })

    expect(HistoryReplySchema.parse(replayed)._meta.hgw.history).toEqual({})
    expect(replayedIds(test.recorder, from)).toEqual(
      conversation(12).map(({ id }) => id)
    )
    test.close()
  })

  it("replays a message once when a turn stored during the replay shifts its page", async () => {
    const transcript = conversation(12)
    let reads = 0
    const test = await harness({
      historyReach: REACH,
      transcript,
      pagesHistory: false,
      beforeHistory: async () => {
        // Two rows land between the newest page and the one before it.
        reads += 1
        if (reads === 2)
          transcript.push(
            ...conversation(14)
              .slice(12)
              .map((message) => ({ ...message, id: `late-${message.id}` }))
          )
      },
    })
    await test.list()
    reads = 0
    const from = test.recorder.entries.length

    await test.agent.request(methods.agent.session.resume, {
      sessionId: SESSION,
      cwd: "/",
      replayFrom: { type: "start" },
    })

    expect(replayedIds(test.recorder, from)).toEqual(
      conversation(12).map(({ id }) => id)
    )
    test.close()
  })

  it("sends each older page as tagged updates before its reply, one per message", async () => {
    const test = await harness({
      historyReach: REACH,
      transcript: conversation(12),
    })
    await test.list()
    await open(test, { replayFrom: { type: "start" } })
    await settled()
    const from = test.recorder.entries.length

    const page = await older(test, cursorOf(5))

    const sent = pagedUpdates(test.recorder, from)
    expect(historyOf(page)).toEqual({ nextCursor: cursorOf(10) })
    // A page read is a resume, whose answer restates the setup.
    expect(page).toMatchObject(ANSWERED_SETUP)
    expect(test.history).toHaveBeenLastCalledWith(AGENT, SESSION, 5, 5)
    expect(sent.map((update) => update.messageId)).toEqual(
      conversation(12)
        .slice(2, 7)
        .map(({ id }) => id)
    )
    for (const update of sent)
      expect(update._meta).toEqual({
        [HGW_META_KEY]: { historyPage: { cursor: cursorOf(5) } },
      })
    expect(test.logged()).toContainEqual(
      expect.objectContaining({
        event: "acp.history.page",
        sessionId: SESSION,
        offset: 5,
        count: 5,
      })
    )

    const last = test.recorder.entries.length
    const oldest = await older(test, cursorOf(10))

    expect(historyOf(oldest)).toEqual({})
    expect(pagedUpdates(test.recorder, last)).toHaveLength(2)
    test.close()
  })

  // A child's transcript is part of the page that named it: tagged as that
  // page is, so no reader takes it for the live turn's.
  it("tags the transcript of a child an older page names as that page", async () => {
    const transcript: SessionHistoryResponse["messages"] = conversation(12)
    transcript[4] = {
      id: "child-row",
      role: "activity",
      activityType: "CHILD_SESSION",
      content: { childSessionId: "child-1", title: "Review the notes" },
    }
    const test = await harness({
      historyReach: REACH,
      transcript,
      childHistory: async () => ({
        sessionId: "child-1",
        messages: [
          {
            id: "child-message",
            role: "assistant",
            content: [{ type: "text", text: "Two notes were stale" }],
            createdAt: NOW,
          },
        ],
        total: 1,
        limit: 500,
        offset: 0,
        nextOffset: 0,
      }),
    })
    await test.list()
    await open(test, { replayFrom: { type: "start" } })
    await settled()
    const from = test.recorder.entries.length

    await older(test, cursorOf(5))
    await settled()

    const childUpdates = test.recorder.entries
      .slice(from)
      .flatMap(({ method, params }) => {
        const sent = params as { sessionId: string; update: SentUpdate }
        return method === methods.client.session.update &&
          sent.sessionId === "child-1"
          ? [sent.update]
          : []
      })
    expect(childUpdates).not.toHaveLength(0)
    for (const update of childUpdates)
      expect(pageTag(update)).toEqual({ cursor: cursorOf(5) })
    test.close()
  })

  // ACP closes every resume with `replay_complete` after its replay and the
  // Session's current state after that: a page read's too, the state apart
  // from the page, for its live listeners.
  it("reads a page without rejoining or following the Session, then ends its replay and states the Session and its row", async () => {
    const test = await harness({
      historyReach: REACH,
      transcript: conversation(12),
    })
    await test.list()
    await open(test, { replayFrom: { type: "start" } })
    await settled()
    const from = test.recorder.entries.length

    await older(test, cursorOf(5))
    await settled()

    const sent = pageUpdates(test.recorder, from)
    expect(test.recorder.entries.slice(from)).toHaveLength(8)
    expect(sent.slice(0, 5).every(pageTag)).toBe(true)
    expect(sent.slice(5)).toEqual([
      {
        sessionUpdate: "replay_complete",
        _meta: { [HGW_META_KEY]: { historyPage: { cursor: cursorOf(5) } } },
      },
      { sessionUpdate: "state_update", state: "idle", background: [] },
      expect.objectContaining({
        sessionUpdate: "session_info_update",
        title: "Notes",
      }),
    ])
    await liveTurn(test, [test])
    const live = await test.recorder.wait(
      said("Live"),
      "an update carrying Live"
    )
    expect(pageTag((live.params as { update: SentUpdate }).update)).toBe(
      undefined
    )
    expect(flow(test.recorder, SESSION, from).filter(isPromptOrChunk)).toEqual([
      expect.stringMatching(/^prompt /u),
      "chunk Live",
    ])
    test.close()
  })

  it("replays a page as the start replay translates it, without its plan", async () => {
    const special: SessionHistoryResponse["messages"] = [
      {
        id: "user-a",
        role: "user",
        content: [{ type: "text", text: "Try it" }],
        createdAt: NOW,
      },
      {
        id: "assistant-a",
        role: "assistant",
        content: [{ type: "text", text: "Partial" }],
        createdAt: NOW,
        status: {
          type: "incomplete",
          reason: "error",
          error: "Provider failed",
        },
      },
      {
        id: "plan-a",
        role: "activity",
        activityType: "PLAN",
        content: {
          todos: [{ id: "todo-1", label: "Check", status: "pending" }],
        },
      },
    ]
    const transcript = [...special, ...conversation(5)]
    const test = await harness({
      historyReach: REACH,
      transcript,
      translateHistory,
    })
    await test.list()
    await open(test, { replayFrom: { type: "start" } })
    await settled()
    const from = test.recorder.entries.length

    await older(test, cursorOf(5))

    const expected = translateHistory({
      sessionId: SESSION,
      messages: special,
      total: transcript.length,
      limit: 5,
      offset: 5,
      nextOffset: transcript.length,
    }).flatMap((outbound) =>
      outbound.kind === "update" &&
      outbound.update.sessionUpdate !== "plan_update"
        ? [outbound.update]
        : []
    )
    const sent = pagedUpdates(test.recorder, from)
    expect(sent).toEqual(
      expected.map((update) => {
        const meta = update._meta as Record<string, unknown> | undefined
        return {
          ...update,
          _meta: {
            ...meta,
            [HGW_META_KEY]: {
              ...(meta?.[HGW_META_KEY] as object | undefined),
              historyPage: { cursor: cursorOf(5) },
            },
          },
        }
      })
    )
    expect(JSON.stringify(sent)).toContain("Provider failed")
    expect(JSON.stringify(sent)).not.toContain("plan_update")
    // Its failure rides on its message: a page replays no state of its own.
    expect(JSON.stringify(sent)).not.toContain("state_update")
    test.close()
  })

  it("serves a page only to a connection that resumed the Session", async () => {
    const test = await harness({
      historyReach: REACH,
      transcript: conversation(12),
    })
    await test.list()

    await expect(older(test, cursorOf(5))).rejects.toMatchObject({
      code: notFound().code,
      data: { sessionId: SESSION },
    })
    await test.create()
    expect(historyOf(await older(test, cursorOf(5), CREATED))).toEqual({
      nextCursor: cursorOf(10),
    })
    await open(test)
    await test.agent.request(methods.agent.session.close, {
      sessionId: SESSION,
    })
    await expect(older(test, cursorOf(5))).rejects.toMatchObject({
      code: notFound().code,
    })
    test.close()
  })

  it("refuses a replay cursor it does not understand", async () => {
    const test = await harness({
      historyReach: REACH,
      transcript: conversation(12),
    })
    await test.list()
    await open(test, { replayFrom: { type: "start" } })
    const cursor = cursorOf(5)

    for (const replayFrom of [
      { type: HGW_REPLAY_BEFORE },
      { type: HGW_REPLAY_BEFORE, cursor: "" },
      { type: HGW_REPLAY_BEFORE, cursor, after: 1 },
      { type: HGW_REPLAY_BEFORE, cursor: 5 },
      { type: "_hgw/after", cursor },
      { type: "future" },
    ])
      await expect(
        older(test, cursor, SESSION, replayFrom)
      ).rejects.toMatchObject(INVALID_PARAMS)
    test.close()
  })

  it("reports history past the gateway's or the runtime's reach as truncated", async () => {
    const test = await harness({
      historyReach: REACH,
      transcript: conversation(26),
    })
    await test.list()
    await open(test)

    expect(historyOf(await older(test, cursorOf(18)))).toEqual({
      truncated: true,
    })
    await expect(older(test, cursorOf(20))).rejects.toMatchObject(
      INVALID_PARAMS
    )
    test.close()

    const cut = await harness({
      historyReach: REACH,
      transcript: conversation(12),
      truncated: true,
    })
    await cut.list()
    await open(cut)
    expect(historyOf(await older(cut, cursorOf(10)))).toEqual({
      truncated: true,
    })
    // A runtime at its reach may still count rows past it; no cursor leads there.
    cut.history.mockResolvedValueOnce({
      sessionId: SESSION,
      messages: conversation(1),
      total: 7,
      limit: 5,
      offset: 5,
      nextOffset: 6,
      truncated: true,
    })
    expect(historyOf(await older(cut, cursorOf(5)))).toEqual({
      truncated: true,
    })
    cut.close()
  })

  it("reaches the beginning of a Session whose runtime estimated one more row", async () => {
    const test = await harness({
      historyReach: REACH,
      transcript: conversation(12),
    })
    await test.list()
    await open(test)
    // The previous page was full, so the runtime counted a row past it.
    test.history.mockResolvedValueOnce({
      sessionId: SESSION,
      messages: [],
      total: 5,
      limit: 5,
      offset: 5,
      nextOffset: 5,
    })

    expect(historyOf(await older(test, cursorOf(5)))).toEqual({})
    test.close()
  })

  it("sends a page of large messages one frame per message", async () => {
    const large = "x".repeat(900_000)
    const transcript = conversation(10).map((message, index) =>
      index < 5
        ? { ...message, content: [{ type: "text" as const, text: large }] }
        : message
    )
    const test = await harness({
      historyReach: REACH,
      transcript,
      translateHistory,
    })
    await test.list()
    await open(test)
    await settled()
    const from = test.recorder.entries.length

    await older(test, cursorOf(5))

    const frames = test.recorder.entries
      .slice(from)
      .filter(({ method }) => method === methods.client.session.update)
      .map((entry) => Buffer.byteLength(JSON.stringify(entry)))
    expect(frames.length).toBeGreaterThanOrEqual(5)
    // The page as a whole is far past the socket's 4 MiB output limit.
    expect(frames.reduce((sum, bytes) => sum + bytes, 0)).toBeGreaterThan(
      4 * 1_024 * 1_024
    )
    for (const bytes of frames) expect(bytes).toBeLessThan(1_000_000)
    test.close()
  })

  it("refuses a cursor it could not have issued for this Session", async () => {
    const test = await harness({
      historyReach: REACH,
      transcript: conversation(12),
    })
    await test.list()
    await open(test)
    const encoded = (text: string) => Buffer.from(text).toString("base64url")

    for (const cursor of [
      "not-a-cursor",
      `${cursorOf(5)}==`,
      encoded("5e0"),
      encoded("-5"),
      encoded("0"),
      cursorOf(15),
    ])
      await expect(older(test, cursor)).rejects.toMatchObject(INVALID_PARAMS)
    test.close()
  })

  it("refuses a second page while one is in flight", async () => {
    const pending = gate()
    let hold = false
    const test = await harness({
      historyReach: REACH,
      transcript: conversation(12),
      beforeHistory: () => (hold ? pending.held : Promise.resolve()),
    })
    await test.list()
    await open(test)
    hold = true

    const first = older(test, cursorOf(5))
    await waitFor(() => expect(test.history).toHaveBeenCalledTimes(1))
    await expect(older(test, cursorOf(5))).rejects.toMatchObject(INVALID_PARAMS)
    pending.release()

    await expect(first).resolves.toMatchObject({
      _meta: { [HGW_META_KEY]: { history: { nextCursor: cursorOf(10) } } },
    })
    hold = false
    await expect(older(test, cursorOf(10))).resolves.toBeDefined()
    test.close()
  })

  // Everything but history waits for a replay's end, and nothing reaches the
  // socket meanwhile, so no socket bound sees it: a replay held open while
  // the Session streams on holds no more than its bound, past which its
  // reader fell behind and its connection closes, as a slow socket's does.
  it.each([
    { past: "events", heldLimits: { events: 2, bytes: 1_000_000 } },
    { past: "bytes", heldLimits: { events: 1_000, bytes: 200 } },
  ])(
    "closes the connection of a reader whose replay held more $past than it may",
    async ({ heldLimits }) => {
      const pending = gate()
      let hold = false
      let watcher: ServerTurnListener | undefined
      const test = await harness({
        historyReach: REACH,
        transcript: conversation(12),
        heldLimits,
        beforeHistory: () => (hold ? pending.held : Promise.resolve()),
        subscribeTurns: (_scope, listener) => {
          watcher = listener
          return () => undefined
        },
      })
      await test.list()
      await open(test)
      hold = true

      const read = older(test, cursorOf(5))
      await waitFor(() => expect(test.history).toHaveBeenCalledTimes(1))
      for (let count = 1; count <= 10; count += 1)
        watcher!.onNotice!({ severity: "info", title: `Notice ${count}` })
      pending.release()
      await read
      await settled()

      expect(test.fellBehind).toHaveBeenCalledTimes(1)
      const shown = flow(test.recorder).filter((item) =>
        item.startsWith("notice")
      )
      expect(shown.length).toBeLessThan(3)
      test.close()
    }
  )

  // What a replay holds back is folded where a later event says all the
  // earlier one did: a process printing on through the replay holds one
  // step, and each reading only its latest value, so neither alone closes a
  // reader past what it may hold.
  it("holds a process's burst as one step and a reading's latest value alone while a page is read", async () => {
    const pending = gate()
    let hold = false
    let watcher: ServerTurnListener | undefined
    const test = await harness({
      historyReach: REACH,
      transcript: conversation(12),
      heldLimits: { events: 3, bytes: 1_000_000 },
      beforeHistory: () => (hold ? pending.held : Promise.resolve()),
      subscribeTurns: (_scope, listener) => {
        watcher = listener
        return () => undefined
      },
    })
    await test.list()
    await open(test)
    const other = await test.connect("connection-2")
    await other.list()
    await open(other)
    const terminal = {
      kind: TurnEventKind.TerminalOutput,
      terminalId: "run-1:terminal",
      toolCallId: "run-1",
    } as const
    watcher!.onTerminal!("turn-before", { ...terminal, command: "npm run dev" })
    await settled()
    hold = true
    const from = updates(test.recorder).length

    const read = older(test, cursorOf(5))
    await waitFor(() => expect(test.history).toHaveBeenCalled())
    for (let count = 0; count < 10; count += 1)
      watcher!.onTerminal!("turn-before", { ...terminal, data: `${count}` })
    for (const value of ["opus", "sonnet", "opus"])
      await other.agent.request(methods.agent.session.setConfigOption, {
        sessionId: SESSION,
        configId: "model",
        type: "id",
        value,
      })
    // Each switch's readings reach this member after its answer.
    await settled()
    pending.release()
    await read
    await settled()

    expect(test.fellBehind).not.toHaveBeenCalled()
    const after = updates(test.recorder)
      .slice(from)
      .filter(({ sessionId }) => sessionId === SESSION)
      .map(({ update }) => update)
    expect(
      after.flatMap((update) =>
        update.sessionUpdate === "terminal_output_chunk"
          ? [Buffer.from(String(update.data), "base64").toString("utf8")]
          : []
      )
    ).toEqual(["0123456789"])
    expect(
      after.filter(
        ({ sessionUpdate }) => sessionUpdate === "config_option_update"
      )
    ).toMatchObject([
      {
        configOptions: [
          expect.objectContaining({ configId: "model", currentValue: "opus" }),
        ],
      },
    ])
    other.close()
    test.close()
  })

  // ACP: "The snapshot and subsequent live state changes MUST be delivered
  // in order, without replacing a newer state with a stale snapshot". A turn
  // that ends while a page is read is held for the page's replay, and the
  // page's closing state may not tell the view it ended before its last
  // chunks and its own end do.
  it("closes a page read during which the turn ended with no idle before the turn's own end", async () => {
    const pending = gate()
    let hold = false
    const test = await harness({
      historyReach: REACH,
      transcript: conversation(12),
      beforeHistory: () => (hold ? pending.held : Promise.resolve()),
    })
    await test.list()
    await open(test)
    await liveTurn(test, [test])
    hold = true
    const from = test.recorder.entries.length

    const read = older(test, cursorOf(5))
    await waitFor(() => expect(test.history).toHaveBeenCalledTimes(1))
    for (const text of ["One", "Two", "Three"]) chunk(test.sources[0], text)
    test.sources[0]?.emit({ kind: TurnEventKind.TurnEnded })
    await waitFor(() => expect(test.coordinator.state(test.scope)).toBe("idle"))
    pending.release()
    await read
    await test.recorder.wait(endedTurn, "the turn to end")

    const seen = flow(test.recorder, SESSION, from).filter(
      (item) => item.startsWith("state") || item.startsWith("chunk")
    )
    expect(seen.slice(seen.indexOf("chunk Three"))).toEqual([
      "chunk Three",
      "state idle",
    ])
    expect(seen.filter((item) => item === "state idle")).toHaveLength(1)
    test.close()
  })

  // Two replays of one view at once would hold its updates back for as long
  // as a client kept one going: a member resumes one at a time, a resume
  // waiting for a page counting, and reads no page meanwhile.
  it("refuses a resume, or a page, while a resume of the Session is in flight here, one waiting for a page included", async () => {
    const gates: ReturnType<typeof gate>[] = []
    const test = await harness({
      historyReach: REACH,
      transcript: conversation(12),
      beforeHistory: () => gates.shift()?.held ?? Promise.resolve(),
    })
    await test.list()
    await open(test)
    const resume = (replayFrom?: ResumeSessionRequest["replayFrom"]) =>
      test.agent.request(methods.agent.session.resume, {
        sessionId: SESSION,
        cwd: "/",
        ...(replayFrom ? { replayFrom } : {}),
      })
    const pageRead = gate()
    const replayRead = gate()
    gates.push(pageRead, replayRead)
    const reads = test.history.mock.calls.length

    const page = older(test, cursorOf(5))
    await waitFor(() => expect(test.history).toHaveBeenCalledTimes(reads + 1))
    const replayed = resume({ type: "start" })
    await settled()
    expect(test.history).toHaveBeenCalledTimes(reads + 1)
    await expect(resume({ type: HGW_REPLAY_POSITION })).rejects.toMatchObject(
      INVALID_PARAMS
    )
    pageRead.release()
    await expect(page).resolves.toBeDefined()
    await waitFor(() => expect(test.history).toHaveBeenCalledTimes(reads + 2))
    await expect(older(test, cursorOf(5))).rejects.toMatchObject(INVALID_PARAMS)
    await expect(resume()).rejects.toMatchObject(INVALID_PARAMS)
    replayRead.release()

    await expect(replayed).resolves.toBeDefined()
    await expect(older(test, cursorOf(5))).resolves.toBeDefined()
    test.close()
  })

  // ACP: "Every `session/update` that the Agent sends for the session
  // between the request and `replay_complete` MUST be replayed history",
  // and a child is announced "before the first snapshot that lists it". A
  // page whose stored row names a child at work moves the list, which only
  // the page's closing state says, after the row's announcement.
  it("lists a child an older page names at work in the state that closes the page, not inside its replay", async () => {
    const transcript: SessionHistoryResponse["messages"] = conversation(12)
    transcript.splice(4, 0, {
      id: "child-row",
      role: "activity",
      activityType: "CHILD_SESSION",
      content: { childSessionId: "child-1", status: "running" },
    })
    const test = await harness({
      historyReach: REACH,
      transcript,
      translateHistory,
    })
    await test.list()
    await open(test, { replayFrom: { type: "start" } })
    await settled()
    const from = updates(test.recorder).length

    await older(test, cursorOf(5))

    const read = updates(test.recorder)
      .slice(from)
      .flatMap(({ sessionId, update }) =>
        sessionId !== SESSION
          ? []
          : update.sessionUpdate === "subagent_update" ||
              update.sessionUpdate === "replay_complete"
            ? [update.sessionUpdate]
            : update.sessionUpdate === "state_update"
              ? [update.background]
              : []
      )
    expect(read).toEqual([
      "subagent_update",
      "replay_complete",
      [{ type: "subagent", sessionId: "child-1" }],
    ])
    test.close()
  })

  // A browser gives a positioned rejoin 45 s, and resends one that outlasts
  // it, which a resume still in flight refuses for the rest of the
  // transport: the wait for a page counts toward the resume's 30 s join
  // deadline, so it answers within it however long the page reads.
  it("answers a resume that waits for a page by its join deadline", async () => {
    const pending = gate()
    let hold = false
    const test = await harness({
      historyReach: REACH,
      transcript: conversation(12),
      beforeHistory: () => (hold ? pending.held : Promise.resolve()),
    })
    await test.list()
    await open(test)
    hold = true
    const page = older(test, cursorOf(5))
    await waitFor(() => expect(test.history).toHaveBeenCalled())
    const clock = useFakeClock()
    let answered = false
    const resumed = test.agent
      .request(methods.agent.session.resume, {
        sessionId: SESSION,
        cwd: "/",
        replayFrom: { type: HGW_REPLAY_POSITION },
      })
      .finally(() => (answered = true))
    resumed.catch(() => undefined)

    await clock.advance(JOIN_DEADLINE_MS - 1)
    expect(answered).toBe(false)
    await clock.advance(1)
    await clock.advance(0)

    expect(answered).toBe(true)
    pending.release()
    await page.catch(() => undefined)
    test.close()
  })

  it("cuts a turn streamed from its start off every older page it reaches", async () => {
    const watchers: ServerTurnListener[] = []
    const background = new EventSource()
    const turns = [adopted(background)]
    // The live turn stored more rows than a page holds.
    const steps = Array.from({ length: 7 }, (_, index) => ({
      id: `live-${index}`,
      text: `Step ${index}`,
    }))
    const transcript = [
      ...conversation(6),
      storedRow("live-prompt", "user", "Go", NOW),
      ...steps.map(({ id, text }) => storedRow(id, "assistant", text, NOW)),
    ]
    const test = await harness({
      historyReach: REACH,
      providerIds: true,
      transcript,
      // The journal holds the whole turn.
      maxSubscriberEvents: 1_000,
      subscribeTurns: (_scope, watcher) => {
        watchers.push(watcher)
        return () => undefined
      },
      discover: async () => turns.shift(),
    })
    await test.list()
    await open(test, { replayFrom: { type: "start" } })
    background.emit(turnStarted())
    for (const { id, text } of steps) chunk(background, text, id)
    watchers[0]!.onTurn()
    await test.recorder.wait(said("Step 6"), "an update carrying Step 6")

    /** The message ids of the page older than `offset`. */
    const pageIds = async (offset: number) => {
      const from = test.recorder.entries.length
      await older(test, cursorOf(offset))
      return pagedUpdates(test.recorder, from).map(({ messageId }) => messageId)
    }
    const ids = (from: number, to: number) =>
      transcript.slice(from, to).map(({ id }) => id)
    expect(await pageIds(5)).toEqual(ids(4, 7))
    expect(await pageIds(10)).toEqual(ids(0, 4))
    test.close()
  })
})
