/**
 * A node library whose `status` blocks its thread, in step, until `gate`'s
 * first slot is set and notified, or for `blockMs`: a libtailscale call that,
 * for a test, never returns. Bounded, so a caller that runs it on its own
 * thread fails its test instead of hanging the run. The tailscale worker loads
 * it by URL, so it imports nothing at run time.
 */
import type { TailscaleLibrary } from "../../src/tailscale/library"

export function openBlockingTailscaleLibrary(
  gate: SharedArrayBuffer,
  blockMs: number
): TailscaleLibrary {
  const slots = new Int32Array(gate)
  return {
    create: () => 1,
    setDir() {},
    setHostname() {},
    setAuthKey() {},
    start() {},
    status() {
      Atomics.wait(slots, 0, 0, blockMs)
      return { BackendState: "NeedsLogin" }
    },
    loopback: () => ({ address: "127.0.0.1:1", localApiCredential: "c" }),
    close() {},
  }
}
