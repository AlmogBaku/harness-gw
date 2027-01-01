import { describe, expect, it, vi } from "vitest"

import { useFakeClock } from "../../../test/support/fake-clock"
import { captureLogs } from "../../../test/support/log-capture"
import {
  PendingRequestKind,
  TurnEventKind,
  type TurnEvent,
} from "../../core/events"
import { runServerRuntimeContract, until } from "../../core/runtime-contract"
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

describe("Hermes connection cards in a turn", () => {
  it("waits on the approval, and runs on once Hermes stops waiting", async () => {
    const clock = useFakeClock()
    const hermes = fakeHermes()
    const { logger } = captureLogs()
    const { runtime, close } = composeHermesRuntime({
      transport: fakeHermesGateway(hermes, logger),
      logger,
      sessionIdleMs: 300_000,
    })
    try {
      const { events, wait } = await until(
        clock,
        runtime.turns.start(hermes.scope, {
          turnId: "turn-1",
          messageId: "user-1",
          prompt: "Connect to my Mac",
        })
      )
      const seen: TurnEvent[] = []
      const done = (async () => {
        for await (const event of events) seen.push(event)
      })()
      const settled = hermes.questions.askConnection()
      await until(clock, Promise.resolve())
      expect(seen).toContainEqual(
        expect.objectContaining({
          kind: TurnEventKind.TurnRequiresAction,
          requests: [
            expect.objectContaining({ kind: PendingRequestKind.Permission }),
          ],
        })
      )

      const resumed = vi.fn()
      wait!.onResumed(resumed)
      expect(resumed).not.toHaveBeenCalled()
      await hermes.questions.withdraw()
      await until(clock, settled)
      expect(resumed).toHaveBeenCalledOnce()
      await hermes.finish()
      await until(clock, done)
      expect(seen.at(-1)).toMatchObject({ kind: TurnEventKind.TurnEnded })
    } finally {
      await close()
    }
  })
})
