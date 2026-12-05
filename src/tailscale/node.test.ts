import { afterEach, describe, expect, it, vi } from "vitest"

import { captureLogs } from "../../test/support/log-capture"
import type { TailscaleLibrary } from "./library"
import { startTailscaleNode, type TailscaleNodeOptions } from "./node"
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

/** A node signed out after it ran, before it has a sign-in URL. */
const SIGNED_OUT = { BackendState: "NeedsLogin", Self: { DNSName: "" } }
const DNS_AGAIN = "aos-1.tail1234.ts.net"
const RUNNING_AGAIN = {
  BackendState: "Running",
  Self: { DNSName: `${DNS_AGAIN}.` },
}

/** Lets the node's background work take one step. */
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))

/** Lets the node's background work run until `check` holds. */
async function until(check: () => boolean) {
  for (let step = 0; step < 200; step += 1) {
    if (check()) return
    await tick()
  }
  throw new Error("the node never got there")
}

/** Every node a test starts, closed after it so none keeps reading status. */
const nodes: { close(): Promise<void> }[] = []
afterEach(async () => {
  await Promise.all(nodes.splice(0).map((node) => node.close()))
})

function start(
  library: TailscaleLibrary,
  fetch: (input: string, init?: RequestInit) => Promise<Response>,
  serve: ServeConfig = SERVE,
  more: Partial<TailscaleNodeOptions> = {}
) {
  const logs = captureLogs()
  const onRunning = vi.fn()
  const serveConfig = vi.fn<(dnsName: string) => ServeConfig>(() => serve)
  const sleep = vi.fn<(ms: number) => Promise<void>>(() => tick())
  const node = startTailscaleNode({
    library,
    hostname: "aos",
    stateDir: "/var/lib/harness-gw/tailscale",
    authKey: "synthetic-auth-key",
    serveConfig,
    onRunning,
    logger: logs.logger,
    fetch: fetch as typeof globalThis.fetch,
    sleep,
    certRetryMs: 10,
    certAttempts: 3,
    ...more,
  })
  nodes.push(node)
  return { node, logs, onRunning, serveConfig, sleep }
}

const isLogin = (url: string) => url.endsWith("/localapi/v0/login-interactive")
/** The messages of every line logged under `message`. */
const logged = (logs: ReturnType<typeof captureLogs>, message: string) =>
  logs.records().filter((record) => record.message === message)

const CERT_URL = `http://127.0.0.1:41000/localapi/v0/cert/${DNS}?type=cert`
const isCert = (url: string) => url.includes("/localapi/v0/cert/")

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
    expect(fetch).toHaveBeenCalledTimes(4)
    const [url, init] = fetch.mock.calls[0]! as unknown as [string, RequestInit]
    expect(url).toBe("http://127.0.0.1:41000/localapi/v0/serve-config")
    expect(init.method).toBe("POST")
    expect(init.headers).toMatchObject({
      "sec-tailscale": "localapi",
      authorization: `Basic ${Buffer.from(`:${CREDENTIAL}`).toString("base64")}`,
    })
    expect(JSON.parse(init.body as string)).toEqual(SERVE)
  })

  it("reads as starting until it has its HTTPS certificate, then as running", async () => {
    const states: unknown[] = []
    const fetch = vi.fn(async (url: string) => {
      states.push(node.state())
      return new Response(isCert(url) ? "-----BEGIN CERTIFICATE-----" : null)
    })
    const { node } = start(fakeLibrary([RUNNING]), fetch)

    await node.ready

    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      "http://127.0.0.1:41000/localapi/v0/serve-config",
      CERT_URL,
    ])
    expect((fetch.mock.calls[1] as unknown[])[1]).toMatchObject({
      method: "GET",
    })
    expect(states).toEqual([{ state: "starting" }, { state: "starting" }])
    expect(node.state()).toEqual({ state: "running", url: `https://${DNS}` })
  })

  it("retries a refused certificate fetch with a doubling wait, then reads as running with a hint", async () => {
    const fetch = vi.fn(async (url: string) =>
      isCert(url)
        ? new Response("TLS certs not enabled", { status: 500 })
        : new Response(null)
    )
    const { node, logs, sleep } = start(fakeLibrary([RUNNING]), fetch)

    await node.ready

    expect(fetch.mock.calls.filter(([url]) => isCert(url))).toHaveLength(3)
    // The certificate's waits, the status reads' own waits aside.
    expect(
      sleep.mock.calls.map(([ms]) => ms).filter((ms) => ms !== 1_000)
    ).toEqual([10, 20])
    const cert = logs
      .records()
      .filter(({ message }) => message.startsWith("tailscale.cert"))
    expect(cert.map(({ message }) => message)).toEqual([
      "tailscale.cert.failed",
      "tailscale.cert.failed",
      "tailscale.cert.gave_up",
    ])
    expect(cert[2]!.fields).toMatchObject({
      hint: "enable HTTPS certificates under DNS in the admin console",
    })
    expect(node.state()).toEqual({ state: "running", url: `https://${DNS}` })
  })

  it("fetches no certificate when it serves nothing", async () => {
    const fetch = vi.fn<(url: string) => Promise<Response>>(
      async () => new Response(null)
    )
    const { node } = start(fakeLibrary([RUNNING]), fetch, {
      TCP: {},
      Web: {},
    })

    await node.ready

    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      "http://127.0.0.1:41000/localapi/v0/serve-config",
    ])
    expect(node.state()).toEqual({ state: "running", url: `https://${DNS}` })
  })

  it("retries a serve config the LocalAPI refused, and logs each failure", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 500 }))
      .mockRejectedValueOnce(new Error("connection refused"))
      .mockResolvedValue(new Response(null, { status: 200 }))
    const { node, logs } = start(fakeLibrary([RUNNING]), fetch)

    await node.ready

    expect(fetch).toHaveBeenCalledTimes(4)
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

  it("reads as failed when it cannot start, or after status reads fail three times in a row", async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 200 }))
    const refused = fakeLibrary([RUNNING])
    refused.start.mockImplementation(() => {
      throw new Error("tailscale start failed: bad key synthetic-auth-key")
    })
    const notStarted = start(refused, fetch).node
    await expect(notStarted.ready).rejects.toThrow()
    expect(notStarted.state()).toEqual({
      state: "failed",
      error: "tailscale start failed: bad key [redacted]",
    })

    const library = fakeLibrary([NEEDS_LOGIN])
    const states: unknown[] = []
    let reads = 0
    library.status.mockImplementation(() => {
      reads += 1
      if (reads <= 3) throw new Error("tailscale status did not answer")
      if (reads === 4) states.push(node.state())
      return reads === 4 ? NEEDS_LOGIN : RUNNING
    })
    const { node } = start(library, fetch)
    expect(node.state()).toEqual({ state: "starting" })
    await node.ready

    expect(states).toEqual([
      { state: "failed", error: "tailscale status did not answer" },
    ])
    expect(node.state()).toEqual({
      state: "running",
      url: `https://${DNS}`,
    })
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

  it("asks once for a sign-in URL when it is signed out after it ran, then reads as needs_login with it", async () => {
    let readsSinceAsked: number | undefined
    const fetch = vi.fn(async (url: string) => {
      if (isLogin(url)) readsSinceAsked = 0
      return new Response(null, { status: isLogin(url) ? 204 : 200 })
    })
    const library = fakeLibrary([RUNNING])
    const { node, logs } = start(library, fetch)
    await node.ready
    expect(fetch.mock.calls.filter(([url]) => isLogin(url))).toHaveLength(0)

    // The URL appears a few reads after the ask, as control hands it out.
    library.status.mockImplementation(() => {
      if (readsSinceAsked === undefined) return SIGNED_OUT
      readsSinceAsked += 1
      return readsSinceAsked > 5 ? NEEDS_LOGIN : SIGNED_OUT
    })
    await until(() => node.state().state === "needs_login")
    const reads = library.status.mock.calls.length
    await until(() => library.status.mock.calls.length > reads + 10)

    expect(node.state()).toEqual({ state: "needs_login", loginUrl: SIGN_IN })
    const asks = fetch.mock.calls.filter(([url]) => isLogin(url))
    expect(asks).toHaveLength(1)
    expect((asks[0] as unknown[])[1]).toMatchObject({ method: "POST" })
    expect(logged(logs, "tailscale.node.signed_out")).toHaveLength(1)
    expect(
      logged(logs, "tailscale.sign_in_required").map(({ fields }) => fields)
    ).toEqual([{ url: SIGN_IN }])
  })

  it("asks again, after a doubling wait, while no sign-in URL appears", async () => {
    const fetch = vi.fn<(url: string) => Promise<Response>>(
      async () => new Response(null, { status: 204 })
    )
    const library = fakeLibrary([RUNNING])
    const { node } = start(
      library,
      fetch,
      { TCP: {}, Web: {} },
      {
        pollMs: 1_000,
        loginRetryMs: 2_000,
      }
    )
    await node.ready
    library.status.mockImplementation(() => SIGNED_OUT)
    const reads = library.status.mock.calls.length

    // Asks on the first read, then 2 s and 4 s later: reads 1, 3 and 7.
    await until(() => library.status.mock.calls.length >= reads + 9)
    await node.close()

    expect(fetch.mock.calls.filter(([url]) => isLogin(url))).toHaveLength(3)
  })

  it("brings the node up again under its new DNS name once it is signed back in", async () => {
    const fetch = vi.fn<(url: string) => Promise<Response>>(
      async () => new Response(null)
    )
    const library = fakeLibrary([RUNNING])
    const { node, onRunning, serveConfig } = start(library, fetch)
    await node.ready
    library.status.mockImplementation(() => NEEDS_LOGIN)
    await until(() => node.state().state === "needs_login")
    fetch.mockClear()

    library.status.mockImplementation(() => RUNNING_AGAIN)
    await until(() => node.state().state === "running")

    expect(onRunning).toHaveBeenLastCalledWith(DNS_AGAIN)
    expect(serveConfig).toHaveBeenLastCalledWith(DNS_AGAIN)
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      "http://127.0.0.1:41000/localapi/v0/serve-config",
      `http://127.0.0.1:41000/localapi/v0/cert/${DNS_AGAIN}?type=cert`,
    ])
    expect(node.state()).toEqual({
      state: "running",
      url: `https://${DNS_AGAIN}`,
    })
  })

  it("stops reading status once closed while it waits for a sign-in", async () => {
    const fetch = vi.fn(async () => new Response(null))
    const library = fakeLibrary([RUNNING])
    const { node } = start(library, fetch)
    await node.ready
    library.status.mockImplementation(() => NEEDS_LOGIN)
    await until(() => node.state().state === "needs_login")

    await node.close()
    const reads = library.status.mock.calls.length
    for (let step = 0; step < 10; step += 1) await tick()

    expect(library.status.mock.calls.length).toBe(reads)
  })
})
