/**
 * Loads libtailscale on the gateway's worker thread and makes one node
 * without starting it, so nothing reaches a tailnet. Compiled into an
 * executable (src/binary.bun-spec.ts), it shows the worker and the library
 * load from inside one.
 */
import { openWorkerTailscaleLibrary } from "../../src/tailscale/worker-library"

const library = await openWorkerTailscaleLibrary()
const node = await library.create()
await library.setDir(node, process.argv[2]!)
await library.close(node)
library.terminate()
console.log("ok")
