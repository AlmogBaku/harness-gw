import { describe, expect, it } from "vitest"

import { captureLogs } from "../../../test/support/log-capture"
import { defaultClock } from "../../../lifecycle"
import { TurnEventKind } from "../../core/events"
import * as ids from "../../core/ids"
import { withMcpApps } from "../../mcp-apps/annotate"
import {
  McpAppNotFoundError,
  McpAppRefusedError,
} from "../../mcp-apps/fallback"
import { AcpRuntime } from "./adapter"
import { FAKE_AGENT_ID, FAKE_FOLDER, fakeAgent } from "./test-utils/fake-agent"

const SERVERS = [
  {
    name: "my charts",
    tools: [
      { name: "draw", _meta: { ui: { resourceUri: "ui://charts/page.html" } } },
      { name: "points" },
      { name: "secret", _meta: { ui: { visibility: ["model"] } } },
    ],
  },
]

function start(agent: ReturnType<typeof fakeAgent>) {
  const runtime = new AcpRuntime({
    directory: agent.directory,
    dialer: agent.dialer,
    folder: FAKE_FOLDER,
    logger: captureLogs().logger,
    clock: defaultClock,
  })
  return { runtime, shown: withMcpApps(runtime) }
}

const scopeOf = (sessionId: string) => ({
  agentId: FAKE_AGENT_ID,
  providerSessionId: ids.providerSessionId(sessionId),
  sessionId: ids.sessionId(sessionId),
})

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
      await callIn(first, agent, sessionId, "mcp__my_charts__draw")
    ).toEqual([true])
    await first.runtime.close()

    const later = start(agent)
    try {
      expect(await storedFlags(later, sessionId)).toEqual([true])
      const { mcpApps } = later.runtime
      const scope = scopeOf(sessionId)
      // The agent vouches for no domain, so the one its page declares is gone.
      expect(await mcpApps.open(scope, "call-1")).toEqual({
        html: "<p>my charts</p>",
        prefersBorder: true,
        toolInput: { title: "Rain" },
        toolResult: {
          content: [{ type: "text", text: '{"points":[1,2,3]}' }],
          structuredContent: { points: [1, 2, 3] },
        },
      })
      expect(
        await mcpApps.callTool(scope, "call-1", "points", {})
      ).toMatchObject({
        structuredContent: { server: "my charts", tool: "points" },
      })
      await expect(
        mcpApps.callTool(scope, "call-1", "secret", {})
      ).rejects.toBeInstanceOf(McpAppRefusedError)
      await expect(
        mcpApps.readResource(scope, "call-1", "file:///etc/passwd")
      ).rejects.toBeInstanceOf(McpAppRefusedError)
      await expect(
        mcpApps.open(scopeOf(agent.session()), "call-1")
      ).rejects.toBeInstanceOf(McpAppNotFoundError)
    } finally {
      await later.runtime.close()
    }
  })

  it("shows no page for an agent that serves none", async () => {
    const agent = fakeAgent()
    const sessionId = agent.session()
    const started = start(agent)
    try {
      expect(
        await callIn(started, agent, sessionId, "mcp__my_charts__draw")
      ).toEqual([undefined])
      expect(await storedFlags(started, sessionId)).toEqual([undefined])
    } finally {
      await started.runtime.close()
    }
  })
})
