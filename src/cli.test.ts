import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { stringify } from "yaml"

import { captureLogs, type LogCapture } from "../test/support/log-capture"
import type { RuntimeFactory } from "./adapters/create-runtime"
import { createHermesRuntime } from "./adapters/hermes/factory"
import { runGatewayCli } from "./cli"
import { installProcessHandlers } from "./cli/process-handlers"
import { CredentialValues, redactForLog } from "./redaction"
import { startGatewayServer } from "./server"
import type { TailscaleLibrary } from "./tailscale/library"

const temporaryDirectories: string[] = []

afterEach(async () => {
  vi.unstubAllGlobals()
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true }))
  )
})

/**
 * Writes one configuration file inside a synthetic XDG config home, so a test
 * can pass it as `--config`, name it in the environment, or let the CLI
 * discover it. The explicit mode matters: a default one under `umask 002` is
 * group-writable, which the loader refuses.
 */
async function gatewayConfig(extra: Record<string, unknown> = {}) {
  const directory = await mkdtemp(join(tmpdir(), "harness-gw-cli-"))
  temporaryDirectories.push(directory)
  const key = Buffer.alloc(32, 7).toString("base64url")
  const writeSecret = async (name: string, value: string) => {
    const path = join(directory, name)
    await writeFile(path, value, { mode: 0o600 })
    return path
  }
  const tokenFile = await writeSecret("hermes-token", "hermes-token")
  const invitationKey = await writeSecret("invitation-key", key)
  const configHome = join(directory, "config")
  await mkdir(join(configHome, "harness-gw"), { recursive: true })
  const configFile = join(configHome, "harness-gw", "config.yaml")
  await writeFile(
    configFile,
    stringify({
      version: 1,
      deploymentId: "test-deployment",
      listen: {
        host: "0.0.0.0",
        port: 4100,
        exposure: "private-container",
      },
      publicOrigin: "https://aos.example.test",
      runtime: {
        id: "hermes-main",
        kind: "hermes",
        baseUrl: "http://host.docker.internal:9119",
        tokenFile,
        sessionIdleMs: 300_000,
      },
      limits: {
        activeExecutions: 256,
        guestActiveExecutions: 32,
        operatorEventPeers: 256,
        subscriberEvents: 512,
        subscriberBytes: 2_097_152,
      },
      guest: {
        listen: { host: "127.0.0.1", port: 4101 },
        publicOrigin: "https://guest.example.test",
        invitations: {
          keys: [{ id: "current", secretFile: invitationKey }],
          clockSkewSeconds: 0,
        },
      },
      shutdownGraceMs: 5_000,
      ...extra,
    }),
    { mode: 0o600 }
  )
  return { configFile, configHome, tokenFile, invitationKey }
}

/** The lines a start wrote at `error`, which a clean one writes none of. */
const errors = (logs: LogCapture) =>
  logs.records().filter(({ level }) => level === "error")

/** A Hermes runtime that answers without a provider socket. */
function stubbedHermesRuntime(): RuntimeFactory {
  return (config, limits, services) => {
    if (config.kind !== "hermes")
      throw new Error("the configuration fixture selects Hermes")
    return createHermesRuntime(config, limits, {
      ...services,
      transportFactory: () => ({
        request: vi.fn(),
        close: vi.fn(async () => undefined),
      }),
    })
  }
}

/** Models one listener that settles as soon as it is asked to stop. */
function stubbedStart() {
  return vi.fn((options: Parameters<typeof startGatewayServer>[0]) => ({
    server: { stop: vi.fn() },
    shutdown: vi.fn(async () => {
      await options.close?.()
      options.onSettled?.({ forced: false })
    }),
  }))
}

describe("gateway executable", () => {
  it("prints CLI help without reporting a startup failure", async () => {
    const logs = captureLogs()
    const start = vi.fn()

    await expect(
      runGatewayCli(["bun", "harness-gw", "--help"], {
        createLogger: () => logs.logger,
        credentials: new CredentialValues(),
        start,
        getenv: () => undefined,
      })
    ).resolves.toBeUndefined()
    expect(start).not.toHaveBeenCalled()
    expect(errors(logs)).toEqual([])
  })

  it("starts both listeners and closes the runtime exactly once", async () => {
    const shutdowns: Array<ReturnType<typeof vi.fn>> = []
    const transportClose = vi.fn(async () => undefined)
    const exit = vi.fn()
    const logs = captureLogs()
    /** Models one listener: shutdown announces, closes resources, settles. */
    const start = vi.fn((options: Parameters<typeof startGatewayServer>[0]) => {
      const shutdown = vi.fn(async () => {
        options.onShutdownStarted?.()
        await options.close?.()
        options.onSettled?.({ forced: false })
      })
      shutdowns.push(shutdown)
      return { server: { stop: vi.fn() }, shutdown }
    })
    const lifecycle = await runGatewayCli(
      [
        "bun",
        "harness-gw",
        "serve",
        "--config",
        (await gatewayConfig()).configFile,
      ],
      {
        runtimeFactory: (config, limits, services) => {
          if (config.kind !== "hermes") throw new Error("a Hermes runtime only")
          return createHermesRuntime(config, limits, {
            ...services,
            transportFactory: () => ({
              request: vi.fn(),
              close: transportClose,
            }),
          })
        },
        createLogger: () => logs.logger,
        credentials: new CredentialValues(),
        getenv: () => undefined,
        start,
        exit,
      }
    )

    expect(start).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        host: "0.0.0.0",
        port: 4100,
        sockets: [
          expect.objectContaining({ path: "/api/v1/acp", maxPeers: 256 }),
        ],
      })
    )
    expect(start).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        host: "127.0.0.1",
        port: 4101,
        sockets: [
          expect.objectContaining({
            path: "/api/v1/acp",
            maxPeers: 256,
          }),
        ],
      })
    )
    expect(start.mock.calls[0]![0].close).toBeInstanceOf(Function)
    expect(start.mock.calls[1]![0].close).toBeInstanceOf(Function)
    // A listener serves its API alone; every page belongs to the client.
    for (const app of [
      start.mock.calls[0]![0].app!,
      start.mock.calls[1]![0].app!,
    ])
      for (const page of ["/", "/runtime-config.json", "/sw.js", "/healthz"])
        expect(
          (await app.fetch(new Request(`https://gw.example.test${page}`)))
            ?.status
        ).toBe(404)

    await lifecycle!.shutdown()
    await lifecycle!.shutdown()
    expect(shutdowns).toHaveLength(2)
    expect(shutdowns[0]).toHaveBeenCalledOnce()
    expect(shutdowns[1]).toHaveBeenCalledOnce()
    expect(transportClose).toHaveBeenCalledOnce()
    const shutdownLines = logs
      .records()
      .filter(({ message }) => message.startsWith("gateway.shutdown."))
    expect(shutdownLines).toEqual([
      {
        level: "info",
        message: "gateway.shutdown.started",
        fields: { graceMs: 5_000 },
      },
      {
        level: "info",
        message: "gateway.shutdown.completed",
        fields: { forced: false },
      },
    ])
    expect(errors(logs)).toEqual([])
    expect(exit).toHaveBeenCalledExactlyOnceWith(0)
  })

  it("serves the operator tailnet endpoint on loopback alone, the one listener that reads identity", async () => {
    type ListenerOptions = Parameters<typeof startGatewayServer>[0]
    // Each listener is the real one over a fake Bun listener, whose handler a
    // request reaches as Bun's would.
    const handlers = new Map<ListenerOptions, ListenerOptions["app"]["fetch"]>()
    const start = vi.fn((options: ListenerOptions) =>
      startGatewayServer({
        ...options,
        installSignalHandlers: false,
        serve: (serveOptions) => {
          handlers.set(options, serveOptions.fetch)
          return { stop: vi.fn(), port: 41_234 }
        },
      })
    )
    // A node signed in before, which runs at once under its tailnet name.
    const dnsName = "aos.tail0000.ts.net"
    const library = {
      create: vi.fn(() => 1),
      setDir: vi.fn(),
      setHostname: vi.fn(),
      setAuthKey: vi.fn(),
      start: vi.fn(),
      status: vi.fn(() => ({
        BackendState: "Running",
        Self: { DNSName: `${dnsName}.` },
      })),
      loopback: vi.fn(() => ({
        address: "127.0.0.1:41235",
        localApiCredential: "local-api-credential",
      })),
      close: vi.fn(),
    } satisfies TailscaleLibrary
    // The node's LocalAPI, which accepts the serve config and hands out the certificate.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null))
    )
    const pushState = await mkdtemp(join(tmpdir(), "harness-gw-cli-push-"))
    temporaryDirectories.push(pushState)
    const vapidKey = join(pushState, "vapid-private-key")
    await writeFile(vapidKey, Buffer.alloc(32, 9).toString("base64url"), {
      mode: 0o600,
    })
    const lifecycle = await runGatewayCli(
      [
        "bun",
        "harness-gw",
        "serve",
        "--config",
        (
          await gatewayConfig({
            push: {
              stateDir: pushState,
              vapid: {
                subject: "mailto:ops@example.test",
                privateKeyFile: vapidKey,
              },
            },
            tailscale: {
              hostname: "aos",
              stateDir: "/var/lib/harness-gw/tailscale",
              operatorCapability: "example.com/cap/aos-operator",
              operator: { mode: "serve", web: "http://web:4200" },
              guest: { mode: "serve", web: "http://web:4201" },
            },
          })
        ).configFile,
      ],
      {
        runtimeFactory: stubbedHermesRuntime(),
        createLogger: () => captureLogs().logger,
        credentials: new CredentialValues(),
        getenv: () => undefined,
        start,
        tailscaleLibrary: () => library,
        exit: vi.fn(),
      }
    )

    const [direct, endpoint, guest] = start.mock.calls.map(
      ([options]) => options
    )
    expect(start).toHaveBeenCalledTimes(3)
    // The configured node name wins over the machine's hostname.
    expect(library.setHostname).toHaveBeenCalledWith(1, "aos")
    expect(endpoint).toMatchObject({ host: "127.0.0.1", port: 0 })
    expect(direct!.identify).toBeUndefined()
    expect(guest!.identify).toBeUndefined()
    expect(library.setHostname).toHaveBeenCalledWith(1, "aos")
    await vi.waitFor(() =>
      expect(fetch).toHaveBeenCalledWith(
        "http://127.0.0.1:41235/localapi/v0/serve-config",
        expect.anything()
      )
    )

    const forged = {
      "tailscale-user-login": "dana@example.com",
      "tailscale-app-capabilities": JSON.stringify({
        "example.com/cap/aos-operator": [{}],
      }),
    }
    /** The principal a listener's socket gives an upgrade carrying `headers`. */
    const principalOn = async (
      listener: ListenerOptions,
      headers: Record<string, string>
    ) => {
      const request = new Request("http://127.0.0.1/api/v1/acp", { headers })
      listener.identify?.(request)
      const upgrade =
        await listener.sockets![0]!.service.authorizeUpgrade(request)
      return upgrade && "principalId" in upgrade ? upgrade.principalId : upgrade
    }
    expect(await principalOn(endpoint!, forged)).toBe(
      "operator:dana@example.com"
    )
    // The direct port and the guest listener never read identity headers: a
    // forged login with the capability is still the shared operator, or a guest.
    expect(await principalOn(direct!, forged)).toBe("operator")
    expect(await principalOn(guest!, forged)).toBe("guest")

    /** Registers one device through `listener`, from a page on `origin`. */
    const register = async (
      listener: ListenerOptions,
      origin: string,
      endpointId: string
    ) =>
      (await handlers.get(listener)!(
        new Request("http://127.0.0.1:41234/api/v1/push/subscriptions", {
          method: "PUT",
          headers: {
            ...forged,
            host: new URL(origin).host,
            origin,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            subscription: {
              endpoint: `https://push.example/${endpointId}`,
              keys: { p256dh: "B".repeat(87), auth: "C".repeat(22) },
            },
            locale: "en",
            categories: { input: true, failure: true, completion: false },
          }),
        })
      ))!.status
    // The running node's name is a host and an origin the endpoint serves.
    expect(await register(endpoint!, `https://${dnsName}`, "tailnet")).toBe(204)
    expect(await register(direct!, "https://aos.example.test", "direct")).toBe(
      204
    )
    const stored = JSON.parse(
      await readFile(join(pushState, "push-subscriptions.json"), "utf8")
    ) as {
      principals: Record<string, { subscription: { endpoint: string } }[]>
    }
    expect(
      Object.fromEntries(
        Object.entries(stored.principals).map(([principal, devices]) => [
          principal,
          devices.map(({ subscription }) => subscription.endpoint),
        ])
      )
    ).toEqual({
      "operator:dana@example.com": ["https://push.example/tailnet"],
      operator: ["https://push.example/direct"],
    })

    await lifecycle!.shutdown()
    expect(library.close).toHaveBeenCalledOnce()
  })

  it("documents the invite command and flags", async () => {
    let output = ""

    await expect(
      runGatewayCli(["bun", "harness-gw", "invite", "--help"], {
        createLogger: () => captureLogs().logger,
        credentials: new CredentialValues(),
        getenv: () => undefined,
        writeOut: (value) => {
          output += value
        },
      })
    ).resolves.toBeUndefined()

    expect(output).toContain("invite --agent NAME [flags]")
    for (const flag of [
      "--config",
      "--agent",
      "--ref",
      "--expires-in",
      "--prefill",
      "--instruction",
      "--lang",
      "--name",
      "--logo",
      "--accent",
      "--title",
      "--message",
    ])
      expect(output).toContain(flag)
  })

  it("generates a stable conversation reference when --ref is omitted", async () => {
    const { configFile } = await gatewayConfig()
    let output = ""
    let entropyCall = 0

    await expect(
      runGatewayCli(
        [
          "bun",
          "gateway",
          "invite",
          "--agent",
          "default",
          "--expires-in",
          "1h",
          "--prefill",
          "Hello",
          "--name",
          "AOS Interview",
          "--logo",
          "https://example.test/brand.png",
          "--accent",
          "#2563eb",
          "--instruction",
          "Start a fresh conversation.",
          "--lang",
          "en",
        ],
        {
          createLogger: () => captureLogs().logger,
          credentials: new CredentialValues(),
          getenv: (name) =>
            name === "HARNESS_GW_CONFIG_FILE" ? configFile : undefined,
          randomBytes: (size) => {
            entropyCall += 1
            return Buffer.alloc(size, entropyCall === 1 ? 0xab : 0xcd)
          },
          clock: () => Date.UTC(2026, 8, 15, 8),
          writeOut: (value) => {
            output += value
          },
        }
      )
    ).resolves.toBeUndefined()

    const url = new URL(output.trim())
    expect(url.origin).toBe("https://guest.example.test")
    expect(url.pathname).toBe("/")
    expect(url.search).toBe("")
    const token = new URLSearchParams(url.hash.slice(1)).get("invite")!
    const payload = JSON.parse(
      Buffer.from(token.split(".")[1]!, "base64url").toString("utf8")
    ) as Record<string, unknown>
    expect(payload).toEqual({
      v: 1,
      iss: "aos-invite",
      aud: "aos-guest",
      dep: "test-deployment",
      runtime: "hermes-main",
      iat: Date.UTC(2026, 8, 15, 8) / 1_000,
      exp: Date.UTC(2026, 8, 15, 9) / 1_000,
      agent: "default",
      ref: "q6urq6urq6urq6urq6urqw",
      firstTurn: {
        instruction: "Start a fresh conversation.",
        prefill: "Hello",
      },
      ui: {
        lang: "en",
        name: "AOS Interview",
        logoUrl: "https://example.test/brand.png",
        accent: "#2563eb",
      },
    })
  })

  it("preserves an explicit trimmed --ref, defaults to 72 hours, and needs no first-turn instruction", async () => {
    const { configFile } = await gatewayConfig()
    let output = ""

    await expect(
      runGatewayCli(
        [
          "bun",
          "gateway",
          "invite",
          "--config",
          configFile,
          "--agent",
          "default",
          "--ref",
          " returning-guest ",
        ],
        {
          createLogger: () => captureLogs().logger,
          credentials: new CredentialValues(),
          getenv: () => undefined,
          randomBytes: () => {
            throw new Error("reference randomness was read")
          },
          writeOut: (value) => {
            output += value
          },
        }
      )
    ).resolves.toBeUndefined()

    const token = new URLSearchParams(new URL(output.trim()).hash.slice(1)).get(
      "invite"
    )!
    const payload = JSON.parse(
      Buffer.from(token.split(".")[1]!, "base64url").toString("utf8")
    ) as Record<string, unknown>
    expect(payload.ref).toBe("returning-guest")
    expect(Number(payload.exp) - Number(payload.iat)).toBe(72 * 60 * 60)
    expect(payload).not.toHaveProperty("firstTurn")
  })

  it("serves the discovered configuration file when no flag is given", async () => {
    const { configHome } = await gatewayConfig()
    const start = stubbedStart()
    const logs = captureLogs()

    const lifecycle = await runGatewayCli(["bun", "harness-gw", "serve"], {
      runtimeFactory: stubbedHermesRuntime(),
      createLogger: () => logs.logger,
      credentials: new CredentialValues(),
      getenv: (name) => (name === "XDG_CONFIG_HOME" ? configHome : undefined),
      start,
      exit: vi.fn(),
    })

    expect(start).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ host: "0.0.0.0", port: 4_100 })
    )
    expect(errors(logs)).toEqual([])
    await lifecycle!.shutdown()
  })

  it("checks a configuration and its secret files without starting anything, and names a file it rejects", async () => {
    const { configFile, tokenFile, invitationKey } = await gatewayConfig()
    const start = vi.fn()
    const missing = join(tmpdir(), "harness-gw-absent", "config.yaml")
    const check = (path: string, writeOut = vi.fn()) =>
      runGatewayCli(
        ["bun", "harness-gw", "config", "check", "--config", path],
        {
          createLogger: () => captureLogs().logger,
          credentials: new CredentialValues(),
          getenv: () => undefined,
          start,
          writeOut,
        }
      )

    const writeOut = vi.fn()
    await check(configFile, writeOut)
    expect(writeOut).toHaveBeenCalledWith("configuration is valid\n")
    await expect(check(missing)).rejects.toThrow(missing)
    await writeFile(invitationKey, "not-a-key", { mode: 0o600 })
    await expect(check(configFile)).rejects.toThrow(invitationKey)
    await writeFile(invitationKey, Buffer.alloc(32, 7).toString("base64url"))
    await chmod(tokenFile, 0o644)
    await expect(check(configFile)).rejects.toThrow(tokenFile)
    expect(start).not.toHaveBeenCalled()
  })

  it("waits for the Tailscale sign-in, reading the operator listener every 2 s until the node runs", async () => {
    const { configFile } = await gatewayConfig()
    const signIn = "https://login.tailscale.com/a/0000synthetic"
    const states = [
      { state: "starting" },
      { state: "needs_login", loginUrl: signIn },
      { state: "needs_login", loginUrl: signIn },
      { state: "running", url: "https://aos.tail1234.ts.net" },
    ]
    const fetch = vi.fn<(url: string) => Promise<Response>>(async () =>
      Response.json(states.shift() ?? { state: "starting" })
    )
    const sleep = vi.fn(async () => undefined)
    const writeOut = vi.fn()

    await runGatewayCli(
      ["bun", "harness-gw", "tailscale", "login", "--config", configFile],
      {
        createLogger: () => captureLogs().logger,
        credentials: new CredentialValues(),
        getenv: () => undefined,
        fetch: fetch as unknown as typeof globalThis.fetch,
        sleep,
        writeOut,
      }
    )

    expect(fetch).toHaveBeenCalledTimes(4)
    expect(fetch.mock.calls[0]![0]).toBe(
      "http://127.0.0.1:4100/api/v1/tailscale"
    )
    expect(sleep.mock.calls).toEqual([[2_000], [2_000], [2_000]])
    const output = writeOut.mock.calls.map(([line]) => line).join("")
    expect(output.split(signIn)).toHaveLength(2)
    expect(output).toMatch(/Connected: https:\/\/aos\.tail1234\.ts\.net\n$/u)
  })

  it("fails Tailscale login where the gateway runs no node, and status where it is unreachable", async () => {
    const { configFile } = await gatewayConfig()
    const dependencies = {
      createLogger: () => captureLogs().logger,
      credentials: new CredentialValues(),
      getenv: () => undefined,
      sleep: vi.fn(async () => undefined),
      writeOut: vi.fn(),
    }
    const off = vi.fn(async () => Response.json({ state: "off" }))
    const down = vi.fn(async () => {
      throw new TypeError("connection refused")
    })

    await expect(
      runGatewayCli(
        ["bun", "harness-gw", "tailscale", "login", "--config", configFile],
        { ...dependencies, fetch: off as unknown as typeof globalThis.fetch }
      )
    ).rejects.toThrow(/tailscale block/u)
    await expect(
      runGatewayCli(
        ["bun", "harness-gw", "tailscale", "status", "--config", configFile],
        { ...dependencies, fetch: down as unknown as typeof globalThis.fetch }
      )
    ).rejects.toThrow(/unreachable at http:\/\/127\.0\.0\.1:4100/u)
    expect(dependencies.sleep).not.toHaveBeenCalled()
  })

  it("requires an explicit configuration file to mint an invitation", async () => {
    await expect(
      runGatewayCli(["bun", "harness-gw", "invite", "--agent", "default"], {
        createLogger: () => captureLogs().logger,
        credentials: new CredentialValues(),
        getenv: () => undefined,
      })
    ).rejects.toThrow(/--config/u)
  })

  it("reports a start failure an operator can act on", async () => {
    const start = vi.fn()
    const missing = join(tmpdir(), "harness-gw-absent", "config.yaml")

    const failure = await runGatewayCli(
      ["bun", "harness-gw", "serve", "--config", missing],
      {
        createLogger: () => captureLogs().logger,
        credentials: new CredentialValues(),
        getenv: () => undefined,
        start,
      }
    ).catch((error: unknown) => error)

    expect(start).not.toHaveBeenCalled()
    expect(redactForLog(failure)).toEqual({
      name: "GatewayConfigurationError",
      message: expect.stringContaining(missing),
    })
  })
})

describe("process handlers", () => {
  it("unhandledRejection logs one warn line and does not exit", () => {
    const logs = captureLogs()
    const exit = vi.fn()
    const handlers = new Map<string, (arg: unknown) => void>()
    const fakeProcess = {
      on(event: string, handler: (arg: unknown) => void) {
        handlers.set(event, handler)
      },
      exit,
    }

    installProcessHandlers(logs.logger, fakeProcess)

    const reason = new Error("something went wrong")
    handlers.get("unhandledRejection")!(reason)

    expect(exit).not.toHaveBeenCalled()
    const warns = logs.records().filter(({ level }) => level === "warn")
    expect(warns).toHaveLength(1)
    expect(warns[0]!.message).toBe("gateway.unhandled_rejection")
    expect(warns[0]!.fields.err).toMatchObject({
      message: "something went wrong",
    })
  })

  it("uncaughtException logs one error line and exits 1", () => {
    const logs = captureLogs()
    const exit = vi.fn()
    const handlers = new Map<string, (arg: unknown) => void>()
    const fakeProcess = {
      on(event: string, handler: (arg: unknown) => void) {
        handlers.set(event, handler)
      },
      exit,
    }

    installProcessHandlers(logs.logger, fakeProcess)

    const error = new Error("fatal error")
    handlers.get("uncaughtException")!(error)

    expect(exit).toHaveBeenCalledExactlyOnceWith(1)
    const errorLines = logs.records().filter(({ level }) => level === "error")
    expect(errorLines).toHaveLength(1)
    expect(errorLines[0]!.message).toBe("gateway.uncaught_exception")
    expect(errorLines[0]!.fields.err).toMatchObject({ message: "fatal error" })
  })
})
