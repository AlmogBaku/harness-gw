import { captureLogs } from "../../../test/support/log-capture"
import { runServerRuntimeContract } from "../../core/runtime-contract"
import { composeHermesRuntime } from "./factory"
import { fakeHermes, fakeHermesGateway } from "./test-utils/fake-hermes"

/**
 * Hermes over its fake, its Session of `profile`: the socket's launch profile
 * by default, or another one, which its gateway reaches only by a call naming
 * it.
 */
function hermesRuntime(profile?: string) {
  return () => {
    const hermes = fakeHermes(profile ? { profile } : {})
    const { logger } = captureLogs()
    const { runtime, close } = composeHermesRuntime({
      transport: fakeHermesGateway(hermes, logger),
      logger,
      sessionIdleMs: 300_000,
    })
    return { ...hermes, runtime, close }
  }
}

const options = {
  callerErrors: ["runtime_authentication_required"] as const,
  gaps: {
    settledTurnsFreeRecords:
      "no seam: the adapter exposes no count of its per-Session records",
  },
}

runServerRuntimeContract("Hermes", hermesRuntime(), options)
runServerRuntimeContract(
  "Hermes, a Session of a second profile",
  hermesRuntime("analyst"),
  options
)
