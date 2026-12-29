import { describe, expect, it } from "vitest"

import { defaultClock } from "../../../lifecycle"
import { TurnEventKind, type TurnEvent } from "../../core/events"
import { ADAPTER_CALL_MS } from "../../core/limits"
import { MAX_SCHEDULES } from "./adapter"
import { READ_KEPT_MS } from "./agent-connection"
import type {
  AgentDirectory,
  AgentEntry,
  AgentFiles,
  AgentMaker,
  AgentSchedules,
  NewAgent,
  Schedule,
  HomeFile,
  SessionMarks,
} from "./agents"
import { MARKS_DELAY_MS } from "./marks"
import type { SessionOpening } from "./schedules"
import { SESSION_IDLE_MS } from "./turns"
import {
  FAKE_AGENT_ID,
  fakeAgent,
  runtimeOn,
  scopeOf,
} from "./test-utils/fake-agent"

/**
 * A runtime whose gateway tools act in memory: each Agent the create-Agent
 * tool makes is listed at once and turns ready a moment later, beside a
 * creator Agent; schedules are listed on their Agent; and each Session the
 * open-Session tool opens is recorded.
 */
function creatingRuntime(agent: ReturnType<typeof fakeAgent>) {
  const listed: AgentEntry[] = [
    { agentId: "creator", name: "Creator", revision: "1", creator: true },
  ]
  const listeners = new Set<() => void>()
  const made: NewAgent[] = []
  const written: { host: string; files: readonly HomeFile[] }[] = []
  const stored = new Map<string, readonly Schedule[]>()
  const opened: { agentId: string; opening: SessionOpening }[] = []
  const directory: AgentDirectory = {
    list: async () =>
      [...(await agent.directory.list()), ...listed].map((entry) => {
        const schedules = stored.get(entry.agentId) ?? []
        return schedules.length > 0 ? { ...entry, schedules } : entry
      }),
    watch(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    close() {},
  }
  const maker: AgentMaker = {
    async create(request) {
      made.push(request)
      const agentId = `made-${made.length}`
      const entry = { agentId, name: request.name, revision: "1" }
      listed.push({ ...entry, creatorSessionId: request.creatorSessionId })
      setTimeout(() => {
        const at = listed.findIndex((listed) => listed.agentId === agentId)
        listed[at] = { ...listed[at]!, host: "10.0.0.9", revision: "2" }
        for (const listener of listeners) listener()
      }, 0)
      return agentId
    },
  }
  const files: AgentFiles = {
    async write(host, files) {
      written.push({ host, files })
    },
  }
  const schedules: AgentSchedules = {
    async update(agentId, change) {
      const next = change(stored.get(agentId) ?? [])
      stored.set(agentId, next)
      return next
    },
  }
  const runtime = runtimeOn(agent, {
    directory,
    files,
    creation: { maker },
    schedules,
    open: async (agentId, opening) => {
      opened.push({ agentId, opening })
      return `opened-${opened.length}`
    },
  })
  return { runtime, made, written, stored, opened }
}

/** The first question or approval the turn asks from now on. */
async function asked(events: AsyncIterable<TurnEvent>) {
  for await (const event of events)
    if (event.kind === TurnEventKind.TurnRequiresAction)
      return event.requests[0]!
  throw new Error("The turn ended without asking")
}

/** The text of a tool call's answer, and whether it is an error. */
function answerOf(outcome: unknown) {
  const { result } = outcome as {
    result?: { isError?: boolean; content?: { text?: string }[] }
  }
  return {
    error: result?.isError === true,
    text: result?.content?.[0]?.text ?? "",
  }
}

const NIGHTLY = {
  cron: "0 23 * * *",
  timezone: "Asia/Jerusalem",
  title: "Nightly steward",
  prompt: "Run the nightly steward.",
}

const HELPER = {
  name: "Helper",
  description: "Answers questions.",
  files: [{ path: "CLAUDE.md", content: "Answer briefly." }],
}

describe("ACP runtime", () => {
  it("offers every other config option the agent sends as a setting, and writes it", async () => {
    const agent = fakeAgent()
    const sessionId = agent.session()
    const runtime = runtimeOn(agent)
    try {
      const { settings } = await runtime.models(FAKE_AGENT_ID, sessionId)
      expect(settings).toEqual([
        expect.objectContaining({ configId: "mode", currentValue: "default" }),
        expect.objectContaining({
          configId: "ultracode",
          type: "boolean",
          currentValue: false,
        }),
        expect.objectContaining({ configId: "agent", currentValue: "default" }),
      ])

      await runtime.updateModel(FAKE_AGENT_ID, sessionId, {
        setting: { configId: "mode", value: "plan" },
      })
      const written = await runtime.updateModel(FAKE_AGENT_ID, sessionId, {
        setting: { configId: "ultracode", value: true },
      })
      expect(written.settings).toEqual([
        expect.objectContaining({ configId: "mode", currentValue: "plan" }),
        expect.objectContaining({ configId: "ultracode", currentValue: true }),
        expect.objectContaining({ configId: "agent", currentValue: "default" }),
      ])
      await expect(
        runtime.updateModel(FAKE_AGENT_ID, sessionId, {
          setting: { configId: "mode", value: "unknown" },
        })
      ).rejects.toMatchObject({ kind: "invalid_request" })
    } finally {
      await runtime.close()
    }
  })

  it("re-reads the settings when the agent changes one itself during a turn", async () => {
    const agent = fakeAgent()
    const sessionId = agent.session()
    const runtime = runtimeOn(agent)
    try {
      const handle = await runtime.turns.start(scopeOf(sessionId), {
        turnId: "turn-1",
        messageId: "user-1",
        prompt: "Plan it.",
      })
      await agent.changeMode("plan")
      const kinds: string[] = []
      for await (const event of handle.events) {
        kinds.push(event.kind)
        if (event.kind === TurnEventKind.ModelChanged) break
      }
      expect(kinds).toContain(TurnEventKind.ModelChanged)
      const { settings } = await runtime.models(FAKE_AGENT_ID, sessionId)
      expect(settings?.[0]).toMatchObject({
        configId: "mode",
        currentValue: "plan",
      })
      await agent.finish()
    } finally {
      await runtime.close()
    }
  })

  it("streams a turn the agent began by itself, with its approval, to whoever watches", async () => {
    const agent = fakeAgent()
    const runtime = runtimeOn(agent)
    try {
      const { session } = await runtime.createSession(FAKE_AGENT_ID)
      const scope = scopeOf(session.id)
      let heard = 0
      const watch = () =>
        runtime.turns.subscribeTurns(scope, {
          onTurn: () => (heard += 1),
          onError: () => {},
        })
      watch()
      expect(await runtime.turns.discover(scope, "none")).toBeUndefined()

      await agent.startTurn(session.id)
      await agent.progress("Tick.")
      const answer = agent.ask("session/request_permission", {
        title: "Write a file",
        options: [
          { optionId: "yes", kind: "allow_once", name: "Yes" },
          { optionId: "no", kind: "reject_once", name: "No" },
        ],
      })
      await expect.poll(() => heard).toBe(1)
      // One who comes later hears of the turn still running.
      watch()
      await expect.poll(() => heard).toBe(2)

      const found = await runtime.turns.discover(scope, "adopted-1")
      expect(found).toMatchObject({ state: "running", fromStart: true })
      const kinds: string[] = []
      for await (const event of found!.handle.events) {
        kinds.push(event.kind)
        if (event.kind !== TurnEventKind.TurnRequiresAction) continue
        await runtime.turns.start(scope, {
          turnId: "adopted-1",
          replies: [
            {
              requestId: event.requests[0]!.requestId,
              status: "resolved",
              payload: "yes",
            },
          ],
        })
        expect(await answer).toEqual({
          outcome: { outcome: "selected", optionId: "yes" },
        })
        await agent.finish()
      }
      expect(kinds[0]).toBe(TurnEventKind.TurnStarted)
      expect(kinds).toContain(TurnEventKind.MessageChunk)
      expect(kinds.at(-1)).toBe(TurnEventKind.TurnEnded)
      expect(await runtime.turns.discover(scope, "none")).toBeUndefined()
      expect(runtime.turns.size).toBe(0)

      // The turn of a prompt is the gateway's own, never discovered.
      await runtime.turns.start(scope, {
        turnId: "turn-1",
        messageId: "user-1",
        prompt: "Hello.",
      })
      expect(await runtime.turns.discover(scope, "none")).toBeUndefined()
      expect(heard).toBe(2)
      await agent.finish()
    } finally {
      await runtime.close()
    }
  })

  it("steers the running turn with a prompt, queued however long a tool call holds it up", async () => {
    const agent = fakeAgent()
    const deadlines: (() => void)[] = []
    const runtime = runtimeOn(agent, {
      clock: {
        ...defaultClock,
        setTimeout: (callback, ms) =>
          ms === ADAPTER_CALL_MS
            ? deadlines.push(callback)
            : defaultClock.setTimeout(callback, ms),
      },
    })
    try {
      const { session } = await runtime.createSession(FAKE_AGENT_ID)
      const scope = scopeOf(session.id)
      const { steer } = await runtime.turns.start(scope, {
        turnId: "turn-1",
        messageId: "user-1",
        prompt: "Hello.",
      })
      expect(await steer!({ requestId: "s1", text: "Shorter." })).toBe(
        "steered"
      )
      agent.busy()
      expect(await steer!({ requestId: "s2", text: "In French." })).toBe(
        "queued"
      )
      for (const pass of deadlines) pass()
      const prompts = async () =>
        (await runtime.history(scope.agentId, session.id, 50, 0)).messages
          .filter(({ role }) => role === "user")
          .map(({ content, ...message }) => [
            (content as { text: string }[])[0]!.text,
            "correction" in message,
          ])
      const steered = [
        ["Hello.", false],
        ["Shorter.", true],
      ]
      expect(await prompts()).toEqual(steered)
      agent.take()
      await expect.poll(prompts).toEqual([...steered, ["In French.", true]])
      await agent.finish()
    } finally {
      await runtime.close()
    }
  })

  it("closes an idle Session, but not one a timer set inside may still wake", async () => {
    const agent = fakeAgent()
    const idle: (() => void)[] = []
    const runtime = runtimeOn(agent, {
      clock: {
        ...defaultClock,
        setTimeout: (callback, ms) =>
          ms === SESSION_IDLE_MS
            ? idle.push(callback)
            : defaultClock.setTimeout(callback, ms),
      },
    })
    const run = async (sessionId: string, tool: string) => {
      const handle = await runtime.turns.start(scopeOf(sessionId), {
        turnId: "turn-1",
        messageId: "user-1",
        prompt: "Go.",
      })
      await agent.update({
        sessionUpdate: "tool_call_update",
        toolCallId: `${sessionId}-call`,
        name: tool,
        title: tool,
        status: "completed",
      })
      await agent.finish()
      await handle.settled
      for (const close of idle.splice(0)) close()
    }
    try {
      await run(agent.session(), "CronCreate")
      expect(idle).toHaveLength(1)
      await run(agent.session(), "Read")
      await expect.poll(() => agent.closes()).toBe(1)
    } finally {
      await runtime.close()
    }
  })

  it("keeps an archived Session archived through a prompt, until it is unarchived", async () => {
    const agent = fakeAgent()
    const idle: (() => void)[] = []
    const runtime = runtimeOn(agent, {
      clock: {
        ...defaultClock,
        setTimeout: (callback, ms) =>
          ms === SESSION_IDLE_MS
            ? idle.push(callback)
            : defaultClock.setTimeout(callback, ms),
      },
    })
    const sessionId = agent.session()
    const listed = async () =>
      (await runtime.getSession(FAKE_AGENT_ID, sessionId)).archived
    const run = async () => {
      const handle = await runtime.turns.start(scopeOf(sessionId), {
        turnId: "turn-1",
        messageId: "user-1",
        prompt: "Go.",
      })
      await agent.finish()
      await handle.settled
    }
    try {
      await run()
      await runtime.updateSession(FAKE_AGENT_ID, sessionId, { archived: true })
      expect(agent.archived(sessionId)).toBe(true)

      // The agent unarchives it at the prompt, and its close archives it again.
      await run()
      expect(agent.archived(sessionId)).toBe(false)
      expect(await listed()).toBe(true)
      for (const close of idle.splice(0)) close()
      await expect.poll(() => agent.archived(sessionId)).toBe(true)

      await runtime.updateSession(FAKE_AGENT_ID, sessionId, { archived: false })
      expect(await listed()).toBe(false)
    } finally {
      await runtime.close()
    }
  })

  it("keeps pins and read state on the Agent, across a gateway restart", async () => {
    const agent = fakeAgent()
    const sessionId = agent.session()
    const writes: SessionMarks[] = []
    const later: (() => void)[] = []
    let failing = false
    const open = () =>
      runtimeOn(agent, {
        directory: {
          ...agent.directory,
          list: async () =>
            (await agent.directory.list()).map((entry) => ({
              ...entry,
              marks: writes.at(-1),
            })),
        },
        marks: {
          async write(_, marks) {
            if (failing) throw new Error("down")
            writes.push(marks)
          },
        },
        clock: {
          ...defaultClock,
          setTimeout: (callback, ms) =>
            ms === MARKS_DELAY_MS
              ? later.push(callback)
              : defaultClock.setTimeout(callback, ms),
        },
      })
    const patch = (patch: { pinned: boolean } | { unread: boolean }) =>
      runtime.updateSession(FAKE_AGENT_ID, sessionId, patch)
    const listed = async () =>
      (await runtime.listSessions(FAKE_AGENT_ID, 10, 0)).sessions[0]
    const turn = async () => {
      const handle = await runtime.turns.start(scopeOf(sessionId), {
        turnId: "turn-1",
        messageId: "user-1",
        prompt: "Go.",
      })
      await agent.finish()
      await handle.settled
    }
    let runtime = open()
    try {
      expect(await listed()).toMatchObject({ pinned: false, unread: false })

      // A turn that is read before the delay passes writes nothing.
      await turn()
      expect(await listed()).toMatchObject({ unread: true })
      await patch({ unread: false })
      for (const save of later.splice(0)) save()
      expect(await listed()).toMatchObject({ unread: false })
      expect(writes).toEqual([])

      failing = true
      await expect(patch({ pinned: true })).rejects.toThrow("unavailable")
      expect(await listed()).toMatchObject({ pinned: false })
      failing = false
      await patch({ pinned: true })
      expect(writes).toEqual([{ pinned: [sessionId], unread: [] }])

      // Closing stores what still waits.
      await turn()
      await runtime.close()
      runtime = open()
      expect(await listed()).toMatchObject({ pinned: true, unread: true })

      await runtime.deleteSession(FAKE_AGENT_ID, sessionId)
      await runtime.close()
      expect(writes.at(-1)).toEqual({ pinned: [], unread: [] })
    } finally {
      await runtime.close()
    }
  })

  it("makes an invited Session under its title once, with the invitation's instruction", async () => {
    const agent = fakeAgent()
    const runtime = runtimeOn(agent)
    try {
      await expect(
        runtime.resolveInvitedSession(FAKE_AGENT_ID, "guest-1")
      ).resolves.toBeUndefined()
      const create = { firstTurnInstruction: "Greet the guest." }
      const made = await runtime.resolveInvitedSession(
        FAKE_AGENT_ID,
        "guest-1",
        create
      )
      expect(made).toMatchObject({ created: true })
      expect(agent.stored(made!.providerSessionId)).toEqual({
        title: "aos-invite:guest-1",
        systemPrompt: {
          mode: "append",
          content: [{ type: "text", text: "Greet the guest." }],
        },
      })
      await expect(
        runtime.resolveInvitedSession(FAKE_AGENT_ID, "guest-1", create)
      ).resolves.toEqual({
        providerSessionId: made!.providerSessionId,
        created: false,
      })
    } finally {
      await runtime.close()
    }
  })

  it("reports work that outlived its turn under that turn, stops it, and ends it with the connection", async () => {
    const agent = fakeAgent()
    const sessionId = agent.session()
    const runtime = runtimeOn(agent)
    const scope = scopeOf(sessionId)
    const heard: [string, TurnEvent][] = []
    const watch = () =>
      runtime.turns.subscribeTurns(scope, {
        onTurn() {},
        onError() {},
        onChild: (turnId, event) => heard.push([turnId, event]),
        onTerminal: (turnId, event) => heard.push([turnId, event]),
      })
    const until = (part: object) =>
      expect
        .poll(() => heard)
        .toContainEqual(["t1", expect.objectContaining(part)])
    const child = { childSessionId: "child-1" }
    const terminal = { terminalId: "bash-1" }
    try {
      const unwatch = watch()
      await runtime.turns.start(scope, {
        turnId: "t1",
        messageId: "m1",
        prompt: "Start the server and delegate",
      })
      await agent.spawnChild("child-1")
      await agent.update({
        sessionUpdate: "tool_call_update",
        toolCallId: "bash-1",
        name: "Bash",
        status: "completed",
      })
      await agent.update({
        sessionUpdate: "terminal_update",
        terminalId: "bash-1",
        command: "npm run dev",
      })
      await agent.list(sessionId, [
        { type: "subagent", sessionId: "child-1" },
        { type: "terminal", terminalId: "bash-1" },
      ])
      await agent.finish()
      await until({ ...child, status: "running", cancellable: true })
      await until({ ...terminal, command: "npm run dev" })

      // A later turn runs, and the work still reports under its own.
      await runtime.turns.start(scope, {
        turnId: "t2",
        messageId: "m2",
        prompt: "Something else",
      })
      await agent.late(sessionId, {
        sessionUpdate: "terminal_output_chunk",
        terminalId: "bash-1",
        data: Buffer.from("ready\n").toString("base64"),
      })
      await until({ ...terminal, data: "ready\n" })
      await agent.finish()

      unwatch()
      heard.length = 0
      watch()
      await runtime.turns.readTerminals(scope)
      await until({ ...child, title: "Child" })
      await until({ ...terminal, output: "ready\n" })

      await runtime.turns.stopChild(scope, "child-1")
      await runtime.turns.stopTerminal(scope, "bash-1")
      await expect.poll(() => agent.stops()).toEqual(["child-1", "bash-1"])

      agent.dropLink()
      await until({ ...child, status: "failed" })
      await until({ ...terminal, exit: {} })
    } finally {
      await runtime.close()
    }
  })

  it("answers a child's conversation from storage after its Session closed", async () => {
    const agent = fakeAgent()
    const sessionId = agent.session()
    const live = runtimeOn(agent)
    const scope = scopeOf(sessionId)
    await live.turns.start(scope, {
      turnId: "t1",
      messageId: "m1",
      prompt: "Delegate it",
    })
    await agent.spawnChild("child-1")
    await agent.finish()
    await live.close()

    // Another gateway, which never held the Session open.
    const runtime = runtimeOn(agent)
    try {
      const page = await runtime.childHistory(
        FAKE_AGENT_ID,
        sessionId,
        "child-1"
      )
      expect(page.messages).toMatchObject([
        { content: [{ type: "text", text: "Child at work." }] },
      ])
      expect(agent.reads()).toBe(1)
    } finally {
      await runtime.close()
    }
  })

  it("answers a closed Session's later history pages from its last read until it expires", async () => {
    const agent = fakeAgent()
    const sessionId = agent.session()
    const expiries: (() => void)[] = []
    const runtime = runtimeOn(agent, {
      clock: {
        ...defaultClock,
        setTimeout: (callback, ms) =>
          ms === READ_KEPT_MS
            ? expiries.push(callback)
            : defaultClock.setTimeout(callback, ms),
      },
    })
    try {
      const first = await runtime.history(FAKE_AGENT_ID, sessionId, 1, 0)
      const second = await runtime.history(FAKE_AGENT_ID, sessionId, 1, 1)
      expect(second.messages).not.toEqual(first.messages)
      expect(agent.reads()).toBe(1)
      for (const expire of expiries.splice(0)) expire()
      await runtime.history(FAKE_AGENT_ID, sessionId, 1, 0)
      expect(agent.reads()).toBe(2)
    } finally {
      await runtime.close()
    }
  })

  it("creates an Agent only once the Session's operator approves it in the running turn", async () => {
    const agent = fakeAgent()
    const sessionId = agent.session()
    const { runtime, made, written } = creatingRuntime(agent)
    const scope = scopeOf(sessionId)
    try {
      const turn = await runtime.turns.start(scope, {
        turnId: "turn-1",
        messageId: "user-1",
        prompt: "Make a helper.",
      })
      const denied = agent.callTool(sessionId, "create_agent", HELPER)
      const first = await asked(turn.events)
      expect(first).toMatchObject({
        kind: "permission",
        message: "Answers questions.\nStarting files: CLAUDE.md",
      })
      await runtime.turns.start(scope, {
        turnId: "turn-1",
        replies: [
          { requestId: first.requestId, status: "resolved", payload: "deny" },
        ],
      })
      expect(answerOf(await denied).error).toBe(true)
      expect(made).toEqual([])

      const approved = agent.callTool(sessionId, "create_agent", HELPER)
      const second = await asked(turn.events)
      await runtime.turns.start(scope, {
        turnId: "turn-1",
        replies: [
          {
            requestId: second.requestId,
            status: "resolved",
            payload: "approve",
          },
        ],
      })
      expect(answerOf(await approved)).toEqual({
        error: false,
        text: 'Created the Agent "Helper" as made-1. It is ready, with 1 starting files.',
      })
      expect(made).toEqual([
        {
          name: "Helper",
          description: "Answers questions.",
          creatorSessionId: sessionId,
        },
      ])
      expect(written).toEqual([{ host: "10.0.0.9", files: HELPER.files }])
      const { agents } = await runtime.listAgents()
      expect(agents.map(({ summary }) => summary._meta)).toEqual([
        undefined,
        { aos: { role: "creator" } },
        { aos: { creatorSessionId: sessionId } },
      ])

      const unanswered = agent.callTool(sessionId, "create_agent", HELPER)
      await asked(turn.events)
      await turn.stop()
      expect(answerOf(await unanswered).error).toBe(true)
      expect(made).toHaveLength(1)

      await agent.finish("cancelled")
      const late = answerOf(
        await agent.callTool(sessionId, "create_agent", HELPER)
      )
      expect(late.error).toBe(true)
      expect(late.text).toContain("no turn of theirs runs now")
      expect(made).toHaveLength(1)
    } finally {
      await runtime.close()
    }
  })

  it("refuses an Agent with fields or paths outside its home before anyone is asked", async () => {
    const agent = fakeAgent()
    const sessionId = agent.session()
    const { runtime, made } = creatingRuntime(agent)
    try {
      await runtime.turns.start(scopeOf(sessionId), {
        turnId: "turn-1",
        messageId: "user-1",
        prompt: "Make one.",
      })
      for (const input of [
        { name: "Helper", image: "registry.example/agent:1" },
        { name: "Helper", files: [{ path: "../x", content: "" }] },
        { name: "Helper", files: [{ path: "/etc/x", content: "" }] },
      ]) {
        const outcome = (await agent.callTool(
          sessionId,
          "create_agent",
          input
        )) as { error?: unknown; result?: { isError?: boolean } }
        expect(outcome.error ?? outcome.result?.isError).toBeTruthy()
      }
      expect(made).toEqual([])
      await agent.finish()
    } finally {
      await runtime.close()
    }
  })

  it("lets a Session a guest was invited to only open a Session", async () => {
    const agent = fakeAgent()
    const { runtime, made, stored, opened } = creatingRuntime(agent)
    try {
      const invited = await runtime.resolveInvitedSession(
        FAKE_AGENT_ID,
        "guest-1",
        {}
      )
      const sessionId = invited!.providerSessionId
      await runtime.turns.start(scopeOf(sessionId), {
        turnId: "turn-1",
        messageId: "user-1",
        prompt: "Make one.",
      })
      const outcome = answerOf(
        await agent.callTool(sessionId, "create_agent", HELPER)
      )
      expect(outcome.error).toBe(true)
      expect(outcome.text).toContain("a guest was invited to")
      expect(made).toEqual([])
      expect(
        answerOf(await agent.callTool(sessionId, "create_schedule", NIGHTLY))
          .text
      ).toContain("a guest was invited to")
      expect(stored.size).toBe(0)
      const opening = { title: "Interview done", prompt: "Dana answered." }
      expect(
        answerOf(await agent.callTool(sessionId, "open_session", opening)).error
      ).toBe(false)
      expect(opened).toEqual([{ agentId: FAKE_AGENT_ID, opening }])
      await agent.finish()

      // After a restart, the Session's title still says a guest was invited.
      const restarted = creatingRuntime(agent)
      try {
        await restarted.runtime.turns.start(scopeOf(sessionId), {
          turnId: "turn-2",
          messageId: "user-2",
          prompt: "Make one.",
        })
        const again = answerOf(
          await agent.callTool(sessionId, "create_agent", HELPER)
        )
        expect(again.text).toContain("a guest was invited to")
        expect(restarted.made).toEqual([])
        await agent.finish()
      } finally {
        await restarted.runtime.close()
      }
    } finally {
      await runtime.close()
    }
  })

  it("keeps a Session's schedules on its own Agent, and refuses one it cannot run", async () => {
    const agent = fakeAgent()
    const { runtime, stored } = creatingRuntime(agent)
    try {
      const { session } = await runtime.createSession(FAKE_AGENT_ID)
      const call = async (name: string, args: unknown) =>
        answerOf(await agent.callTool(session.id, name, args))

      const created = await call("create_schedule", NIGHTLY)
      expect(created.error).toBe(false)
      const [schedule] = stored.get(FAKE_AGENT_ID)!
      expect(schedule).toEqual({ id: expect.any(String), ...NIGHTLY })
      // 23:00 in Jerusalem is 20:00 or 21:00 UTC.
      expect(created.text).toMatch(
        new RegExp(
          `^Created the schedule ${schedule!.id}\\. Its next run is \\d{4}-\\d{2}-\\d{2}T2[01]:00:00\\.000Z\\.$`
        )
      )
      for (const refused of [
        { ...NIGHTLY, cron: "0 0 23 * * *" },
        { ...NIGHTLY, cron: "0 25 * * *" },
        { ...NIGHTLY, timezone: "Mars/Olympus" },
        { ...NIGHTLY, agentId: "another-agent" },
      ])
        expect(await call("create_schedule", refused)).toMatchObject({
          error: true,
        })
      expect(stored.get(FAKE_AGENT_ID)).toHaveLength(1)

      const listed = await call("list_schedules", {})
      expect(JSON.parse(listed.text)).toEqual([
        { ...schedule, nextRun: expect.stringMatching(/T2[01]:00:00\.000Z$/) },
      ])
      expect(await call("delete_schedule", { id: "unknown" })).toEqual({
        error: true,
        text: "This Agent has no schedule unknown.",
      })
      await call("delete_schedule", { id: schedule!.id })
      expect(await call("list_schedules", {})).toEqual({
        error: false,
        text: "This Agent has no schedules.",
      })

      stored.set(
        FAKE_AGENT_ID,
        Array.from({ length: MAX_SCHEDULES }, (_, at) => ({
          id: `s-${at}`,
          ...NIGHTLY,
        }))
      )
      expect((await call("create_schedule", NIGHTLY)).text).toContain(
        "Delete one first"
      )
      expect(stored.get(FAKE_AGENT_ID)).toHaveLength(MAX_SCHEDULES)
    } finally {
      await runtime.close()
    }
  })

  it("opens a Session on the caller's own Agent through the open-Session tool", async () => {
    const agent = fakeAgent()
    const { runtime, opened } = creatingRuntime(agent)
    try {
      const { session } = await runtime.createSession(FAKE_AGENT_ID)
      const opening = {
        title: "Weekly review",
        prompt: "Review the week.",
        agent: "reviewer",
      }
      expect(
        answerOf(await agent.callTool(session.id, "open_session", opening))
      ).toEqual({
        error: false,
        text: 'Opened the Session "Weekly review" as opened-1. Its first turn runs now.',
      })
      expect(opened).toEqual([{ agentId: FAKE_AGENT_ID, opening }])
      const elsewhere = answerOf(
        await agent.callTool(session.id, "open_session", {
          ...opening,
          agentId: "another-agent",
        })
      )
      expect(elsewhere.error).toBe(true)
      expect(opened).toHaveLength(1)
    } finally {
      await runtime.close()
    }
  })

  it("refuses a call the agent makes before the gateway knows its Session", async () => {
    for (const [name, args] of [
      ["create_agent", HELPER],
      ["open_session", { title: "Early", prompt: "Hello." }],
    ] as const) {
      const agent = fakeAgent({ callOnNew: { name, args } })
      const { runtime, made, opened } = creatingRuntime(agent)
      try {
        await runtime.createSession(FAKE_AGENT_ID)
        const [outcome] = agent.earlyCalls()
        expect(answerOf(outcome)).toEqual({
          error: true,
          text: "The Session is not open yet.",
        })
        expect(made.length + opened.length).toBe(0)
      } finally {
        await runtime.close()
      }
    }
  })

  it("refuses a closed Session's history when the agent reads no stored Session", async () => {
    const agent = fakeAgent({ sessionRead: false })
    const sessionId = agent.session()
    const runtime = runtimeOn(agent)
    try {
      await expect(
        runtime.history(FAKE_AGENT_ID, sessionId, 10, 0)
      ).rejects.toMatchObject({ kind: "unsupported" })
    } finally {
      await runtime.close()
    }
  })
})
