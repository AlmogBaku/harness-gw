/**
 * The thread every libtailscale call runs on, so a call that blocks in the
 * library never stops the listeners. It loads the library a module exports
 * and answers each call the gateway posts with the call's value or its error.
 * It imports nothing of the gateway's, so it runs as it is under Bun or Node.
 */
import { parentPort, workerData } from "node:worker_threads"

import type { TailscaleLibrary } from "./library"
import type { LibraryCall, LibraryWorkerData } from "./worker-library"

const port = parentPort!
const data = workerData as LibraryWorkerData

try {
  const exports = (await import(data.module)) as Record<
    string,
    (...args: unknown[]) => TailscaleLibrary
  >
  const library = exports[data.exportName]!(...data.args)
  port.on("message", ({ id, method, args }: LibraryCall) => {
    try {
      const call = library[method] as (...values: unknown[]) => unknown
      port.postMessage({ id, ok: true, value: call(...args) })
    } catch (err) {
      port.postMessage({
        id,
        ok: false,
        message: err instanceof Error ? err.message : String(err),
      })
    }
  })
  port.postMessage({ loaded: true })
} catch (err) {
  port.postMessage({
    loaded: false,
    message: err instanceof Error ? err.message : String(err),
  })
}
