import { createServer } from "node:http"
import type { AddressInfo } from "node:net"

import { afterEach, describe, expect, it } from "vitest"

import { captureLogs } from "../../test/support/log-capture"
import { startTailscaleNode } from "./node"
import {
  openWorkerTailscaleLibrary,
  type WorkerTailscaleLibrary,
} from "./worker-library"

const BLOCKING = new URL(
  "../../test/support/blocking-tailscale-library.ts",
  import.meta.url
).href

describe("tailscale worker library", () => {
  const cleanups: (() => void)[] = []
  afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()))

  it("keeps the listener's thread answering while a library call never returns", async () => {
    const gate = new SharedArrayBuffer(4)
    const library: WorkerTailscaleLibrary = await openWorkerTailscaleLibrary({
      module: BLOCKING,
      exportName: "openBlockingTailscaleLibrary",
      args: [gate, 2_000],
      callTimeoutMs: 100,
    })
    // The direct listener, on the thread the node was started from.
    const server = createServer((_, response) => response.end("ok"))
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    cleanups.push(() => {
      // Lets the stuck call return, then ends the worker either way.
      Atomics.store(new Int32Array(gate), 0, 1)
      Atomics.notify(new Int32Array(gate), 0)
      library.terminate()
      server.close()
    })
    const logs = captureLogs()

    const node = startTailscaleNode({
      library,
      hostname: "aos",
      stateDir: "/var/lib/harness-gw/tailscale",
      serveConfig: () => ({ TCP: {}, Web: {} }),
      logger: logs.logger,
      pollMs: 10,
    })

    // The first status read is stuck in the worker; it fails, the listener
    // answers.
    await expect
      .poll(() => logs.records().map(({ message }) => message))
      .toContain("tailscale.status.failed")
    const { port } = server.address() as AddressInfo
    const response = await fetch(`http://127.0.0.1:${port}/`)
    expect(await response.text()).toBe("ok")
    // Closing a node whose worker is stuck settles once the close call times out.
    await node.close()
    expect(logs.records().map(({ message }) => message)).toContain(
      "tailscale.node.close_failed"
    )
    expect(logs.records().map(({ message }) => message)).not.toContain(
      "tailscale.node.running"
    )
  })
})
