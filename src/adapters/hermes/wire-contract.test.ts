import {
  runWireContract,
  runWireListenerContract,
  type WireRuntime,
} from "../../acp/wire-contract"
import { inviteSessionKey } from "../../core/invite-key"
import { coordinatedRuntime } from "../create-coordinator"
import { composeHermesRuntime } from "./factory"
import {
  fakeHermes,
  fakeHermesGateway,
  PROJECT_FOLDER,
} from "./test-utils/fake-hermes"

/**
 * Hermes over its fake, its Sessions of `profile`: the socket's launch profile
 * by default, or another one, which its gateway reaches only by a call naming
 * it.
 */
function hermesRuntime(profile?: string): WireRuntime {
  // Every wire row creates its Session, so Hermes starts with none stored.
  const hermes = fakeHermes({ stored: false, ...(profile ? { profile } : {}) })
  return {
    config: {
      id: "hermes-contract",
      kind: "hermes",
      baseUrl: "http://127.0.0.1:9119",
      tokenFile: "/run/secrets/hermes-token",
      sessionIdleMs: 300_000,
    },
    runtimeFactory: async (config, limits, { logger, mcpServerOverrides }) =>
      coordinatedRuntime(
        config.id,
        composeHermesRuntime({
          transport: fakeHermesGateway(hermes, logger),
          logger,
          sessionIdleMs: 300_000,
          mcpServerOverrides,
        }),
        limits,
        logger
      ),
    agentId: hermes.scope.agentId,
    // What `config.get` answers for `project`, never the profile row's `path`.
    folder: PROJECT_FOLDER,
    turn: hermes,
    // `commands.catalog` lists `/branch` and its alias `/fork`.
    commands: true,
    // Hermes finds an invited Session by its title.
    async invite(ref, said) {
      hermes.storeSession(inviteSessionKey(ref), said)
      return hermes.scope.sessionId
    },
    rewinds: () => hermes.rewinds().length,
    // A child's transcript is read through its parent while it works, and
    // from its own stored rows on a reload.
    childReads: (childId) =>
      hermes.transcriptReads(childId).length +
      hermes.httpRequests(`/api/sessions/${childId}/messages`).length,
    // Hermes' gateway frees an unused Session with the dashboard's delete.
    discards: () => hermes.deletedSessions().length,
  }
}

const gaps = {
  // Every clarify question takes a typed answer beside its choices
  // (`tools/clarify_tool.py:9`), so none takes its choices alone.
  choiceOnlyQuestion: "Hermes always offers a typed answer beside the choices",
}

runWireContract("Hermes", () => hermesRuntime(), { gaps })
runWireContract(
  "Hermes, Sessions of a second profile",
  () => hermesRuntime("analyst"),
  { gaps }
)
runWireListenerContract("Hermes", () => hermesRuntime())
