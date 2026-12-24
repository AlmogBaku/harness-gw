import { describe, expect, it } from "vitest"

import { TurnEventKind } from "../../core/events"
import { withMcpApps } from "../../mcp-apps/annotate"
import { McpAppNotFoundError } from "../../mcp-apps/fallback"
import {
  FAKE_AGENT_ID,
  fakeAgent,
  runtimeOn,
  scopeOf,
} from "./test-utils/fake-agent"

const SERVERS = [
  {
    name: "my__charts",
    tools: [
      { name: "draw", ui: { resourceUri: "ui://charts/page.html" } },
      { name: "points" },
    ],
  },
]

/** The agent's own report of a call's result, which its history leaves out. */
const RESULT = {
  content: [{ type: "text", text: "Three points" }],
  structuredContent: { points: [1, 2, 3] },
  _meta: { unit: "mm" },
}

function start(agent: ReturnType<typeof fakeAgent>) {
  const runtime = runtimeOn(agent)
  return { runtime, shown: withMcpApps(runtime) }
}

/** Runs one turn that calls `tool`, and answers which calls opened a view. */
async function callIn(
  { shown }: ReturnType<typeof start>,
  agent: ReturnType<typeof fakeAgent>,
  sessionId: string,
  tool: string
) {
  const handle = await shown.turns.start(scopeOf(sessionId), {
    turnId: "turn-1",
    messageId: "user-1",
    prompt: "Draw it.",
  })
  const call = {
    sessionUpdate: "tool_call_update",
    toolCallId: "call-1",
    name: tool,
    title: tool,
  }
  await agent.update({
    ...call,
    status: "in_progress",
    rawInput: { title: "Rain" },
  })
  await agent.update({
    ...call,
    status: "completed",
    rawOutput: '{"points":[1,2,3]}',
  })
  await agent.update({ ...call, _meta: { mcpApp: { toolResult: RESULT } } })
  await agent.finish()
  const flagged: unknown[] = []
  for await (const event of handle.events)
    if (event.kind === TurnEventKind.ToolCallStarted) flagged.push(event.app)
  return flagged
}

/** The `app` flag of the Session's stored calls. */
async function storedFlags(
  { shown }: ReturnType<typeof start>,
  sessionId: string
) {
  const { messages } = await shown.history(FAKE_AGENT_ID, sessionId, 50, 0)
  return messages.flatMap((message) =>
    message.role === "activity"
      ? []
      : message.content.flatMap((part) =>
          part.type === "tool-call" ? [part.app] : []
        )
  )
}

describe("MCP Apps of an ACP Agent", () => {
  it("opens a call's page through the agent, live and after a gateway restart", async () => {
    const agent = fakeAgent({ mcpServers: SERVERS })
    const sessionId = agent.session()
    const first = start(agent)
    expect(
      await callIn(first, agent, sessionId, "mcp__my__charts__draw")
    ).toEqual([true])
    expect(
      await first.runtime.mcpApps.open(scopeOf(sessionId), "call-1")
    ).toMatchObject({ toolResult: RESULT })
    await first.runtime.close()

    const later = start(agent)
    try {
      expect(await storedFlags(later, sessionId)).toEqual([true])
      const { mcpApps } = later.runtime
      const scope = scopeOf(sessionId)
      // The agent vouches for no domain, so the one its page declares is gone.
      expect(await mcpApps.open(scope, "call-1")).toEqual({
        html: "<p>my__charts</p>",
        prefersBorder: true,
        toolInput: { title: "Rain" },
        toolResult: {
          content: [{ type: "text", text: '{"points":[1,2,3]}' }],
          structuredContent: { points: [1, 2, 3] },
        },
      })
      await expect(
        mcpApps.open(scopeOf(agent.session()), "call-1")
      ).rejects.toBeInstanceOf(McpAppNotFoundError)
    } finally {
      await later.runtime.close()
    }
  })

  it("asks the operator before a page's call runs, past the end of Claude's turn", async () => {
    const agent = fakeAgent({ mcpServers: SERVERS })
    const sessionId = agent.session()
    const started = start(agent)
    const { mcpApps, turns } = started.runtime
    const scope = scopeOf(sessionId)
    try {
      await callIn(started, agent, sessionId, "mcp__my__charts__draw")
      for (const [payload, answer] of [
        [
          "once",
          { structuredContent: { server: "my__charts", tool: "points" } },
        ],
        ["deny", { isError: true }],
      ] as const) {
        // The call comes while Claude still answers, whose turn ends first.
        const answering = await turns.start(scope, {
          turnId: "turn-2",
          messageId: `user-${payload}`,
          prompt: "Go on.",
        })
        const called = mcpApps.callTool(scope, "call-1", "points", {})
        for await (const event of answering.events)
          if (event.kind === TurnEventKind.TurnRequiresAction)
            await agent.finish()
        await expect.poll(() => turns.size).toBe(1)
        const { handle } = (await turns.discover(scope, "asked"))!
        const kinds: string[] = []
        for await (const event of handle.events) {
          kinds.push(event.kind)
          if (event.kind !== TurnEventKind.TurnRequiresAction) continue
          const { requestId } = event.requests[0]!
          await turns.start(scope, {
            turnId: "asked",
            replies: [{ requestId, status: "resolved", payload }],
          })
        }
        expect(kinds.at(-1)).toBe(TurnEventKind.TurnEnded)
        expect(await called).toMatchObject(answer)
        expect(turns.size).toBe(0)
      }
    } finally {
      await started.runtime.close()
    }
  })

  it("shows no page for an agent that serves none", async () => {
    const agent = fakeAgent()
    const sessionId = agent.session()
    const started = start(agent)
    try {
      expect(
        await callIn(started, agent, sessionId, "mcp__my__charts__draw")
      ).toEqual([undefined])
      expect(await storedFlags(started, sessionId)).toEqual([undefined])
    } finally {
      await started.runtime.close()
    }
  })
})
