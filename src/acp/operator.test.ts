import {
  methods,
  RequestError,
} from "@agentclientprotocol/sdk/experimental/v2/unstable"
import { describe, expect, it, vi } from "vitest"
import { z } from "zod"

import { type SessionHistoryResponse } from "../../protocol"
import {
  HGW_METHODS,
  HGW_META_KEY,
  HGW_REPLAY_BEFORE,
  HGW_REPLAY_POSITION,
  HgwActivityNotificationSchema,
} from "../../protocol/acp"
import {
  ChildSessionStatus,
  PendingRequestKind,
  RepliesTurnInputSchema,
  TurnEventKind,
  type TurnEvent,
} from "../core/events"
import { providerSessionId, sessionId } from "../core/ids"
import { CHILD_FOLLOW_GRACE_MS } from "../core/limits"
import type { ServerTurnListener } from "../core/runtime"
import { useFakeClock } from "../../test/support/fake-clock"
import { createActivityFeed } from "./activity-feed"
import { createReadState } from "./read-state"
import {
  AGENT,
  CAPABILITIES as HARNESS_CAPABILITIES,
  CREATED,
  endedTurn,
  EventSource,
  NOW,
  SESSION,
  harness as acpHarness,
  open,
  prompt,
  sessionRow,
  settled,
  turnStarted,
  updates,
  type HarnessOptions as AcpHarnessOptions,
  type Recorder,
} from "./test-harness"
import * as translators from "./translate"

/**
 * The operator listener end to end in process: the real translators, the real ACP
 * agent, and the real Session coordinator, read state, Session rows, and
 * activity feed, composed exactly as `createOperatorAcpService` composes one
 * accepted connection, against a fake provider engine and an SDK client.
 */

const CLARIFY = "clarify-1"

/** The shared harness's provider, with a Todo projection and a deny choice. */
const CAPABILITIES = {
  ...HARNESS_CAPABILITIES,
  workspace: {
    ...HARNESS_CAPABILITIES.workspace,
    todos: {
      status: "available",
      scope: "session",
      mode: "read-only-projection",
      source: "latest-completed-todo-tool-result",
    },
  },
  interactions: {
    ...HARNESS_CAPABILITIES.interactions,
    approvals: {
      ...HARNESS_CAPABILITIES.interactions.approvals,
      choices: [
        { value: "once", scope: "request" },
        { value: "deny", scope: "request" },
      ],
    },
  },
}

const HISTORY: SessionHistoryResponse = {
  sessionId: SESSION,
  messages: [
    {
      id: "message-user",
      role: "user",
      content: [{ type: "text", text: "Summarize the notes" }],
      createdAt: NOW,
    },
    {
      id: "message-agent",
      role: "assistant",
      content: [{ type: "text", text: "Here they are" }],
      createdAt: NOW,
    },
  ],
  total: 2,
  limit: 500,
  offset: 0,
  nextOffset: 0,
}

/**
 * A clock and a manual scheduler: the read-state debounce runs only when the
 * test advances past it, so exposure never depends on wall time.
 */
function createClock(startMs: number) {
  const tasks = new Map<number, { at: number; run: () => void }>()
  let current = startMs
  let handles = 0
  return {
    now: () => current,
    pending: () => tasks.size,
    schedule(run: () => void, delayMs: number) {
      handles += 1
      tasks.set(handles, { at: current + delayMs, run })
      // Read state only hands the handle back to `cancel`, never to a timer.
      return handles as unknown as ReturnType<typeof setTimeout>
    },
    cancel(handle: ReturnType<typeof setTimeout>) {
      tasks.delete(handle as unknown as number)
    },
    advance(byMs: number) {
      current += byMs
      const due = [...tasks].sort(([, left], [, right]) => left.at - right.at)
      for (const [handle, task] of due)
        if (task.at <= current) {
          tasks.delete(handle)
          task.run()
        }
    },
  }
}

type HarnessOptions = Pick<
  AcpHarnessOptions,
  | "rows"
  | "maxSubscriberEvents"
  | "permission"
  | "question"
  | "translation"
  | "childHistory"
  | "forks"
  | "subscribeTurns"
  | "respondChild"
  | "stopChild"
  | "stopTerminal"
  | "readTerminals"
> & { history?: SessionHistoryResponse }

async function harness({ history, ...options }: HarnessOptions = {}) {
  const clock = createClock(Date.parse(NOW))
  const test = await acpHarness({
    ...options,
    capabilities: CAPABILITIES,
    history: (history ?? HISTORY).messages,
    translators,
    now: clock.now,
    pagesHistory: false,
    // An operator who never answers declines, which the listener cancels.
    question: options.question ?? (async () => ({ action: "decline" })),
    compose: ({ runtimeInstance, catalog }) => ({
      readState: createReadState({
        catalog,
        relighting: runtimeInstance.runtime.translation?.relighting,
        now: clock.now,
        schedule: clock.schedule,
        cancel: clock.cancel,
        onUnreadChanged: () => undefined,
      }),
      activityFeed: createActivityFeed({
        catalog,
        coordinator: runtimeInstance.sessions,
        now: clock.now,
      }),
    }),
  })
  return {
    ...test,
    clock,
    prompt: (text: string) =>
      test.agent.request(methods.agent.session.prompt, {
        sessionId: CREATED,
        prompt: [{ type: "text", text }],
        _meta: { [HGW_META_KEY]: {} },
      }),
  }
}

type Harness = Awaited<ReturnType<typeof harness>>

/** Creates a Session, admits one turn, and returns the segment the engine opened. */
async function runningTurn(test: Harness, text: string) {
  await test.create()
  const accepted = await test.prompt(text)
  await vi.waitFor(() => expect(test.start).toHaveBeenCalledTimes(1))
  const source = test.sources[0]
  if (!source) throw new Error("The engine opened no run segment")
  return {
    source,
    messageId: accepted.messageId,
  }
}

/**
 * The one `elicitation/create` request the client received. An elicitation the
 * SDK rejects never arrives at all: the attachment reports the rejection as
 * `_hgw/error`, so this waits for whichever came first and names it.
 */
async function askedElicitation(test: Harness) {
  const asked = await test.recorder.wait(
    (entry) =>
      entry.method === methods.client.elicitation.create ||
      entry.method === HGW_METHODS.notify.error,
    "the question or the error rejecting it"
  )
  expect(asked.method).toBe(methods.client.elicitation.create)
  return asked
}

/** Run-stream updates only: `session/new` pushes commands and usage out of band. */
function turnUpdates(recorder: Recorder) {
  return updates(recorder).filter((update) => {
    const text = JSON.stringify(update)
    return (
      !text.includes("available_commands_update") &&
      !text.includes("usage_update")
    )
  })
}

/** The window readings the browser received; only a settled turn owes it one. */
function usageUpdates(recorder: Recorder) {
  return updates(recorder).filter((update) =>
    JSON.stringify(update).includes("usage_update")
  )
}

function unreadChanges(recorder: Recorder) {
  return recorder.of(HGW_METHODS.notify.activity).flatMap(({ params }) => {
    const parsed = HgwActivityNotificationSchema.safeParse(params)
    return parsed.success && parsed.data.type === "unread-changed"
      ? [parsed.data]
      : []
  })
}

/** The Session the seeded row names, as the coordinator and the routes see it. */
const SCOPE = {
  agentId: AGENT,
  providerSessionId: providerSessionId(SESSION),
  sessionId: sessionId(SESSION),
}

/**
 * A steered run this connection does not own: the coordinator holds it for a
 * REST subscriber, so a later resume replays its journal from the first event.
 * Each accepted steer publishes the `aos.steer.accepted` the browser owes.
 */
async function steeredRun(test: Harness, corrections: readonly string[]) {
  await test.coordinator.start(
    SCOPE,
    {
      turnId: "run-live",
      messageId: "message-user",
      prompt: "Summarize the notes",
    },
    {
      membershipId: "rest",
      principalId: "operator",
    }
  )
  const source = test.sources[0]
  if (!source) throw new Error("The engine opened no run segment")
  source.emit(turnStarted())
  await vi.waitFor(() => expect(test.coordinator.state(SCOPE)).toBe("running"))
  for (const [index, text] of corrections.entries())
    await test.coordinator.steer(SCOPE, {
      requestId: `steer-${index + 1}`,
      expectedTurnId: "run-live",
      text,
    })
  return source
}

/** History whose last user turn is the correction Hermes persisted mid-turn. */
function correctedHistory(text: string): SessionHistoryResponse {
  return {
    ...HISTORY,
    messages: [
      HISTORY.messages[0]!,
      {
        id: "message-correction",
        role: "user",
        content: [{ type: "text", text }],
        createdAt: NOW,
        correction: true as const,
      },
    ],
  }
}

/** Waits for the live delta that follows the replay, so a drop is observable. */
async function drainedReplay(test: Harness, source: EventSource) {
  source.emit({
    kind: TurnEventKind.MessageChunk,
    messageId: "assistant-live",
    text: "Live",
  })
  await test.recorder.wait(
    (entry) => JSON.stringify(entry.params).includes("Live"),
    "an update carrying Live"
  )
}

/** The steers a turn took, as the user messages its stream showed them as. */
function steerAccepted(recorder: Recorder) {
  const Steer = z.object({
    sessionId: z.string(),
    update: z.object({
      sessionUpdate: z.literal("user_message"),
      messageId: z.string(),
      content: z.tuple([z.object({ text: z.string() })]),
      _meta: z.object({
        [HGW_META_KEY]: z.object({ turnId: z.string(), delivery: z.string() }),
      }),
    }),
  })
  return updates(recorder).flatMap((params) => {
    const steer = Steer.safeParse(params)
    if (!steer.success) return []
    const { sessionId, update } = steer.data
    return [
      {
        sessionId,
        ...update._meta[HGW_META_KEY],
        requestId: update.messageId,
        text: update.content[0].text,
      },
    ]
  })
}

function turnEnded(): TurnEvent {
  return { kind: TurnEventKind.TurnEnded }
}

/**
 * The clarification Hermes raises: one question interrupt asking a single
 * choice, a multi-select, and a free-text question. An adapter that knows which
 * tool call is asking names it.
 */
function turnQuestioned(toolCallId?: string): TurnEvent {
  return {
    kind: TurnEventKind.TurnRequiresAction,
    requests: [
      {
        requestId: CLARIFY,
        kind: PendingRequestKind.Elicitation,
        message: "3 questions require answers",
        ...(toolCallId === undefined ? {} : { toolCallId }),
        questions: [
          {
            text: "Which environment?",
            choices: ["staging", "production"],
            multiple: false,
            custom: true,
          },
          {
            text: "Which services?",
            choices: ["api", "worker", "web"],
            multiple: true,
            custom: true,
          },
          {
            text: "Anything else to watch?",
            choices: [],
            multiple: true,
            custom: true,
          },
        ],
      },
    ],
  }
}

describe("operator ACP listener", () => {
  it("rebuilds from history a run its stream was dropped from", async () => {
    // One event of queue, so the burst below outruns the send the pump awaits.
    const test = await harness({ maxSubscriberEvents: 1 })
    const { source } = await runningTurn(test, "Summarize")
    await test.recorder.wait(
      (entry) => JSON.stringify(entry.params).includes("usage_update"),
      "an update carrying usage_update"
    )

    source.emit(turnStarted())
    for (const delta of ["one", "two", "three", "four"])
      source.emit({
        kind: TurnEventKind.MessageChunk,
        messageId: "assistant-1",
        text: delta,
      })
    source.emit(turnEnded())

    // The view is owed the Session as standard updates, from history, closed
    // by the state the Session is in.
    await test.recorder.wait(
      (entry) => JSON.stringify(entry.params).includes('"state":"idle"'),
      "the closing state"
    )
    const shown = turnUpdates(test.recorder).map(
      ({ update }) => update.sessionUpdate
    )
    expect(shown.slice(shown.indexOf("user_message"))).toEqual([
      "user_message",
      "user_message",
      "agent_message",
      "agent_message_chunk",
      "state_update",
    ])
    // A dropped stream is not an outcome: the run failed nowhere, the turn this
    // browser half-saw does not end in it, and the window it did not read stays
    // at the one reading the Session opened with.
    expect(test.recorder.of(HGW_METHODS.notify.error)).toEqual([])
    expect(JSON.stringify(turnUpdates(test.recorder))).not.toContain("end_turn")
    expect(usageUpdates(test.recorder)).toHaveLength(1)
    expect(test.fellBehind).not.toHaveBeenCalled()
    test.close()
  })

  // A member the Session leaves behind is never left holding it: its socket
  // closes as a reader that fell behind, and its client resumes.
  it.each([
    [
      "falls behind the same turn again",
      async (test: Harness, burst: () => void) => {
        burst()
        await test.recorder.wait(
          (entry) => JSON.stringify(entry.params).includes("Here they are"),
          "the rebuilt view"
        )
        await settled()
        expect(test.fellBehind).not.toHaveBeenCalled()
        burst()
      },
    ],
    [
      "cannot be rebuilt",
      async (test: Harness, burst: () => void) => {
        test.faults.failOnce("history")
        burst()
      },
    ],
  ])(
    "closes the socket of a browser whose view %s",
    async (_label, fallBehind) => {
      // One event of queue, so each burst outruns the send the pump awaits.
      const test = await harness({ maxSubscriberEvents: 1 })
      const { source } = await runningTurn(test, "Summarize")
      source.emit(turnStarted())
      const burst = () => {
        for (const delta of ["one", "two", "three", "four"])
          source.emit({
            kind: TurnEventKind.MessageChunk,
            messageId: "assistant-1",
            text: delta,
          })
      }

      await fallBehind(test, burst)

      await vi.waitFor(() => expect(test.fellBehind).toHaveBeenCalledOnce())
      source.finish()
      test.close()
    }
  )

  // ACP scopes a question to its Session and, optionally, to the tool call
  // that asked it, so a client can show it on that call.
  it("names the tool call that asked a question", async () => {
    const test = await harness()
    const { source } = await runningTurn(test, "Clarify it")

    source.emit(turnStarted())
    source.emit(turnQuestioned("call-clarify"))

    const asked = await askedElicitation(test)
    expect(asked.params).toMatchObject({
      sessionId: CREATED,
      toolCallId: "call-clarify",
      _meta: { [HGW_META_KEY]: { requestId: CLARIFY } },
    })
    source.finish()
    test.close()
  })

  // ACP v2 child Sessions: the parent announces each child it owns before any
  // traffic of the child's, which reaches the client under the child's id.
  it("announces a child before its events, which reach the client as the child's own", async () => {
    const test = await harness()
    const { source } = await runningTurn(test, "Review it")

    source.emit(turnStarted())
    source.emit({
      kind: TurnEventKind.ChildSessionUpdated,
      childSessionId: "child-1",
      toolCallId: "call-spawn",
      title: "Review the notes",
      status: ChildSessionStatus.Running,
    })
    source.emit({
      kind: TurnEventKind.ChildSessionEvent,
      childSessionId: "child-1",
      event: {
        kind: TurnEventKind.MessageChunk,
        messageId: "child-message",
        text: "Reading",
      },
    })

    await test.recorder.wait(
      (entry) => JSON.stringify(entry.params).includes("Reading"),
      "the child's message"
    )
    const childish = updates(test.recorder).filter((params) =>
      JSON.stringify(params).includes("child-1")
    )
    expect(childish).toMatchObject([
      {
        sessionId: CREATED,
        update: {
          sessionUpdate: "subagent_update",
          sessionId: "child-1",
          title: "Review the notes",
          state: { state: "running" },
          _meta: { [HGW_META_KEY]: { toolCallId: "call-spawn" } },
        },
      },
      {
        sessionId: "child-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          messageId: "child-message",
          content: { type: "text", text: "Reading" },
        },
      },
    ])
    source.finish()
    test.close()
  })

  it("asks a child's approval on the child, and its answer continues the parent's turn", async () => {
    const test = await harness({
      permission: async () => ({
        outcome: { outcome: "selected", optionId: "once" },
      }),
    })
    const { source } = await runningTurn(test, "Review it")

    source.emit(turnStarted())
    source.emit({
      kind: TurnEventKind.ChildSessionUpdated,
      childSessionId: "child-1",
      title: "Review the notes",
    })
    source.emit({
      kind: TurnEventKind.TurnRequiresAction,
      requests: [
        {
          requestId: "child-approval",
          kind: PendingRequestKind.Permission,
          childSessionId: "child-1",
          message: "Read the notes?",
          responseSchema: { enum: ["once", "deny"] },
        },
      ],
    })
    source.finish()

    const asked = await test.recorder.wait(
      (entry) => entry.method === methods.client.session.requestPermission,
      "the child's approval"
    )
    expect(asked.params).toMatchObject({ sessionId: "child-1" })
    await vi.waitFor(() => expect(test.start).toHaveBeenCalledTimes(2))
    expect(
      RepliesTurnInputSchema.parse(test.start.mock.calls[1]?.[1]).replies
    ).toMatchObject([{ requestId: "child-approval", status: "resolved" }])
    test.close()
  })

  // Only the Session that announced a child speaks for it: another Session
  // naming that child is shown nothing under the child's id.
  it("shows another Session's events and asks naming a child under that child's id never", async () => {
    const test = await harness({
      permission: async () => ({
        outcome: { outcome: "selected", optionId: "once" },
      }),
    })
    const { source: owner } = await runningTurn(test, "Review it")
    owner.emit(turnStarted())
    owner.emit({
      kind: TurnEventKind.ChildSessionUpdated,
      childSessionId: "child-1",
    })
    await test.recorder.wait(
      (entry) => JSON.stringify(entry.params).includes("subagent_update"),
      "the child's announcement"
    )
    await open(test, { _meta: { [HGW_META_KEY]: { agentId: AGENT } } })
    await prompt(test, "Other work", SESSION)
    await vi.waitFor(() => expect(test.start).toHaveBeenCalledTimes(2))
    const other = test.sources[1]!

    other.emit(turnStarted())
    other.emit({
      kind: TurnEventKind.ChildSessionEvent,
      childSessionId: "child-1",
      event: {
        kind: TurnEventKind.MessageChunk,
        messageId: "stray",
        text: "Speaking for another's child",
      },
    })
    other.emit({
      kind: TurnEventKind.TurnRequiresAction,
      requests: [
        {
          requestId: "stray-approval",
          kind: PendingRequestKind.Permission,
          childSessionId: "child-1",
          message: "Read the notes?",
          responseSchema: { enum: ["once", "deny"] },
        },
      ],
    })

    const asked = await test.recorder.wait(
      (entry) => entry.method === methods.client.session.requestPermission,
      "the stray approval"
    )
    expect(asked.params).toMatchObject({ sessionId: SESSION })
    expect(JSON.stringify(test.recorder.entries)).not.toContain(
      "Speaking for another's child"
    )
    owner.finish()
    other.finish()
    test.close()
  })

  // A client cancels a child's work with session/cancel naming the child, only
  // where the child's capabilities offer it; a notification answers nothing.
  it.each([
    [true, ["child-1"]],
    [false, []],
  ])(
    "cancels a child through the Session that owns it only where the runtime stops it alone (%s)",
    async (cancellable, stopped) => {
      const test = await harness()
      const { source } = await runningTurn(test, "Review it")
      const stopChild = vi.fn<(childSessionId: string) => Promise<void>>(
        async () => undefined
      )
      Object.assign(source, { stopChild })
      source.emit(turnStarted())
      source.emit({
        kind: TurnEventKind.ChildSessionUpdated,
        childSessionId: "child-1",
        cancellable,
      })
      await test.recorder.wait(
        (entry) => JSON.stringify(entry.params).includes("subagent_update"),
        "the child's announcement"
      )

      await test.agent.notify(methods.agent.session.cancel, {
        sessionId: "child-1",
      })

      await vi.waitFor(() =>
        expect(stopChild.mock.calls.map(([id]) => id)).toEqual(stopped)
      )
      // The parent's own work runs on.
      expect(source.stop).not.toHaveBeenCalled()
      source.finish()
      test.close()
    }
  )

  // ACP permits a client nothing on a child its capabilities do not name, and
  // no ordinary Session's method: each is a method not available.
  it("refuses every request naming a child as a method not available", async () => {
    const test = await harness({ forks: true })
    const { source } = await runningTurn(test, "Review it")
    source.emit(turnStarted())
    source.emit({
      kind: TurnEventKind.ChildSessionUpdated,
      childSessionId: "child-1",
    })
    await test.recorder.wait(
      (entry) => JSON.stringify(entry.params).includes("subagent_update"),
      "the child's announcement"
    )
    const child = { sessionId: "child-1" }
    // Every request that names a Session, from the method tables, so one
    // added later fails here until it is refused for a child too. A cancel
    // is a notification, which answers nothing, and is tested on its own.
    const named: Record<string, Record<string, unknown>> = {
      [methods.agent.session.resume]: { ...child, cwd: "/" },
      [methods.agent.session.fork]: { ...child, cwd: "/" },
      [methods.agent.session.prompt]: {
        ...child,
        prompt: [{ type: "text", text: "Hi" }],
      },
      [methods.agent.session.close]: child,
      [methods.agent.session.delete]: child,
      [methods.agent.session.setConfigOption]: {
        ...child,
        configId: "model",
        type: "id",
        value: "opus",
      },
      [methods.agent.session.archive]: child,
      [methods.agent.session.unarchive]: child,
      [methods.agent.session.status]: child,
      [methods.agent.session.options]: { ...child, cwd: "/" },
      [methods.agent.session.setTitle]: { ...child, title: "Renamed" },
      [HGW_METHODS.session.update]: { ...child, title: "Renamed" },
      [HGW_METHODS.session.focus]: child,
      [HGW_METHODS.session.part]: child,
      [HGW_METHODS.session.withdraw]: { ...child, promptId: "p" },
      [HGW_METHODS.session.steerWaiting]: { ...child, promptId: "p" },
      [HGW_METHODS.session.steer]: { ...child, requestId: "s", text: "Hi" },
    }
    const unnamed = new Set<string>([
      methods.agent.session.new,
      methods.agent.session.list,
      methods.agent.session.cancel,
    ])
    expect(Object.keys(named).sort()).toEqual(
      [
        ...Object.values(methods.agent.session),
        ...Object.values(HGW_METHODS.session),
      ]
        .filter((method) => !unnamed.has(method))
        .sort()
    )

    for (const [method, params] of [
      ...Object.entries(named),
      // An older page names its Session as a resume does.
      [
        methods.agent.session.resume,
        {
          ...child,
          cwd: "/",
          replayFrom: { type: HGW_REPLAY_BEFORE, cursor: "MA" },
        },
      ],
    ] as [string, Record<string, unknown>][])
      await expect(
        test.agent.request(method, params),
        method
      ).rejects.toMatchObject({
        code: RequestError.methodNotFound("").code,
        data: { method },
      })
    source.finish()
    test.close()
  })

  // ACP: a child is announced before any traffic of its own, and a child id
  // is never a top-level Session's.
  it("shows nothing of a child unannounced, or of one that names a top-level Session", async () => {
    const test = await harness()
    const { source } = await runningTurn(test, "Review it")
    const said = (text: string) => ({
      kind: TurnEventKind.MessageChunk,
      messageId: "child-message",
      text,
    })

    source.emit(turnStarted())
    source.emit({
      kind: TurnEventKind.ChildSessionEvent,
      childSessionId: "early-child",
      event: said("Too early"),
    })
    // CREATED is the parent itself; SESSION is a row the catalog lists.
    for (const childSessionId of [CREATED, SESSION]) {
      source.emit({ kind: TurnEventKind.ChildSessionUpdated, childSessionId })
      source.emit({
        kind: TurnEventKind.ChildSessionEvent,
        childSessionId,
        event: said("Posing as a top-level Session"),
      })
    }
    source.emit({
      kind: TurnEventKind.MessageChunk,
      messageId: "parent-message",
      text: "Parent goes on",
    })

    await test.recorder.wait(
      (entry) => JSON.stringify(entry.params).includes("Parent goes on"),
      "the parent's own message"
    )
    const shown = JSON.stringify(test.recorder.entries)
    expect(shown).not.toContain("Too early")
    expect(shown).not.toContain("Posing as a top-level Session")
    expect(shown).not.toContain("subagent_update")
    source.finish()
    test.close()
  })

  // ACP lists only work foreground work does not wait on: a child the turn
  // waits on through the call that spawned it is foreground, and one still at
  // work once that call returned is the Session's background work.
  it("lists a child once the call that spawned it returned while it runs, and none its call waited on", async () => {
    const test = await harness()
    const { source } = await runningTurn(test, "Review it")
    const spawned = (childSessionId: string, toolCallId: string) =>
      source.emit({
        kind: TurnEventKind.ChildSessionUpdated,
        childSessionId,
        toolCallId,
        status: ChildSessionStatus.Running,
      })
    const returned = (toolCallId: string) =>
      source.emit({
        kind: TurnEventKind.ToolCallFinished,
        toolCallId,
        output: "{}",
        failed: false,
      })
    source.emit(turnStarted())
    spawned("joined", "call-joined")
    source.emit({
      kind: TurnEventKind.ChildSessionUpdated,
      childSessionId: "joined",
      status: ChildSessionStatus.Idle,
    })
    returned("call-joined")
    spawned("detached", "call-detached")
    returned("call-detached")
    source.emit({ kind: TurnEventKind.TurnEnded })
    source.finish()

    const lists = () =>
      updates(test.recorder).flatMap(({ sessionId, update }) =>
        sessionId === CREATED && update.sessionUpdate === "state_update"
          ? [[update.state, update.background]]
          : []
      )
    await vi.waitFor(() => expect(lists()).toHaveLength(3))
    expect(lists()).toEqual([
      ["running", []],
      ["running", [{ type: "subagent", sessionId: "detached" }]],
      ["idle", [{ type: "subagent", sessionId: "detached" }]],
    ])
    test.close()
  })

  // ACP's parent goes idle while background work goes on: a child still at
  // work after its turn ended reports under its own id, between turns, and
  // its requests and its cancel reach the runtime without any turn.
  describe("a child that outlives its parent's turn", () => {
    async function outlived(
      saved: Pick<HarnessOptions, "history" | "childHistory"> = {},
      ended: TurnEvent = { kind: TurnEventKind.TurnEnded }
    ) {
      let listener: ServerTurnListener | undefined
      const unsubscribed = vi.fn()
      const respondChild = vi.fn<
        NonNullable<AcpHarnessOptions["respondChild"]>
      >(async () => undefined)
      const stopChild = vi.fn<NonNullable<AcpHarnessOptions["stopChild"]>>(
        async () => undefined
      )
      const stopTerminal = vi.fn<
        NonNullable<AcpHarnessOptions["stopTerminal"]>
      >(async () => undefined)
      const test = await harness({
        ...saved,
        subscribeTurns: (_scope, subscribed) => {
          listener = subscribed
          return unsubscribed
        },
        respondChild,
        stopChild,
        stopTerminal,
        permission: async () => ({
          outcome: { outcome: "selected", optionId: "once" },
        }),
      })
      const { source } = await runningTurn(test, "Review it")
      source.emit(turnStarted())
      source.emit({
        kind: TurnEventKind.ChildSessionUpdated,
        childSessionId: "child-1",
        title: "Review the notes",
        status: ChildSessionStatus.Running,
        cancellable: true,
      })
      source.emit(ended)
      source.finish()
      await test.recorder.wait(endedTurn, "the parent turn's end")
      await vi.waitFor(() => expect(listener).toBeDefined())
      const turnId = z
        .object({ turnId: z.string() })
        .parse(test.start.mock.calls[0]?.[1]).turnId
      // The runtime reports the child that outlives the turn with its state.
      listener!.onChild!(turnId, {
        kind: TurnEventKind.ChildSessionUpdated,
        childSessionId: "child-1",
        status: ChildSessionStatus.Running,
      })
      return {
        test,
        listener: listener!,
        turnId,
        respondChild,
        stopChild,
        stopTerminal,
        unsubscribed,
      }
    }

    /** The parent's last state, as the client read it. */
    function latestState(test: Awaited<ReturnType<typeof harness>>) {
      return updates(test.recorder)
        .filter(
          ({ sessionId, update }) =>
            sessionId === CREATED && update.sessionUpdate === "state_update"
        )
        .at(-1)?.update
    }

    // ACP's repeated snapshot moves nothing, and a client sums what each turn
    // spent: the parent's end is said again with each list, without that.
    it("says its parent's end again as its list moves, without what the turn spent", async () => {
      const { test, listener, turnId } = await outlived(
        {},
        {
          kind: TurnEventKind.TurnEnded,
          usage: [{ inputTokens: 10, outputTokens: 2 }],
          cost: { amount: 0.42, currency: "USD" },
        }
      )
      listener.onChild!(turnId, {
        kind: TurnEventKind.ChildSessionUpdated,
        childSessionId: "child-1",
        status: ChildSessionStatus.Idle,
      })
      const states = () =>
        updates(test.recorder).flatMap(({ sessionId, update }) =>
          sessionId === CREATED && update.sessionUpdate === "state_update"
            ? [update]
            : []
        )
      // Running, the turn's end, then its end said again with each list.
      await vi.waitFor(() =>
        expect(states().map(({ background }) => background)).toEqual([
          [],
          [],
          [{ type: "subagent", sessionId: "child-1" }],
          [],
        ])
      )

      const ends = states()
      const spent = { inputTokens: 10, outputTokens: 2, totalTokens: 12 }
      const cost = { amount: 0.42, currency: "USD" }
      expect(ends.at(1)).toMatchObject({
        state: "idle",
        stopReason: "end_turn",
        usage: spent,
        _meta: { [HGW_META_KEY]: { cost } },
      })
      for (const repeated of ends.slice(2)) {
        expect(repeated).toMatchObject({
          state: "idle",
          stopReason: "end_turn",
        })
        expect(repeated).not.toHaveProperty("usage")
        expect(
          (repeated._meta as Record<string, unknown>)[HGW_META_KEY]
        ).not.toHaveProperty("cost")
      }
      test.close()
    })

    // ACP's resume closes with the current state: a state this connection was
    // shown before it closed the Session is no state to say again.
    it("says no state from before a close again as a resume restates it", async () => {
      const { test } = await outlived()
      await test.agent.request(methods.agent.session.close, {
        sessionId: CREATED,
      })
      const before = updates(test.recorder).length

      await test.agent.request(methods.agent.session.resume, {
        sessionId: CREATED,
        cwd: "/",
        replayFrom: { type: HGW_REPLAY_POSITION },
      })

      const stated = updates(test.recorder)
        .slice(before)
        .filter(
          ({ sessionId, update }) =>
            sessionId === CREATED && update.sessionUpdate === "state_update"
        )
      expect(stated.map(({ update }) => update)).toMatchObject([
        {
          state: "idle",
          background: [{ type: "subagent", sessionId: "child-1" }],
        },
      ])
      test.close()
    })

    // ACP lists only work announced first: a background report naming a
    // top-level Session, which no connection announces as a child, is none
    // of this Session's, and the close that stops what the list names stops
    // none of it.
    it("lists no child whose report names a top-level Session, and its close stops none", async () => {
      const { test, listener, turnId, stopChild } = await outlived()
      for (const childSessionId of [SESSION, "child-2"])
        listener.onChild!(turnId, {
          kind: TurnEventKind.ChildSessionUpdated,
          childSessionId,
          status: ChildSessionStatus.Running,
        })

      await vi.waitFor(() =>
        expect(latestState(test)).toMatchObject({
          background: [
            { type: "subagent", sessionId: "child-1" },
            { type: "subagent", sessionId: "child-2" },
          ],
        })
      )
      await test.agent.request(methods.agent.session.close, {
        sessionId: CREATED,
      })
      expect(
        stopChild.mock.calls.map(([, childSessionId]) => childSessionId)
      ).toEqual(["child-1", "child-2"])
      test.close()
    })

    it("streams its updates under its id while its parent is idle, at no position in the parent's turn", async () => {
      const { test, listener, turnId } = await outlived()

      listener.onChild!(turnId, {
        kind: TurnEventKind.ChildSessionEvent,
        childSessionId: "child-1",
        event: {
          kind: TurnEventKind.MessageChunk,
          messageId: "child-message",
          text: "Still working.",
        },
      })
      listener.onChild!(turnId, {
        kind: TurnEventKind.ChildSessionUpdated,
        childSessionId: "child-1",
        status: ChildSessionStatus.Idle,
      })
      await test.recorder.wait(
        (entry) =>
          JSON.stringify(entry.params).includes('"state":"idle"') &&
          JSON.stringify(entry.params).includes("subagent_update"),
        "the child's final report"
      )

      const shown = updates(test.recorder)
      const chunk = shown.find(
        ({ sessionId, update }) =>
          sessionId === "child-1" &&
          update.sessionUpdate === "agent_message_chunk"
      )
      expect(chunk?.update._meta).toMatchObject({
        [HGW_META_KEY]: { turnId, background: true },
      })
      expect(
        shown
          .filter(
            ({ sessionId, update }) =>
              sessionId === CREATED &&
              update.sessionUpdate === "subagent_update"
          )
          .at(-1)?.update
      ).toMatchObject({
        sessionId: "child-1",
        state: { state: "idle", stopReason: "end_turn" },
      })
      test.close()
    })

    it("asks its request on it between turns, and answers it through the runtime", async () => {
      const { test, listener, turnId, respondChild } = await outlived()

      listener.onChildRequest!(turnId, {
        requestId: "late-approval",
        kind: PendingRequestKind.Permission,
        childSessionId: "child-1",
        message: "Read the notes?",
        responseSchema: { enum: ["once", "deny"] },
      })

      const asked = await test.recorder.wait(
        (entry) => entry.method === methods.client.session.requestPermission,
        "the child's late approval"
      )
      expect(asked.params).toMatchObject({ sessionId: "child-1" })
      await vi.waitFor(() =>
        expect(respondChild).toHaveBeenCalledWith(
          expect.objectContaining({ sessionId: sessionId(CREATED) }),
          expect.objectContaining({
            requestId: "late-approval",
            status: "resolved",
          })
        )
      )
      // Its parent ran no turn for it.
      expect(test.start).toHaveBeenCalledTimes(1)
      test.close()
    })

    // A reload or a reconnect leaves the Session unwatched for a moment: the
    // child is followed through it, and the browser back reads how it is now.
    it("keeps following it while its only viewer reconnects, and restates it to the viewer back", async () => {
      const { test, listener, turnId, unsubscribed } = await outlived()
      test.close()
      listener.onChild!(turnId, {
        kind: TurnEventKind.ChildSessionUpdated,
        childSessionId: "child-1",
        status: ChildSessionStatus.Idle,
        summary: "Notes reviewed.",
      })

      const asked = test.discover.mock.calls.length
      const back = await test.connect("connection-2")
      await back.list()
      await back.agent.request(methods.agent.session.resume, {
        sessionId: CREATED,
        cwd: "/",
        replayFrom: { type: HGW_REPLAY_POSITION },
      })
      // A turn the runtime started meanwhile had no member to adopt it as.
      await vi.waitFor(() =>
        expect(test.discover.mock.calls.length).toBeGreaterThan(asked)
      )
      const restated = await back.recorder.wait(
        (entry) =>
          JSON.stringify(entry.params).includes("subagent_update") &&
          JSON.stringify(entry.params).includes('"state":"idle"'),
        "the child's report restated"
      )

      expect(restated.params).toMatchObject({
        sessionId: CREATED,
        update: {
          sessionUpdate: "subagent_update",
          sessionId: "child-1",
          state: { state: "idle", stopReason: "end_turn" },
          _meta: {
            [HGW_META_KEY]: {
              turnId,
              background: true,
              summary: "Notes reviewed.",
            },
          },
        },
      })
      expect(unsubscribed).not.toHaveBeenCalled()
      back.close()
    })

    // No turn's journal keeps what a background child streams, so a view a
    // reconnect positions in a later turn lacks what the child streamed
    // meanwhile: the Session is replayed from history instead, as for a lost
    // cursor, the child's saved transcript with it.
    it("replays the Session to a viewer who reconnects into a later turn while a child works on", async () => {
      const { test } = await outlived({
        history: {
          ...HISTORY,
          messages: [
            ...HISTORY.messages,
            {
              id: "child-row",
              role: "activity",
              activityType: "CHILD_SESSION",
              content: {
                childSessionId: "child-1",
                title: "Review the notes",
                status: "running",
              },
            },
          ],
        },
        childHistory: async () => ({
          sessionId: "child-1",
          messages: [
            {
              id: "child-message",
              role: "assistant",
              content: [{ type: "text", text: "Saved while away." }],
              createdAt: NOW,
            },
          ],
          total: 1,
          limit: 500,
          offset: 0,
          nextOffset: 0,
        }),
      })
      await test.prompt("Next")
      await vi.waitFor(() => expect(test.start).toHaveBeenCalledTimes(2))
      const next = test.sources[1]!
      next.emit(turnStarted())
      next.emit({
        kind: TurnEventKind.MessageChunk,
        messageId: "next-message",
        text: "Working on the next",
      })
      await test.recorder.wait(
        (entry) => JSON.stringify(entry.params).includes("Working on the next"),
        "the later turn's reply"
      )
      const turnId = z
        .object({ turnId: z.string() })
        .parse(test.start.mock.calls[1]?.[1]).turnId
      const cursor = Math.max(
        ...updates(test.recorder).flatMap(({ update }) => {
          const hgw = (
            update as {
              _meta?: { hgw?: { turnId?: unknown; sequence?: unknown } }
            }
          )._meta?.hgw
          return hgw?.turnId === turnId && typeof hgw.sequence === "number"
            ? [hgw.sequence]
            : []
        })
      )
      test.close()

      const back = await test.connect("connection-2")
      await back.list()
      await back.agent.request(methods.agent.session.resume, {
        sessionId: CREATED,
        cwd: "/",
        replayFrom: { type: HGW_REPLAY_POSITION, turnId, from: cursor + 1 },
      })
      const saved = await back.recorder.wait(
        (entry) => JSON.stringify(entry.params).includes("Saved while away."),
        "the child's saved transcript"
      )

      expect(saved.params).toMatchObject({ sessionId: "child-1" })
      // The rebuilt view joins the Session, which still follows the child.
      await back.recorder.wait(
        (entry) =>
          JSON.stringify(entry.params).includes("subagent_update") &&
          JSON.stringify(entry.params).includes('"background":true'),
        "the child's report restated"
      )
      back.close()
    })

    it("stops following it once nobody comes back within the grace", async () => {
      const { test, unsubscribed } = await outlived()
      const clock = useFakeClock()
      test.close()
      await clock.advance(CHILD_FOLLOW_GRACE_MS - 1)
      expect(unsubscribed).not.toHaveBeenCalled()

      await clock.advance(1)
      expect(unsubscribed).toHaveBeenCalledTimes(1)
    })

    it("gives a viewer who comes back and leaves again the whole grace", async () => {
      const { test, unsubscribed } = await outlived()
      const clock = useFakeClock()
      test.close()
      await clock.advance(CHILD_FOLLOW_GRACE_MS / 2)
      const back = await test.connect("connection-2")
      await back.list()
      await back.agent.request(methods.agent.session.resume, {
        sessionId: CREATED,
        cwd: "/",
        replayFrom: { type: HGW_REPLAY_POSITION },
      })
      back.close()

      await clock.advance(CHILD_FOLLOW_GRACE_MS - 1)
      expect(unsubscribed).not.toHaveBeenCalled()
      await clock.advance(1)
      expect(unsubscribed).toHaveBeenCalledTimes(1)
    })

    // Restating a child long over would announce it to a view that may not
    // hold its turn, as if it had just been spawned.
    it("tells a member who joins later of no child over for longer than the grace", async () => {
      const { test, listener, turnId } = await outlived()
      const clock = useFakeClock()
      listener.onChild!(turnId, {
        kind: TurnEventKind.ChildSessionUpdated,
        childSessionId: "child-1",
        status: ChildSessionStatus.Idle,
      })
      await clock.advance(CHILD_FOLLOW_GRACE_MS)

      const later = await test.connect("connection-2")
      await later.list()
      await later.agent.request(methods.agent.session.resume, {
        sessionId: CREATED,
        cwd: "/",
        replayFrom: { type: HGW_REPLAY_POSITION },
      })
      await clock.advance(0)

      expect(JSON.stringify(later.recorder.entries)).not.toContain("child-1")
      later.close()
      test.close()
    })

    /** Each `terminal_update` and listing state a browser read, in order. */
    function terminalTrail(recorder: Recorder, terminalId: string): string[] {
      return updates(recorder)
        .filter(({ sessionId }) => sessionId === CREATED)
        .flatMap(({ update }) => {
          if (
            update.sessionUpdate === "terminal_update" &&
            update.terminalId === terminalId
          )
            return ["announced"]
          if (
            update.sessionUpdate === "terminal_output_chunk" &&
            update.terminalId === terminalId
          )
            return ["output"]
          return update.sessionUpdate === "state_update" &&
            JSON.stringify(update.background).includes(terminalId)
            ? ["listed"]
            : []
        })
    }

    // ACP: an item is announced "before the first snapshot that lists it",
    // with a terminal's `terminal_update`, whatever its runtime first reports
    // of it: here neither its command nor anything but its output.
    it("announces a terminal before any state lists it, live and to a member who joins later, should output be the first heard of it", async () => {
      const { test, listener, turnId } = await outlived()
      const terminal = {
        kind: TurnEventKind.TerminalOutput,
        terminalId: "run-1:terminal",
        toolCallId: "run-1",
      } as const
      listener.onTerminal!(turnId, { ...terminal, data: "booting\n" })
      await vi.waitFor(() =>
        expect(terminalTrail(test.recorder, "run-1:terminal")).toContain(
          "listed"
        )
      )

      const later = await test.connect("connection-2")
      await later.list()
      await later.agent.request(methods.agent.session.resume, {
        sessionId: CREATED,
        cwd: "/",
        replayFrom: { type: HGW_REPLAY_POSITION },
      })

      expect(terminalTrail(test.recorder, "run-1:terminal")).toEqual([
        "announced",
        "listed",
        "output",
      ])
      expect(terminalTrail(later.recorder, "run-1:terminal")).toEqual([
        "announced",
        "listed",
      ])
      later.close()
      test.close()
    })

    // ACP: "While it is listed, the Agent SHOULD keep its output current",
    // and a terminal's `output` is a replacement snapshot: a member who joins
    // later is shown the latest the gateway holds, masked as its live output
    // is.
    it("restates a terminal to a member who joins later with the latest output it printed after its turn, masked", async () => {
      const { test, listener, turnId } = await outlived()
      const secret = ["token", "abcdefgh1234"].join("=")
      const terminal = {
        kind: TurnEventKind.TerminalOutput,
        terminalId: "run-1:terminal",
        toolCallId: "run-1",
      } as const
      listener.onTerminal!(turnId, { ...terminal, command: "npm run dev" })
      listener.onTerminal!(turnId, { ...terminal, data: "ready\n" })
      listener.onTerminal!(turnId, {
        ...terminal,
        data: `deploy --${secret}\n`,
      })

      const later = await test.connect("connection-2")
      await later.list()
      await later.agent.request(methods.agent.session.resume, {
        sessionId: CREATED,
        cwd: "/",
        replayFrom: { type: HGW_REPLAY_POSITION },
      })

      const restated = updates(later.recorder).flatMap(({ update }) =>
        update.sessionUpdate === "terminal_update" && update.output
          ? [
              Buffer.from(
                z.object({ data: z.string() }).parse(update.output).data,
                "base64"
              ).toString("utf8"),
            ]
          : []
      )
      expect(restated).toEqual([
        "ready\ndeploy --token=[credential redacted]\n",
      ])
      expect(JSON.stringify(later.recorder.entries)).not.toContain("abcdefgh")
      later.close()
      test.close()
    })

    // ACP: "Before it, the Agent MUST send a current update for each listed
    // item that the requested replay did not already deliver at its current
    // state." A view rebuilt from the start on the connection that holds the
    // Session is replayed nothing of the work that outlived its turn, and is
    // told it again before the state that lists it.
    it("restates the work that outlived its turn before the state a from-start resume on the same connection closes with", async () => {
      const { test, listener, turnId } = await outlived()
      listener.onTerminal!(turnId, {
        kind: TurnEventKind.TerminalOutput,
        terminalId: "run-1:terminal",
        toolCallId: "run-1",
        command: "npm run dev",
      })
      await vi.waitFor(() =>
        expect(latestState(test)).toMatchObject({
          background: [
            { type: "subagent", sessionId: "child-1" },
            { type: "terminal", terminalId: "run-1:terminal" },
          ],
        })
      )
      const from = updates(test.recorder).length

      await test.agent.request(methods.agent.session.resume, {
        sessionId: CREATED,
        cwd: "/",
        replayFrom: { type: "start" },
      })

      const resumed = updates(test.recorder)
        .slice(from)
        .flatMap(({ sessionId, update }) =>
          sessionId !== CREATED
            ? []
            : update.sessionUpdate === "subagent_update"
              ? [`announced ${update.sessionId}`]
              : update.sessionUpdate === "terminal_update"
                ? [`announced ${update.terminalId}`]
                : update.sessionUpdate === "replay_complete"
                  ? ["replay complete"]
                  : update.sessionUpdate === "state_update"
                    ? [update.background]
                    : []
        )
      const complete = resumed.indexOf("replay complete")
      expect(resumed.slice(complete + 1)).toEqual([
        "announced child-1",
        "announced run-1:terminal",
        [
          { type: "subagent", sessionId: "child-1" },
          { type: "terminal", terminalId: "run-1:terminal" },
        ],
      ])
      test.close()
    })

    it("cancels it between turns through the runtime", async () => {
      const { test, stopChild } = await outlived()

      await test.agent.notify(methods.agent.session.cancel, {
        sessionId: "child-1",
      })

      await vi.waitFor(() =>
        expect(stopChild).toHaveBeenCalledWith(
          expect.objectContaining({ sessionId: sessionId(CREATED) }),
          "child-1"
        )
      )
      test.close()
    })

    // ACP's cancel stops the foreground alone; its close, and a delete, which
    // closes first, stop the background work too: everything in the latest
    // list, each child still at work or `unknown`, which is no idle, and each
    // process still running, and nothing already over.
    it.each([
      ["closes", methods.agent.session.close],
      ["is deleted", methods.agent.session.delete],
    ] as const)(
      "stops everything its parent's latest list names as the parent %s, and nothing as it is cancelled",
      async (_ending, method) => {
        const { test, listener, turnId, stopChild, stopTerminal } =
          await outlived()
        // A report naming a top-level Session is no child of this one's, and
        // is neither listed nor stopped.
        for (const [childSessionId, status] of [
          ["child-2", ChildSessionStatus.Running],
          ["child-3", ChildSessionStatus.Idle],
          ["child-4", ChildSessionStatus.Unknown],
          [SESSION, ChildSessionStatus.Running],
        ] as const)
          listener.onChild!(turnId, {
            kind: TurnEventKind.ChildSessionUpdated,
            childSessionId,
            status,
          })
        // A process the turn left running, and one that exited since.
        for (const [terminalId, exit] of [
          ["run-1:terminal", undefined],
          ["run-2:terminal", { exitCode: 0 }],
        ] as const)
          listener.onTerminal!(turnId, {
            kind: TurnEventKind.TerminalOutput,
            terminalId,
            toolCallId: terminalId.replace(":terminal", ""),
            command: "npm run dev",
            ...(exit ? { exit } : {}),
          })
        await test.recorder.wait(
          (entry) => JSON.stringify(entry.params).includes("child-3"),
          "the child that is over"
        )
        await vi.waitFor(() =>
          expect(latestState(test)).toMatchObject({
            background: [
              { type: "subagent", sessionId: "child-1" },
              { type: "subagent", sessionId: "child-2" },
              { type: "subagent", sessionId: "child-4" },
              { type: "terminal", terminalId: "run-1:terminal" },
            ],
          })
        )

        await test.agent.notify(methods.agent.session.cancel, {
          sessionId: CREATED,
        })
        await test.agent.request(method, { sessionId: CREATED })

        expect(stopChild.mock.calls).toEqual(
          ["child-1", "child-2", "child-4"].map((childSessionId) => [
            expect.objectContaining({ sessionId: sessionId(CREATED) }),
            childSessionId,
          ])
        )
        expect(stopTerminal.mock.calls).toEqual([
          [
            expect.objectContaining({ sessionId: sessionId(CREATED) }),
            "run-1:terminal",
          ],
        ])
        test.close()
      }
    )
  })

  // ACP: "Before it, the Agent MUST send a current update for each listed
  // item that the requested replay did not already deliver at its current
  // state." A reconnect positioned in the live turn is replayed what came
  // after its cursor alone: the work the turn left running before it, a
  // child and a process whose calls returned, is listed all the same, and a
  // close in that window stops it.
  it("lists the work a live turn detached before a positioned reconnect's cursor, announced first with the output the journal holds, and its close stops it", async () => {
    const stopChild = vi.fn<NonNullable<AcpHarnessOptions["stopChild"]>>(
      async () => undefined
    )
    const stopTerminal = vi.fn<NonNullable<AcpHarnessOptions["stopTerminal"]>>(
      async () => undefined
    )
    const test = await harness({ stopChild, stopTerminal })
    const { source } = await runningTurn(test, "Review it")
    source.emit(turnStarted())
    source.emit({
      kind: TurnEventKind.ChildSessionUpdated,
      childSessionId: "child-1",
      toolCallId: "call-1",
      status: ChildSessionStatus.Running,
    })
    source.emit({
      kind: TurnEventKind.TerminalOutput,
      terminalId: "run-2:terminal",
      toolCallId: "run-2",
      command: "npm run dev",
    })
    // What it printed is in the turn's journal, a credential among it.
    source.emit({
      kind: TurnEventKind.TerminalOutput,
      terminalId: "run-2:terminal",
      toolCallId: "run-2",
      data: `ready\n${["token", "abcdefgh1234"].join("=")}\n`,
    })
    for (const toolCallId of ["call-1", "run-2"])
      source.emit({
        kind: TurnEventKind.ToolCallFinished,
        toolCallId,
        output: "{}",
        failed: false,
      })
    source.emit({
      kind: TurnEventKind.MessageChunk,
      messageId: "parent-message",
      text: "Both run on",
    })
    await test.recorder.wait(
      (entry) => JSON.stringify(entry.params).includes("Both run on"),
      "the parent's message"
    )
    const turnId = z
      .object({ turnId: z.string() })
      .parse(test.start.mock.calls[0]?.[1]).turnId
    const cursor = Math.max(
      ...updates(test.recorder).flatMap(({ update }) => {
        const hgw = (
          update as {
            _meta?: { hgw?: { turnId?: unknown; sequence?: unknown } }
          }
        )._meta?.hgw
        return hgw?.turnId === turnId && typeof hgw.sequence === "number"
          ? [hgw.sequence]
          : []
      })
    )
    test.close()

    const back = await test.connect("connection-2")
    await back.list()
    await back.agent.request(methods.agent.session.resume, {
      sessionId: CREATED,
      cwd: "/",
      replayFrom: { type: HGW_REPLAY_POSITION, turnId, from: cursor + 1 },
    })

    const shown = updates(back.recorder).flatMap(({ sessionId, update }) =>
      sessionId !== CREATED
        ? []
        : update.sessionUpdate === "subagent_update"
          ? [`announced ${update.sessionId}`]
          : update.sessionUpdate === "terminal_update"
            ? [`announced ${update.terminalId}`]
            : update.sessionUpdate === "state_update"
              ? [update.background]
              : []
    )
    expect(shown.at(-1)).toEqual([
      { type: "subagent", sessionId: "child-1" },
      { type: "terminal", terminalId: "run-2:terminal" },
    ])
    expect(shown.slice(0, -1)).toEqual(
      expect.arrayContaining(["announced child-1", "announced run-2:terminal"])
    )
    // ACP: "While it is listed, the Agent SHOULD keep its output current".
    const restated = updates(back.recorder).flatMap(({ update }) =>
      update.sessionUpdate === "terminal_update" && update.output
        ? [
            Buffer.from(
              z.object({ data: z.string() }).parse(update.output).data,
              "base64"
            ).toString("utf8"),
          ]
        : []
    )
    expect(restated).toEqual(["ready\ntoken=[credential redacted]\n"])
    // The close's Stop ends the turn, and its list is stopped beside it.
    source.stop.mockImplementation(async () => {
      source.emit({ kind: TurnEventKind.TurnEnded })
      source.finish()
      return "stopping"
    })
    await back.agent.request(methods.agent.session.close, {
      sessionId: CREATED,
    })
    expect(stopChild.mock.calls.map(([, id]) => id)).toEqual(["child-1"])
    expect(stopTerminal.mock.calls.map(([, id]) => id)).toEqual([
      "run-2:terminal",
    ])
    back.close()
  })

  // ACP has each listed item's current update precede the state a resume
  // closes with: the runtime's read of the processes a Session's turns left
  // running, which takes its time, reaches the view first.
  it("waits for the runtime's read of a Session's terminals before a resume's state, which lists each", async () => {
    let listener: ServerTurnListener | undefined
    const readTerminals = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
      listener?.onTerminal?.("turn-before", {
        kind: TurnEventKind.TerminalOutput,
        terminalId: "run-1:terminal",
        toolCallId: "run-1",
        command: "npm run dev",
      })
    })
    const test = await harness({
      subscribeTurns: (_scope, subscribed) => {
        listener = subscribed
        return () => undefined
      },
      readTerminals,
    })

    await test.agent.request(methods.agent.session.resume, {
      sessionId: SESSION,
      cwd: "/",
      replayFrom: { type: "start" },
      _meta: { [HGW_META_KEY]: { agentId: AGENT } },
    })

    const shown = updates(test.recorder).flatMap(({ sessionId, update }) =>
      sessionId === SESSION &&
      (update.sessionUpdate === "terminal_update" ||
        update.sessionUpdate === "state_update")
        ? [update]
        : []
    )
    expect(shown).toMatchObject([
      { sessionUpdate: "terminal_update", command: "npm run dev" },
      {
        sessionUpdate: "state_update",
        background: [{ type: "terminal", terminalId: "run-1:terminal" }],
      },
    ])
    expect(readTerminals).toHaveBeenCalledTimes(1)
    test.close()
  })

  // ACP replays a child through its parent's from-start resume: the child's
  // announcement, then the child's own updates, under its id.
  it("replays a stored child Session from the start: its announcement, its transcript, then the end of its replay", async () => {
    const childHistory = vi.fn(async (): Promise<SessionHistoryResponse> => ({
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
    }))
    const test = await harness({
      childHistory,
      history: {
        ...HISTORY,
        messages: [
          ...HISTORY.messages,
          {
            id: "child-row",
            role: "activity",
            activityType: "CHILD_SESSION",
            content: {
              childSessionId: "child-1",
              title: "Review the notes",
              status: "idle",
            },
          },
        ],
      },
    })

    await test.agent.request(methods.agent.session.resume, {
      sessionId: SESSION,
      cwd: "/",
      replayFrom: { type: "start" },
      _meta: { [HGW_META_KEY]: { agentId: AGENT } },
    })
    await test.recorder.wait(
      (entry) => JSON.stringify(entry.params).includes("Two notes were stale"),
      "the child's transcript"
    )

    const childish = updates(test.recorder).filter((params) =>
      JSON.stringify(params).includes("child-")
    )
    expect(
      childish.map(({ sessionId, update }) => [sessionId, update.sessionUpdate])
    ).toEqual([
      [SESSION, "subagent_update"],
      ["child-1", "agent_message"],
      ["child-1", "agent_message_chunk"],
      ["child-1", "replay_complete"],
    ])
    expect(childHistory).toHaveBeenCalledWith(AGENT, SESSION, "child-1")
    test.close()
  })

  // ACP: "A detached child is listed while its state is not `idle`." A
  // stored row names the state its runtime stored a child in: one at work,
  // waiting or `unknown` is listed after the row announced it, and a close
  // asks it stopped; one over, or one whose row names no state, is not.
  it("lists a stored child while its row names it not over, after announcing it, and its close stops it", async () => {
    const stopChild = vi.fn<NonNullable<AcpHarnessOptions["stopChild"]>>(
      async () => undefined
    )
    const row = (childSessionId: string, status?: string) => ({
      id: `row-${childSessionId}`,
      role: "activity" as const,
      activityType: "CHILD_SESSION" as const,
      content: {
        childSessionId,
        ...(status === undefined ? {} : { status }),
      },
    })
    const test = await harness({
      stopChild,
      history: {
        ...HISTORY,
        messages: [
          ...HISTORY.messages,
          row("child-running", "running"),
          row("child-unknown", "unknown"),
          row("child-idle", "idle"),
          row("child-failed", "failed"),
          row("child-unstated"),
        ],
      } as SessionHistoryResponse,
    })

    await test.agent.request(methods.agent.session.resume, {
      sessionId: SESSION,
      cwd: "/",
      replayFrom: { type: "start" },
      _meta: { [HGW_META_KEY]: { agentId: AGENT } },
    })

    const shown = updates(test.recorder).flatMap(({ sessionId, update }) =>
      sessionId !== SESSION
        ? []
        : update.sessionUpdate === "subagent_update"
          ? [update.sessionId]
          : update.sessionUpdate === "state_update"
            ? [update.background]
            : []
    )
    expect(shown).toEqual([
      "child-running",
      "child-unknown",
      "child-idle",
      "child-failed",
      "child-unstated",
      [
        { type: "subagent", sessionId: "child-running" },
        { type: "subagent", sessionId: "child-unknown" },
      ],
    ])
    await test.agent.request(methods.agent.session.close, {
      sessionId: SESSION,
    })
    expect(stopChild.mock.calls.map(([, id]) => id)).toEqual([
      "child-running",
      "child-unknown",
    ])
    test.close()
  })

  // A child's own transcript names its children as the parent's names it:
  // each is announced under the child that owns it, by the same checks.
  it("replays a child's own children under it, refusing one that names a top-level Session or the child itself", async () => {
    const row = (childSessionId: string) => ({
      id: `row-${childSessionId}`,
      role: "activity" as const,
      activityType: "CHILD_SESSION" as const,
      content: { childSessionId, title: `Posing as ${childSessionId}` },
    })
    const test = await harness({
      childHistory: async () => ({
        sessionId: "child-1",
        messages: [row("grandchild-1"), row(SESSION), row("child-1")],
        total: 3,
        limit: 500,
        offset: 0,
        nextOffset: 0,
      }),
      history: {
        ...HISTORY,
        messages: [...HISTORY.messages, row("child-1")],
      },
    })

    await test.agent.request(methods.agent.session.resume, {
      sessionId: SESSION,
      cwd: "/",
      replayFrom: { type: "start" },
      _meta: { [HGW_META_KEY]: { agentId: AGENT } },
    })
    await test.recorder.wait(
      (entry) => JSON.stringify(entry.params).includes("grandchild-1"),
      "the grandchild's announcement"
    )
    await settled()

    expect(
      updates(test.recorder).flatMap(({ sessionId, update }) =>
        update.sessionUpdate === "subagent_update"
          ? [[sessionId, update.sessionId]]
          : []
      )
    ).toEqual([
      [SESSION, "child-1"],
      ["child-1", "grandchild-1"],
    ])
    // Announced, the grandchild is a child no request may name.
    await expect(
      test.agent.request(HGW_METHODS.session.focus, {
        sessionId: "grandchild-1",
      })
    ).rejects.toMatchObject({ code: RequestError.methodNotFound("").code })
    test.close()
  })

  // A reconnect is a new connection, which knows no child: one announced
  // before its cursor is announced again, and its replay ended, ahead of the
  // events after it.
  it("announces a child again to a positioned reconnect, ends its replay, then streams the child's events after the cursor", async () => {
    const test = await harness()
    const { source } = await runningTurn(test, "Review it")
    const said = (text: string) => ({
      kind: TurnEventKind.ChildSessionEvent,
      childSessionId: "child-1",
      event: {
        kind: TurnEventKind.MessageChunk,
        messageId: "child-message",
        text,
      },
    })
    source.emit(turnStarted())
    source.emit({
      kind: TurnEventKind.ChildSessionUpdated,
      childSessionId: "child-1",
      title: "Review the notes",
      status: ChildSessionStatus.Running,
    })
    source.emit(said("Before the drop"))
    await test.recorder.wait(
      (entry) => JSON.stringify(entry.params).includes("Before the drop"),
      "the child's first words"
    )
    const { turnId } = test.coordinator.snapshot(test.scope)
    const cursor = Math.max(
      ...updates(test.recorder).flatMap(({ update }) => {
        const sequence = (
          update as { _meta?: { hgw?: { sequence?: unknown } } }
        )._meta?.hgw?.sequence
        return typeof sequence === "number" ? [sequence] : []
      })
    )

    const reconnected = await test.connect("connection-2")
    await reconnected.list()
    await reconnected.agent.request(methods.agent.session.resume, {
      sessionId: CREATED,
      cwd: "/",
      replayFrom: { type: HGW_REPLAY_POSITION, turnId, from: cursor + 1 },
    })
    source.emit(said("After the drop"))
    await reconnected.recorder.wait(
      (entry) => JSON.stringify(entry.params).includes("After the drop"),
      "the child's words after the cursor"
    )

    const childish = updates(reconnected.recorder).filter((params) =>
      JSON.stringify(params).includes("child-1")
    )
    expect(childish).toMatchObject([
      {
        sessionId: CREATED,
        update: { sessionUpdate: "subagent_update", title: "Review the notes" },
      },
      { sessionId: "child-1", update: { sessionUpdate: "replay_complete" } },
      {
        sessionId: "child-1",
        update: { sessionUpdate: "agent_message_chunk" },
      },
    ])
    expect(JSON.stringify(reconnected.recorder.entries)).not.toContain(
      "Before the drop"
    )
    source.finish()
    test.close()
    reconnected.close()
  })

  it("delivers a multi-select question the SDK accepts", async () => {
    const test = await harness({
      question: async () => ({
        action: "accept",
        content: {
          q0: "production",
          q1: ["api", "the nightly billing job"],
          q2: "watch the queue depth",
        },
      }),
    })
    const { source } = await runningTurn(test, "Clarify it")

    source.emit(turnStarted())
    source.emit(turnQuestioned())
    source.finish()

    await askedElicitation(test)

    // Every answer resumes the run, including the choice no question offered.
    await vi.waitFor(() => expect(test.start).toHaveBeenCalledTimes(2))
    const resumed = RepliesTurnInputSchema.parse(test.start.mock.calls[1]?.[1])
    expect(resumed.replies).toEqual([
      {
        requestId: CLARIFY,
        status: "resolved",
        payload: {
          answers: [
            ["production"],
            ["api", "the nightly billing job"],
            ["watch the queue depth"],
          ],
        },
      },
    ])
    test.close()
  })

  // The operator's stack masks every runtime's tool data on its way out.
  it("masks a credential in a tool call the operator is shown", async () => {
    const test = await harness()
    const { source } = await runningTurn(test, "Deploy it")
    const secret = ["token", "abcdefgh1234"].join("=")

    source.emit(turnStarted())
    source.emit({
      kind: TurnEventKind.ToolCallStarted,
      toolCallId: "call-3",
      title: `deploy --${secret}`,
    })
    source.finish()

    const shown = await test.recorder.wait(
      (entry) => JSON.stringify(entry.params).includes("call-3"),
      "the tool call"
    )
    expect(shown.params).toMatchObject({
      update: { title: "deploy --token=[credential redacted]" },
    })
    expect(JSON.stringify(test.recorder.entries)).not.toContain(secret)
    test.close()
  })

  it("records the answers on the tool call that asked them", async () => {
    const test = await harness({
      question: async () => ({
        action: "accept",
        content: { q0: "production", q1: ["api", "web"], q2: "the queue" },
      }),
    })
    const { source } = await runningTurn(test, "Clarify it")

    source.emit(turnStarted())
    source.emit(turnQuestioned("call-9"))
    source.finish()

    const recorded = await test.recorder.wait(
      (entry) => JSON.stringify(entry.params).includes("tool_call_update"),
      "an update carrying tool_call_update"
    )
    expect(recorded.params).toMatchObject({
      sessionId: CREATED,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "call-9",
        status: "completed",
        rawOutput: {
          status: "answered",
          responses: [
            { question: "Which environment?", answers: ["production"] },
            { question: "Which services?", answers: ["api", "web"] },
            { question: "Anything else to watch?", answers: ["the queue"] },
          ],
        },
      },
    })
    test.close()
  })

  it("acknowledges the focused Session's read state once the debounce elapses", async () => {
    const test = await harness({ rows: [sessionRow({ unread: true })] })
    await test.list()
    await test.recorder.wait(
      () => unreadChanges(test.recorder).length > 0,
      "the Session's unread change"
    )
    expect(unreadChanges(test.recorder)).toMatchObject([{ unread: true }])

    await test.agent.request(HGW_METHODS.session.focus, { sessionId: SESSION })
    await vi.waitFor(() => expect(test.clock.pending()).toBe(1))
    test.clock.advance(500)

    await vi.waitFor(() =>
      expect(test.updateSession).toHaveBeenCalledWith(AGENT, SESSION, {
        unread: false,
      })
    )
    expect(test.updateSession).toHaveBeenCalledTimes(1)
    await test.recorder.wait(
      () => unreadChanges(test.recorder).length === 2,
      "the Session's read change"
    )
    expect(unreadChanges(test.recorder)[1]).toMatchObject({
      agentId: AGENT,
      sessionId: SESSION,
      type: "unread-changed",
      unread: false,
    })
    test.close()
  })

  it("replays history before answering the resume of an idle Session", async () => {
    const test = await harness()

    await test.agent.request(methods.agent.session.resume, {
      sessionId: SESSION,
      cwd: "/",
      replayFrom: { type: "start" },
      _meta: { [HGW_META_KEY]: { agentId: AGENT } },
    })

    // The stored turn replays as its messages, each from empty content, and no
    // state it passed; the end of the replay, then the Session's own state,
    // close it.
    expect(updates(test.recorder).slice(0, 5)).toMatchObject([
      {
        sessionId: SESSION,
        update: {
          sessionUpdate: "user_message",
          messageId: "message-user",
          content: [{ type: "text", text: "Summarize the notes" }],
        },
      },
      {
        sessionId: SESSION,
        update: {
          sessionUpdate: "agent_message",
          messageId: "message-agent",
          content: [],
        },
      },
      {
        sessionId: SESSION,
        update: {
          sessionUpdate: "agent_message_chunk",
          messageId: "message-agent",
          content: { type: "text", text: "Here they are" },
        },
      },
      { sessionId: SESSION, update: { sessionUpdate: "replay_complete" } },
      {
        sessionId: SESSION,
        update: { sessionUpdate: "state_update", state: "idle" },
      },
    ])
    expect(JSON.stringify(updates(test.recorder))).not.toContain(
      '"state":"running"'
    )
    test.close()
  })

  it("announces a persisted correction once on a from-start resume", async () => {
    const test = await harness({
      history: correctedHistory("Use the tables"),
      translation: { steerAck: "in-history" },
    })
    const source = await steeredRun(test, ["Use the tables"])

    await test.agent.request(methods.agent.session.resume, {
      sessionId: SESSION,
      cwd: "/",
      replayFrom: { type: "start" },
      _meta: { [HGW_META_KEY]: { agentId: AGENT } },
    })
    await drainedReplay(test, source)

    expect(
      turnUpdates(test.recorder).filter((update) =>
        JSON.stringify(update).includes("Use the tables")
      )
    ).toMatchObject([
      {
        sessionId: SESSION,
        update: {
          sessionUpdate: "user_message",
          messageId: "message-correction",
          content: [{ type: "text", text: "Use the tables" }],
        },
      },
    ])
    expect(steerAccepted(test.recorder)).toEqual([])
    test.close()
  })

  it("announces the correction history could not carry yet", async () => {
    const test = await harness({
      history: correctedHistory("Use the tables"),
      translation: { steerAck: "in-history" },
    })
    const source = await steeredRun(test, ["Use the tables", "And the totals"])

    await test.agent.request(methods.agent.session.resume, {
      sessionId: SESSION,
      cwd: "/",
      replayFrom: { type: "start" },
      _meta: { [HGW_META_KEY]: { agentId: AGENT } },
    })
    await drainedReplay(test, source)

    expect(steerAccepted(test.recorder)).toMatchObject([
      {
        sessionId: SESSION,
        turnId: "run-live",
        requestId: "steer-2",
        text: "And the totals",
        delivery: "steered",
      },
    ])
    test.close()
  })

  it("announces a steer sent beside a page that ends in an earlier turn's correction", async () => {
    // A turn Hermes started on its own leaves no prompt in the page.
    const test = await harness({
      history: correctedHistory("Use the tables"),
      translation: { steerAck: "in-history" },
    })
    const source = await steeredRun(test, [])

    await test.agent.request(methods.agent.session.resume, {
      sessionId: SESSION,
      cwd: "/",
      replayFrom: { type: "start" },
      _meta: { [HGW_META_KEY]: { agentId: AGENT } },
    })
    await test.coordinator.steer(SCOPE, {
      requestId: "steer-live",
      expectedTurnId: "run-live",
      text: "And the totals",
    })
    await drainedReplay(test, source)

    expect(steerAccepted(test.recorder)).toMatchObject([
      { requestId: "steer-live", text: "And the totals" },
    ])
    test.close()
  })

  it("forwards every acknowledgement to a cursor resume, which replays no history", async () => {
    const test = await harness({ history: correctedHistory("Use the tables") })
    const source = await steeredRun(test, ["Use the tables", "And the totals"])

    await test.agent.request(methods.agent.session.resume, {
      sessionId: SESSION,
      cwd: "/",
      replayFrom: { type: HGW_REPLAY_POSITION, turnId: "run-live", from: 1 },
      _meta: { [HGW_META_KEY]: { agentId: AGENT } },
    })
    await drainedReplay(test, source)

    expect(steerAccepted(test.recorder).map((params) => params)).toMatchObject([
      { requestId: "steer-1", text: "Use the tables" },
      { requestId: "steer-2", text: "And the totals" },
    ])
    test.close()
  })
})
