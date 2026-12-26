import { inviteSessionKey } from "../../core/invite-key"
import { runWireContract } from "../../acp/wire-contract"
import { coordinatedRuntime } from "../create-coordinator"
import {
  FAKE_AGENT_ID,
  FAKE_FOLDER,
  fakeAgent,
  runtimeOn,
} from "./test-utils/fake-agent"

runWireContract(
  "ACP",
  () => {
    const agent = fakeAgent()
    let replies = 0
    const childReads: string[] = []
    const reply = () => `wire-reply-${(replies += 1)}`
    return {
      config: {
        id: "acp-contract",
        kind: "acp",
        namespace: "agents",
        folder: FAKE_FOLDER,
        sandboxd: { tokenFile: "/run/secrets/sandboxd-token" },
      },
      runtimeFactory: async (config, limits, { logger }) => {
        const runtime = runtimeOn(agent, { logger })
        const childHistory = runtime.childHistory.bind(runtime)
        runtime.childHistory = (agentId, sessionId, childId) => {
          childReads.push(childId)
          return childHistory(agentId, sessionId, childId)
        }
        return coordinatedRuntime(
          config.id,
          { runtime, close: () => runtime.close() },
          limits,
          logger
        )
      },
      agentId: FAKE_AGENT_ID,
      folder: FAKE_FOLDER,
      commands: true,
      turn: {
        async firstResponse() {
          const messageId = reply()
          await agent.update({
            sessionUpdate: "agent_thought_chunk",
            messageId,
            content: { type: "text", text: "I should read the file." },
          })
          await agent.update({
            sessionUpdate: "agent_message_chunk",
            messageId,
            content: { type: "text", text: "Reading the file." },
          })
          const toolCallId = `${messageId}-read`
          await agent.update({
            sessionUpdate: "tool_call_update",
            toolCallId,
            name: "read_file",
            title: "Read /tmp/demo.txt",
            kind: "read",
            status: "pending",
          })
          await agent.update({
            sessionUpdate: "tool_call_update",
            toolCallId,
            name: "read_file",
            title: "Read /tmp/demo.txt",
            kind: "read",
            status: "completed",
            rawInput: { path: "/tmp/demo.txt" },
            rawOutput: "Ada\nGrace\nLinus",
            locations: [{ path: "/tmp/demo.txt" }],
          })
        },
        async secondResponse(text = "The file lists three names.") {
          await agent.update({
            sessionUpdate: "agent_message_chunk",
            messageId: reply(),
            content: { type: "text", text },
          })
          await agent.finish()
        },
        async editFile() {
          const messageId = reply()
          const write = `${messageId}-write`
          await agent.update({
            sessionUpdate: "tool_call_update",
            toolCallId: write,
            name: "write_file",
            title: "Write /tmp/notes.txt",
            kind: "edit",
            status: "completed",
            rawInput: { path: "/tmp/notes.txt", content: "alpha" },
            content: [
              {
                type: "diff",
                changes: [{ operation: "add", path: "/tmp/notes.txt" }],
              },
            ],
          })
          const edit = `${messageId}-edit`
          const patch = [
            "diff --git a/tmp/names.txt b/tmp/names.txt",
            "--- a/tmp/names.txt",
            "+++ b/tmp/names.txt",
            "@@ -1 +1 @@",
            "-alpha",
            "+beta",
            "",
          ].join("\n")
          await agent.update({
            sessionUpdate: "tool_call_update",
            toolCallId: edit,
            name: "edit_file",
            title: "Edit /tmp/names.txt",
            kind: "edit",
            status: "completed",
            rawInput: { path: "/tmp/names.txt", old: "alpha", new: "beta" },
            content: [
              {
                type: "diff",
                changes: [{ operation: "modify", path: "/tmp/names.txt" }],
                patch: { format: "git_patch", text: patch },
              },
            ],
          })
        },
        questions: (() => {
          let open: AbortController | undefined
          const form = {
            mode: "form",
            message: "Proceed?",
            requestedSchema: {
              type: "object",
              properties: {
                question_0: {
                  type: "string",
                  title: "Proceed?",
                  oneOf: [
                    { const: "yes", title: "yes" },
                    { const: "no", title: "no" },
                  ],
                },
              },
              required: ["question_0"],
            },
          }
          return {
            async ask() {
              open = new AbortController()
              await agent
                .ask("elicitation/create", form, open.signal)
                .catch(() => undefined)
            },
            async withdraw() {
              open?.abort()
            },
            interrupted: () => agent.cancelled(),
            confirmInterrupt: () => agent.finish("cancelled"),
            held: {
              // A browser form is one no client is shown.
              async url() {
                const url = "https://consent.example.test/held-7f3a"
                void agent
                  .ask("elicitation/create", {
                    mode: "url",
                    elicitationId: "held-url",
                    message: "Open the page.",
                    url,
                  })
                  .catch(() => undefined)
                return url
              },
            },
            async lose() {
              throw new Error("named a gap")
            },
          }
        })(),
        async spawnChild() {
          const childId = await agent.spawnChild(`child-${reply()}`)
          await agent.childUpdate(childId, {
            sessionUpdate: "state_update",
            state: "idle",
            stopReason: "end_turn",
          })
          return childId
        },
        async spawnBackgroundChild() {
          const sessionId = agent.running()!
          const childId = await agent.spawnChild(`child-${reply()}`)
          await agent.list(sessionId, [
            { type: "subagent", sessionId: childId },
          ])
          return {
            childId,
            async finish() {
              const state = { state: "idle", stopReason: "end_turn" }
              await agent.late(sessionId, {
                sessionUpdate: "subagent_update",
                sessionId: childId,
                state,
              })
              await agent.late(
                sessionId,
                { sessionUpdate: "state_update", ...state },
                childId
              )
              await agent.list(sessionId, [])
            },
          }
        },
        async startProcess(command) {
          const sessionId = agent.running()!
          const terminalId = `${reply()}-bash`
          await agent.update({
            sessionUpdate: "terminal_update",
            terminalId,
            command,
          })
          await agent.update({
            sessionUpdate: "tool_call_update",
            toolCallId: terminalId,
            name: "Bash",
            title: command,
            kind: "execute",
            status: "completed",
            content: [{ type: "terminal", terminalId }],
          })
          await agent.list(sessionId, [{ type: "terminal", terminalId }])
          return {
            terminalId,
            write: (text) =>
              agent.late(sessionId, {
                sessionUpdate: "terminal_output_chunk",
                terminalId,
                data: Buffer.from(text).toString("base64"),
              }),
            async exit(exitCode) {
              await agent.late(sessionId, {
                sessionUpdate: "terminal_update",
                terminalId,
                exitStatus: { exitCode },
              })
              await agent.list(sessionId, [])
            },
          }
        },
        compact: () => agent.compact(`compaction-${reply()}`),
      },
      // The agent finds an invited Session by its title, once it holds a message.
      async invite(ref, said = ["Welcome."]) {
        return agent.storeSession(inviteSessionKey(ref), said)
      },
      childReads: (childId) =>
        childReads.filter((read) => read === childId).length,
      rewinds: () => agent.rewinds(),
      discards: () => agent.closes(),
    }
  },
  {
    gaps: {
      heldAndLostQuestions:
        "capability: the agent program ends with its connection, so no question outlives a gateway",
      quietStreamPassedThrough: "capability: the agent has no quieter stream",
    },
  }
)
