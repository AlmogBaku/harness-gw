import { captureLogs } from "../../../test/support/log-capture"
import { defaultClock } from "../../../lifecycle"
import * as ids from "../../core/ids"
import { runServerRuntimeContract } from "../../core/runtime-contract"
import { AcpRuntime } from "./adapter"
import { FAKE_AGENT_ID, FAKE_FOLDER, fakeAgent } from "./test-utils/fake-agent"

runServerRuntimeContract(
  "ACP",
  () => {
    const agent = fakeAgent()
    const sessionId = agent.session()
    const runtime = new AcpRuntime({
      directory: agent.directory,
      dialer: agent.dialer,
      folder: FAKE_FOLDER,
      logger: captureLogs().logger,
      clock: defaultClock,
    })
    return {
      runtime,
      scope: {
        agentId: FAKE_AGENT_ID,
        providerSessionId: ids.providerSessionId(sessionId),
        sessionId: ids.sessionId(sessionId),
      },
      progress: () => agent.progress(),
      finish: () => agent.finish(),
      deleteSession: () => agent.deleteSession(sessionId),
      failNative: () => agent.failNative(),
      refuseAsCaller: (kind) => agent.refuseAsCaller(kind),
      nativeCalls: () => agent.calls(),
      dropLink: async () => agent.dropLink(),
      restoreLink: async () => agent.restoreLink(),
      records: () => runtime.turns.size,
      async spawnChild() {
        const childId = "child-1"
        await agent.update({
          sessionUpdate: "subagent_update",
          sessionId: childId,
          title: "Child",
          capabilities: { cancel: {} },
          state: { state: "running" },
        })
        await agent.childUpdate(childId, {
          sessionUpdate: "agent_message_chunk",
          messageId: "child-reply",
          content: { type: "text", text: "Child at work." },
        })
        return childId
      },
      async compact() {
        const compactionId = "compaction-1"
        await agent.update({
          sessionUpdate: "compaction_update",
          compactionId,
          status: "in_progress",
        })
        await agent.update({
          sessionUpdate: "compaction_update",
          compactionId,
          status: "completed",
          summary: [{ type: "text", text: "Earlier turns." }],
        })
        return compactionId
      },
      close: () => runtime.close(),
    }
  },
  {
    // An Agent list reads the directory alone, which refuses no caller.
    callerErrors: [],
    gaps: {
      recoveryPositionRoundTrips:
        "capability: the agent program ends with its connection, so no turn outlives a lost link",
      typedMessageFields:
        "capability: an ACP agent's stored Session carries no correction or turn error code",
    },
  }
)
