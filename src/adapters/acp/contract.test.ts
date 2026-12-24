import { runServerRuntimeContract } from "../../core/runtime-contract"
import { fakeAgent, runtimeOn, scopeOf } from "./test-utils/fake-agent"

runServerRuntimeContract(
  "ACP",
  () => {
    const agent = fakeAgent()
    const sessionId = agent.session()
    const runtime = runtimeOn(agent)
    return {
      runtime,
      scope: scopeOf(sessionId),
      progress: () => agent.progress(),
      finish: () => agent.finish(),
      deleteSession: () => agent.deleteSession(sessionId),
      failNative: () => agent.failNative(),
      refuseAsCaller: (kind) => agent.refuseAsCaller(kind),
      nativeCalls: () => agent.calls(),
      dropLink: async () => agent.dropLink(),
      restoreLink: async () => agent.restoreLink(),
      records: () => runtime.turns.size,
      spawnChild: () => agent.spawnChild("child-1"),
      compact: () => agent.compact("compaction-1"),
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
