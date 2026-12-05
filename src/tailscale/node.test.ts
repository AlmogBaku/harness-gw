import { describe, expect, it, vi } from "vitest"

import { captureLogs } from "../../test/support/log-capture"
import type { TailscaleLibrary } from "./library"
import { startTailscaleNode } from "./node"
import type { ServeConfig } from "./serve-config"

const DNS = "aos.tail1234.ts.net"
const SIGN_IN = "https://login.tailscale.com/a/0000synthetic"
const CREDENTIAL = "c".repeat(32)
const SERVE: ServeConfig = { TCP: { 443: { HTTPS: true } }, Web: {} }

/** A library whose node reports `statuses` in turn, then the last forever. */
function fakeLibrary(statuses: unknown[]) {
  let read = 0
  const library = {
    create: vi.fn(() => 7),
    setDir: vi.fn(),
    setHostname: vi.fn(),
    setAuthKey: vi.fn(),
    start: vi.fn(),
    status: vi.fn(() => statuses[Math.min(read++, statuses.length - 1)]),
    loopback: vi.fn(() => ({
      address: "127.0.0.1:41000",
      localApiCredential: CREDENTIAL,
    })),
    close: vi.fn(),
  } satisfies TailscaleLibrary
  return library
}

const RUNNING = { BackendState: "Running", Self: { DNSName: `${DNS}.` } }
const NEEDS_LOGIN = {
  BackendState: "NeedsLogin",
  AuthURL: SIGN_IN,
  Self: { PublicKey: "nodekey:synthetic", DNSName: "" },
}

/** Lets the node's background work take one step. */
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))

function start(
  library: TailscaleLibrary,
  fetch: (input: string, init?: RequestInit) => Promise<Response>
) {
  const logs = captureLogs()
  const onRunning = vi.fn()
  const node = startTailscaleNode({
    library,
    hostname: "aos",
    stateDir: "/var/lib/harness-gw/tailscale",
    authKey: "synthetic-auth-key",
    serveConfig: () => SERVE,
    onRunning,
    logger: logs.logger,
    fetch: fetch as typeof globalThis.fetch,
    sleep: tick,
  })
  return { node, logs, onRunning }
}

describe("tailscale node", () => {
  it("sets the serve config through the LocalAPI after every start, once it runs", async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 200 }))
    const starts = [1, 2].map(() =>
      fakeLibrary([{ BackendState: "Starting" }, RUNNING])
    )
    for (const library of starts) {
      const { node, onRunning } = start(library, fetch)
      await node.ready
      expect(library.setAuthKey).toHaveBeenCalledWith(7, "synthetic-auth-key")
      expect(onRunning).toHaveBeenCalledWith(DNS)
    }
    expect(fetch).toHaveBeenCalledTimes(2)
    const [url, init] = fetch.mock.calls[0]! as unknown as [string, RequestInit]
    expect(url).toBe("http://127.0.0.1:41000/localapi/v0/serve-config")
    expect(init.method).toBe("POST")
    expect(init.headers).toMatchObject({
      "sec-tailscale": "localapi",
      authorization: `Basic ${Buffer.from(`:${CREDENTIAL}`).toString("base64")}`,
    })
    expect(JSON.parse(init.body as string)).toEqual(SERVE)
  })

  it("retries a serve config the LocalAPI refused, and logs each failure", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 500 }))
      .mockRejectedValueOnce(new Error("connection refused"))
      .mockResolvedValue(new Response(null, { status: 200 }))
    const { node, logs } = start(fakeLibrary([RUNNING]), fetch)

    await node.ready

    expect(fetch).toHaveBeenCalledTimes(3)
    expect(
      logs
        .records()
        .filter(({ message }) => message.startsWith("tailscale.serve_config"))
        .map(({ message }) => message)
    ).toEqual([
      "tailscale.serve_config.failed",
      "tailscale.serve_config.failed",
      "tailscale.serve_config.set",
    ])
  })

  it("logs the sign-in URL once, and nothing else of the node's status", async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 200 }))
    const { node, logs } = start(
      fakeLibrary([NEEDS_LOGIN, NEEDS_LOGIN, NEEDS_LOGIN, RUNNING]),
      fetch
    )

    await node.ready

    const signIn = logs
      .records()
      .filter(({ message }) => message === "tailscale.sign_in_required")
    expect(signIn.map(({ fields }) => fields)).toEqual([{ url: SIGN_IN }])
    expect(JSON.stringify(logs.records())).not.toContain("nodekey")
    expect(JSON.stringify(logs.records())).not.toContain("synthetic-auth-key")
  })

  it("closes the node once, and a node closed before it runs sets nothing", async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 200 }))
    const library = fakeLibrary([NEEDS_LOGIN])
    const { node, onRunning } = start(library, fetch)

    await tick()
    node.close()
    node.close()
    await node.ready

    expect(library.close).toHaveBeenCalledOnce()
    expect(library.close).toHaveBeenCalledWith(7)
    expect(onRunning).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
  })
})
