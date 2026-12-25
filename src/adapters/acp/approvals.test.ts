import { describe, expect, it } from "vitest"

import { TurnEventKind, type TurnEvent } from "../../core/events"
import type { SessionNotice } from "../../core/member"
import {
  FAKE_AGENT_ID,
  fakeAgent,
  runtimeOn,
  scopeOf,
} from "./test-utils/fake-agent"

/**
 * Runs one prompt whose turn `act` plays as the agent, answering each request
 * with `payload`, and returns the turn's events and the notices heard.
 */
async function played(
  act: (agent: ReturnType<typeof fakeAgent>) => Promise<unknown>,
  payload?: unknown
) {
  const agent = fakeAgent()
  const runtime = runtimeOn(agent)
  try {
    const { session } = await runtime.createSession(FAKE_AGENT_ID)
    const scope = scopeOf(session.id)
    const notices: SessionNotice[] = []
    runtime.turns.subscribeTurns(scope, {
      onTurn: () => {},
      onError: () => {},
      onNotice: (notice) => notices.push(notice),
    })
    const turn = await runtime.turns.start(scope, {
      turnId: "turn-1",
      messageId: "user-1",
      prompt: "Go.",
    })
    const acted = act(agent).finally(() => agent.finish())
    const events: TurnEvent[] = []
    for await (const event of turn.events) {
      events.push(event)
      if (event.kind === TurnEventKind.TurnRequiresAction)
        await runtime.turns.start(scope, {
          turnId: "turn-1",
          replies: event.requests.map(({ requestId }) => ({
            requestId,
            status: "resolved",
            payload,
          })),
        })
    }
    return { events, notices, answer: await acted }
  } finally {
    await runtime.close()
  }
}

const call = (toolCallId: string, facts: Record<string, unknown>) => ({
  sessionUpdate: "tool_call_update",
  toolCallId,
  ...facts,
})

const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64")

describe("what an agent's approvals and calls show", () => {
  it("offers every option by its own name, and answers with the one chosen", async () => {
    const options = [
      { optionId: "manual", kind: "allow_once", name: "Yes, manually approve" },
      { optionId: "auto", kind: "allow_always", name: "Yes, use auto mode" },
      { optionId: "bypass", kind: "allow_always", name: "Yes, and bypass" },
      { optionId: "no", kind: "reject_once", name: "No, keep planning" },
    ]
    const { events, answer } = await played(
      (agent) =>
        agent.ask("session/request_permission", {
          title: "Ready to code?",
          options,
          subject: {
            type: "tool_call",
            toolCall: {
              toolCallId: "plan",
              name: "ExitPlanMode",
              title: "Approve Plan",
              kind: "switch_mode",
              rawInput: { plan: "# Plan" },
            },
          },
        }),
      "bypass"
    )

    const at = events.findIndex(
      ({ kind }) => kind === TurnEventKind.TurnRequiresAction
    )
    expect(events[at]).toMatchObject({
      requests: [
        {
          toolCallId: "plan",
          options: options.map(({ optionId: id, name, kind }) => ({
            id,
            name,
            kind,
          })),
        },
      ],
    })
    // The call the approval names is shown, with its input, before it.
    expect(events.slice(0, at)).toMatchObject([
      { kind: "turn-started" },
      { kind: "tool-call-started", toolCallId: "plan" },
      { kind: "tool-call-input-chunk", delta: '{"plan":"# Plan"}' },
      { kind: "tool-call-input-ended" },
    ])
    expect(answer).toEqual({
      outcome: { outcome: "selected", optionId: "bypass" },
    })
  })

  it("shows an edit's input and change from the updates before and after its end", async () => {
    const diff = (text: string) => ({
      type: "diff",
      changes: [{ operation: "modify", path: "/app.ts" }],
      patch: { format: "git_patch", text },
    })
    const shown = (patch: string) => [
      { changes: [{ operation: "modify", path: "/app.ts" }], patch },
    ]
    const { events } = await played(async (agent) => {
      await agent.update(
        call("edit", { name: "Edit", status: "pending", rawInput: {} })
      )
      await agent.update(call("edit", { rawInput: { file: "/app.ts" } }))
      await agent.update(
        call("edit", { rawInput: { file: "/app.ts", new: "b" } })
      )
      await agent.update(call("edit", { content: [diff("proposed")] }))
      await agent.ask("session/request_permission", {
        title: "Edit app.ts",
        options: [{ optionId: "yes", kind: "allow_once", name: "Yes" }],
        subject: { type: "tool_call", toolCall: { toolCallId: "edit" } },
      })
      await agent.update(
        call("edit", { status: "completed", rawOutput: "Updated." })
      )
      await agent.update(call("edit", { content: [diff("final")] }))
    }, "yes")

    const kinds = [
      TurnEventKind.ToolCallInputChunk,
      TurnEventKind.ToolCallInputEnded,
      TurnEventKind.ToolCallFinished,
    ] as readonly string[]
    expect(events.filter(({ kind }) => kinds.includes(kind))).toMatchObject([
      { delta: '{"file":"/app.ts","new":"b"}' },
      { kind: "tool-call-input-ended", diffs: shown("proposed") },
      { output: "Updated.", diffs: shown("proposed") },
      { output: "Updated.", diffs: shown("final") },
    ])
  })

  it("streams a command's output, a character split across two chunks kept whole", async () => {
    const [head, tail] = [
      Buffer.from("é").subarray(0, 1),
      Buffer.from("é").subarray(1),
    ]
    const { events } = await played(async (agent) => {
      const terminal = { terminalId: "bash" }
      await agent.update(call("bash", { name: "Bash", status: "pending" }))
      for (const data of [head, tail])
        await agent.update({
          sessionUpdate: "terminal_output_chunk",
          ...terminal,
          data: base64(data),
        })
      await agent.update({
        sessionUpdate: "terminal_update",
        ...terminal,
        output: { data: base64(Buffer.from("whole")) },
      })
    })

    const steps = events.flatMap((event) =>
      event.kind === TurnEventKind.TerminalOutput ? [event] : []
    )
    expect(steps.map(({ data }) => data ?? "").join("")).toBe("é")
    // A snapshot replaces what the chunks streamed; it never repeats it.
    expect(steps.at(-1)).toMatchObject({ output: "whole" })
  })

  it("passes on the agent's notices", async () => {
    const { notices } = await played((agent) =>
      agent.update({
        sessionUpdate: "notice",
        severity: "warning",
        title: "MCP server docs failed to start",
      })
    )
    expect(notices).toEqual([
      { severity: "warning", title: "MCP server docs failed to start" },
    ])
  })

  it("keeps what each choice means, and answers a form in its fields' types", async () => {
    const { events, answer } = await played(
      (agent) =>
        agent.ask("elicitation/create", {
          mode: "form",
          message: "Set up the database.",
          requestedSchema: {
            type: "object",
            properties: {
              engine: {
                type: "string",
                oneOf: [
                  { const: "pg", title: "pg", description: "Relational" },
                  { const: "redis", title: "redis" },
                ],
              },
              replicas: { type: "integer" },
              backups: { type: "boolean" },
            },
          },
        }),
      { answers: [["pg"], ["3"], ["false"]] }
    )

    expect(
      events.find(({ kind }) => kind === TurnEventKind.TurnRequiresAction)
    ).toMatchObject({
      requests: [
        {
          questions: [
            { choices: ["pg", "redis"], descriptions: ["Relational", ""] },
            { choices: [] },
            { choices: ["true", "false"], custom: false },
          ],
        },
      ],
    })
    expect(answer).toEqual({
      action: "accept",
      content: { engine: "pg", replicas: 3, backups: false },
    })
  })
})
