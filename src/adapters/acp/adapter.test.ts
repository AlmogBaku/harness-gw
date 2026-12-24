import { describe, expect, it } from "vitest"

import { captureLogs } from "../../../test/support/log-capture"
import { defaultClock } from "../../../lifecycle"
import { TurnEventKind, type TurnEvent } from "../../core/events"
import * as ids from "../../core/ids"
import { AcpRuntime } from "./adapter"
import { READ_KEPT_MS } from "./agent-connection"
import type {
  AgentDirectory,
  AgentEntry,
  AgentFiles,
  AgentMaker,
  NewAgent,
  StartingFile,
} from "./agents"
import { FAKE_AGENT_ID, FAKE_FOLDER, fakeAgent } from "./test-utils/fake-agent"

function runtimeOn(agent: ReturnType<typeof fakeAgent>, clock = defaultClock) {
  return new AcpRuntime({
    directory: agent.directory,
    dialer: agent.dialer,
    folder: FAKE_FOLDER,
    logger: captureLogs().logger,
    clock,
  })
}

/**
 * A runtime whose create-Agent tool makes Agents in memory: each made Agent
 * is listed at once and turns ready a moment later, beside a creator Agent.
 */
function creatingRuntime(agent: ReturnType<typeof fakeAgent>) {
  const listed: AgentEntry[] = [
    { agentId: "creator", name: "Creator", revision: "1", creator: true },
  ]
  const listeners = new Set<() => void>()
  const made: NewAgent[] = []
  const written: { host: string; files: readonly StartingFile[] }[] = []
  const directory: AgentDirectory = {
    list: async () => [...(await agent.directory.list()), ...listed],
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
  const runtime = new AcpRuntime({
    directory,
    dialer: agent.dialer,
    folder: FAKE_FOLDER,
    logger: captureLogs().logger,
    clock: defaultClock,
    creation: { maker, files },
  })
  return { runtime, made, written }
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
      const handle = await runtime.turns.start(
        {
          agentId: FAKE_AGENT_ID,
          providerSessionId: ids.providerSessionId(sessionId),
          sessionId: ids.sessionId(sessionId),
        },
        { turnId: "turn-1", messageId: "user-1", prompt: "Plan it." }
      )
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

  it("answers a closed Session's later history pages from its last read until it expires", async () => {
    const agent = fakeAgent()
    const sessionId = agent.session()
    const expiries: (() => void)[] = []
    const runtime = runtimeOn(agent, {
      ...defaultClock,
      setTimeout: (callback, ms) =>
        ms === READ_KEPT_MS
          ? expiries.push(callback)
          : defaultClock.setTimeout(callback, ms),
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
    const scope = {
      agentId: FAKE_AGENT_ID,
      providerSessionId: ids.providerSessionId(sessionId),
      sessionId: ids.sessionId(sessionId),
    }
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
          { requestId: second.requestId, status: "resolved", payload: "once" },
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
      await runtime.turns.start(
        {
          agentId: FAKE_AGENT_ID,
          providerSessionId: ids.providerSessionId(sessionId),
          sessionId: ids.sessionId(sessionId),
        },
        { turnId: "turn-1", messageId: "user-1", prompt: "Make one." }
      )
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

  it("refuses to create an Agent in a Session a guest was invited to", async () => {
    const agent = fakeAgent()
    const { runtime, made } = creatingRuntime(agent)
    try {
      const invited = await runtime.resolveInvitedSession(
        FAKE_AGENT_ID,
        "guest-1",
        {}
      )
      const sessionId = invited!.providerSessionId
      await runtime.turns.start(
        {
          agentId: FAKE_AGENT_ID,
          providerSessionId: sessionId,
          sessionId: ids.sessionId(sessionId),
        },
        { turnId: "turn-1", messageId: "user-1", prompt: "Make one." }
      )
      const outcome = answerOf(
        await agent.callTool(sessionId, "create_agent", HELPER)
      )
      expect(outcome.error).toBe(true)
      expect(outcome.text).toContain("a guest was invited to")
      expect(made).toEqual([])
      await agent.finish()

      // After a restart, the Session's title still says a guest was invited.
      const restarted = creatingRuntime(agent)
      try {
        await restarted.runtime.turns.start(
          {
            agentId: FAKE_AGENT_ID,
            providerSessionId: sessionId,
            sessionId: ids.sessionId(sessionId),
          },
          { turnId: "turn-2", messageId: "user-2", prompt: "Make one." }
        )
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

  it("refuses a call the agent makes before the gateway knows its Session", async () => {
    const agent = fakeAgent({
      callOnNew: { name: "create_agent", args: HELPER },
    })
    const { runtime, made } = creatingRuntime(agent)
    try {
      await runtime.createSession(FAKE_AGENT_ID)
      const [outcome] = agent.earlyCalls()
      expect(answerOf(outcome)).toEqual({
        error: true,
        text: "The Session is not open yet.",
      })
      expect(made).toEqual([])
    } finally {
      await runtime.close()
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
