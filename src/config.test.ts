import { generateKeyPairSync } from "node:crypto"
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parse } from "yaml"
import { afterEach, describe, expect, it } from "vitest"

import { mcpAppStableOriginKey } from "../protocol/node"
import {
  isHttpsOrLoopback,
  listenerOrigins,
  parseGatewayConfig,
} from "./config"
import {
  readSecretFile,
  readSecretKeyFile,
  readSecretP256KeyFile,
} from "./secrets"
import { appFileSettings } from "./routes/app-files"

const temporaryDirectories: string[] = []

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true }))
  )
})

function validConfig(tokenFile = "/run/secrets/hermes-token") {
  return {
    version: 1 as const,
    deploymentId: "production-a",
    listen: { host: "127.0.0.1" as const, port: 4100 },
    publicOrigin: "https://aos.example.test",
    runtime: {
      id: "hermes-main",
      kind: "hermes" as const,
      baseUrl: "http://127.0.0.1:9119",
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
    log: { level: "info" as const },
    shutdownGraceMs: 5_000,
  }
}

/** The push block the deployment examples ship, paths only. */
function validPush() {
  return {
    stateDir: "/var/lib/harness-gw/push",
    vapid: {
      subject: "mailto:ops@example.com",
      privateKeyFile: "/run/secrets/vapid-private-key",
    },
  }
}

/** An APNs block with synthetic Apple ids, paths only. */
function validApns() {
  return {
    privateKeyFile: "/run/secrets/apns-key.p8",
    keyId: "KEY0000001",
    teamId: "TEAM000001",
    topic: "com.example.app",
  }
}

/** The tailscale block the docs show: the operator listener on the tailnet. */
function validTailscale() {
  return {
    hostname: "aos",
    stateDir: "/var/lib/harness-gw/tailscale",
    authKeyFile: "/run/secrets/tailscale-auth-key",
    operatorCapability: "example.com/cap/aos-operator",
    operator: { mode: "serve", web: "http://web:4200" },
    guest: { mode: "off" },
  }
}

describe("gateway configuration and secret boundary", () => {
  it("accepts the minimal server-token-only V1 configuration, turning native media into Artifacts and leaving one-shot runs unlisted unless told otherwise", () => {
    const config = validConfig()
    const parsed = {
      ...config,
      runtime: {
        ...config.runtime,
        mediaArtifacts: true,
        listOneshotSessions: false,
      },
    }
    expect(parseGatewayConfig(config)).toEqual(parsed)
    expect(parseGatewayConfig({ ...config, log: {} })).toEqual(parsed)
    const off = {
      ...config,
      runtime: {
        ...config.runtime,
        mediaArtifacts: false,
        listOneshotSessions: true,
      },
    }
    expect(parseGatewayConfig(off)).toEqual(off)
  })

  it("accepts the exact private OpenCode runtime configuration", () => {
    const input = {
      ...validConfig(),
      runtime: {
        id: "opencode-main",
        kind: "opencode" as const,
        baseUrl: "http://127.0.0.1:4096/",
        directory: "/workspace",
        username: "opencode",
        passwordFile: "/run/secrets/opencode-password",
      },
    }

    expect(parseGatewayConfig(input).runtime).toEqual({
      ...input.runtime,
      baseUrl: "http://127.0.0.1:4096",
      mediaArtifacts: true,
    })
  })

  it("accepts the exact private OpenClaw runtime configuration", () => {
    const input = {
      ...validConfig(),
      runtime: {
        id: "openclaw-main",
        kind: "openclaw" as const,
        baseUrl: "wss://gateway.example.test/",
        deviceIdentityFile: "/run/secrets/openclaw-device",
        deviceTokenFile: "/run/secrets/openclaw-token",
      },
    }

    expect(parseGatewayConfig(input).runtime).toEqual({
      ...input.runtime,
      baseUrl: "wss://gateway.example.test",
      mediaArtifacts: true,
    })
  })

  it("rejects unsafe OpenCode and OpenClaw runtime configuration", () => {
    for (const runtime of [
      {
        id: "opencode-main",
        kind: "opencode",
        baseUrl: "http://secret@example.test",
        directory: "relative",
        username: "operator:admin",
        passwordFile: "password",
      },
      {
        id: "openclaw-main",
        kind: "openclaw",
        baseUrl: "https://gateway.example.test",
        deviceIdentityFile: "device.json",
        deviceTokenFile: "/run/secrets/openclaw-token",
      },
      {
        id: "openclaw-main",
        kind: "openclaw",
        baseUrl: "wss://token@gateway.example.test",
        deviceIdentityFile: "/run/secrets/openclaw-device",
        deviceTokenFile: "/run/secrets/openclaw-token",
      },
      {
        id: "openclaw-main",
        kind: "openclaw",
        baseUrl: "wss://gateway.example.test/?token=synthetic",
        deviceIdentityFile: "/run/secrets/openclaw-device",
        deviceTokenFile: "/run/secrets/openclaw-token",
      },
    ])
      expect(() => parseGatewayConfig({ ...validConfig(), runtime })).toThrow(
        "Invalid gateway configuration"
      )
  })

  it("rejects legacy operator, OIDC, and Hermes browser-broker fields", () => {
    for (const legacy of [
      { operator: { issuer: "https://identity.example.test" } },
      { hermes: { auth: { mode: "browser-broker" } } },
      { runtimeAuth: { callbackUrl: "https://aos.example.test/callback" } },
    ])
      expect(() => parseGatewayConfig({ ...validConfig(), ...legacy })).toThrow(
        "Invalid gateway configuration"
      )
  })

  it("rejects wildcard listeners, inline secrets, and unknown fields", () => {
    for (const candidate of [
      { ...validConfig(), listen: { host: "0.0.0.0", port: 4100 } },
      {
        ...validConfig(),
        runtime: { ...validConfig().runtime, token: "secret" },
      },
      { ...validConfig(), extra: true },
    ])
      expect(() => parseGatewayConfig(candidate)).toThrow(
        "Invalid gateway configuration"
      )
  })

  it("accepts a guest listener without a second runtime or token", () => {
    const configured = parseGatewayConfig({
      ...validConfig(),
      guest: {
        listen: { host: "127.0.0.1", port: 4101 },
        publicOrigin: "https://guest.example.test",
        invitations: {
          keys: [{ id: "guest", secretFile: "/run/secrets/guest-key" }],
          clockSkewSeconds: 0,
        },
      },
    })
    expect(configured.guest).toEqual({
      listen: { host: "127.0.0.1", port: 4101 },
      publicOrigin: "https://guest.example.test",
      invitations: {
        keys: [{ id: "guest", secretFile: "/run/secrets/guest-key" }],
        clockSkewSeconds: 0,
      },
      appServers: ["aos-ui"],
    })
  })

  it("requires distinct operator and guest origins and listeners", () => {
    for (const guest of [
      {
        listen: { host: "127.0.0.1", port: 4101 },
        publicOrigin: "https://aos.example.test",
      },
      {
        listen: { host: "127.0.0.1", port: 4100 },
        publicOrigin: "https://guest.example.test",
      },
    ])
      expect(() =>
        parseGatewayConfig({
          ...validConfig(),
          guest: {
            ...guest,
            invitations: {
              keys: [{ id: "guest", secretFile: "/run/secrets/guest-key" }],
              clockSkewSeconds: 0,
            },
          },
        })
      ).toThrow("Invalid gateway configuration")
  })

  const guestOn = (allowedOrigins?: string[]) => ({
    listen: { host: "127.0.0.1", port: 4101 },
    publicOrigin: "https://guest.example.test",
    ...(allowedOrigins ? { allowedOrigins } : {}),
    invitations: {
      keys: [{ id: "guest", secretFile: "/run/secrets/guest-key" }],
      clockSkewSeconds: 0,
    },
  })

  it("lists exact extra origins per listener, each defaulting to its public origin", () => {
    const config = parseGatewayConfig({
      ...validConfig(),
      allowedOrigins: ["https://aos.example.test", "https://app.example.test"],
      guest: guestOn(),
    })
    expect(listenerOrigins(config)).toEqual([
      "https://aos.example.test",
      "https://app.example.test",
    ])
    expect(listenerOrigins(config.guest!)).toEqual([
      "https://guest.example.test",
    ])
  })

  it.each([
    ["a wildcard", { allowedOrigins: ["*"] }],
    ["the opaque origin", { allowedOrigins: ["null"] }],
    ["a path", { allowedOrigins: ["https://aos.example.test/app"] }],
    [
      "an origin both listeners list",
      { guest: guestOn(["https://aos.example.test"]) },
    ],
  ])("rejects %s as an allowed origin", (_name, override) => {
    expect(() =>
      parseGatewayConfig({ ...validConfig(), guest: guestOn(), ...override })
    ).toThrow("Invalid gateway configuration")
  })

  it("accepts plain HTTP only for exact loopback application origins", () => {
    expect(
      parseGatewayConfig({
        ...validConfig(),
        publicOrigin: "http://127.0.0.1:3000",
      }).publicOrigin
    ).toBe("http://127.0.0.1:3000")
    expect(
      parseGatewayConfig({
        ...validConfig(),
        publicOrigin: "http://localhost:3000",
      }).publicOrigin
    ).toBe("http://localhost:3000")
    expect(() =>
      parseGatewayConfig({
        ...validConfig(),
        publicOrigin: "http://192.168.1.4:3000",
      })
    ).toThrow("Invalid gateway configuration")
  })

  it("accepts an optional push deployment through either transport or both, and a deployment without one", () => {
    const { stateDir, vapid } = validPush()
    for (const push of [
      validPush(),
      { stateDir, apns: validApns() },
      { stateDir, vapid, apns: validApns() },
    ])
      expect(parseGatewayConfig({ ...validConfig(), push }).push).toEqual(push)
    expect(parseGatewayConfig(validConfig()).push).toBeUndefined()
  })

  it("rejects push state outside an absolute path, an insecure subject, configured key material, and a malformed APNs identity", () => {
    for (const push of [
      { ...validPush(), stateDir: "var/lib/aos-ui/push" },
      {
        ...validPush(),
        vapid: { ...validPush().vapid, subject: "http://ops.example.test" },
      },
      {
        ...validPush(),
        vapid: { ...validPush().vapid, privateKeyFile: "vapid-private-key" },
      },
      {
        ...validPush(),
        vapid: { ...validPush().vapid, publicKey: "A".repeat(87) },
      },
      { ...validPush(), publicKey: "A".repeat(87) },
      { ...validPush(), extra: true },
      // Somewhere to keep devices, and no transport to reach them.
      { stateDir: validPush().stateDir },
      { ...validPush(), apns: { ...validApns(), privateKeyFile: "apns.p8" } },
      { ...validPush(), apns: { ...validApns(), keyId: "key0000001" } },
      { ...validPush(), apns: { ...validApns(), teamId: "TEAM00001" } },
      { ...validPush(), apns: { ...validApns(), topic: "app" } },
      { ...validPush(), apns: { ...validApns(), topic: "com.example\napp" } },
      { ...validPush(), apns: { ...validApns(), privateKey: "-----BEGIN" } },
    ])
      expect(() => parseGatewayConfig({ ...validConfig(), push })).toThrow(
        "Invalid gateway configuration"
      )
  })

  it("accepts a tailscale block, its hostname optional and each listener off unless named", () => {
    const parsed = parseGatewayConfig({
      ...validConfig(),
      tailscale: validTailscale(),
    }).tailscale
    expect(parsed).toEqual(validTailscale())
    const bare: Partial<ReturnType<typeof validTailscale>> = validTailscale()
    delete bare.hostname
    delete bare.operatorCapability
    delete bare.operator
    delete bare.guest
    const parsedBare = parseGatewayConfig({
      ...validConfig(),
      tailscale: bare,
    }).tailscale
    expect(parsedBare).toMatchObject({
      operator: { mode: "off" },
      guest: { mode: "off" },
    })
    expect(parsedBare).not.toHaveProperty("hostname")
    expect(parsedBare).not.toHaveProperty("operatorCapability")
  })

  it.each([
    [
      "an unknown mode",
      { operator: { mode: "public", web: "http://web:4200" } },
    ],
    ["a capability without a domain", { operatorCapability: "aos-operator" }],
    ["a capability without a path", { operatorCapability: "example.com" }],
    [
      "a capability with a space",
      { operatorCapability: "example.com/cap/aos operator" },
    ],
    ["a relative state directory", { stateDir: "var/lib/tailscale" }],
    ["a relative auth key file", { authKeyFile: "tailscale-auth-key" }],
    ["a hostname that is no DNS label", { hostname: "aos.example" }],
    [
      "a tailnet listener without its web app",
      { operator: { mode: "funnel" } },
    ],
    [
      "a guest tailnet path without the guest listener",
      { guest: { mode: "serve", web: "http://web:4201" } },
    ],
    ["an auth key by value", { authKey: "synthetic-not-a-key" }],
  ])("refuses a tailscale block with %s", (_case, change) => {
    expect(() =>
      parseGatewayConfig({
        ...validConfig(),
        tailscale: { ...validTailscale(), ...change },
      })
    ).toThrow("Invalid gateway configuration")
  })

  it("requires coherent execution limits", () => {
    expect(() =>
      parseGatewayConfig({
        ...validConfig(),
        limits: { ...validConfig().limits, guestActiveExecutions: 257 },
      })
    ).toThrow("Invalid gateway configuration")
  })

  it("reads a bounded owner-only secret and trims its trailing newline", async () => {
    const directory = await mkdtemp(join(tmpdir(), "aos-secret-"))
    temporaryDirectories.push(directory)
    const file = join(directory, "token")
    await writeFile(file, "hermes-token\n", { mode: 0o600 })
    expect(await readSecretFile(file)).toBe("hermes-token")
  })

  it("rejects a secret file readable by group or other users", async () => {
    const directory = await mkdtemp(join(tmpdir(), "aos-secret-"))
    temporaryDirectories.push(directory)
    const file = join(directory, "token")
    await writeFile(file, "hermes-token", { mode: 0o600 })
    await chmod(file, 0o644)
    await expect(readSecretFile(file)).rejects.toThrow(
      "Secret file permissions are too broad"
    )
  })

  it("reads one P-256 PEM key, as an APNs `.p8` holds it, and names only the file for any other", async () => {
    const directory = await mkdtemp(join(tmpdir(), "aos-secret-pem-"))
    temporaryDirectories.push(directory)
    const write = async (name: string, contents: string) => {
      const file = join(directory, name)
      await writeFile(file, contents, { mode: 0o600 })
      return file
    }
    const pem = (curve: string) =>
      generateKeyPairSync("ec", { namedCurve: curve })
        .privateKey.export({ type: "pkcs8", format: "pem" })
        .toString()
    const p256 = await write("p256.p8", pem("prime256v1"))

    const { key } = await readSecretP256KeyFile(p256)

    expect(key.asymmetricKeyDetails?.namedCurve).toBe("prime256v1")
    for (const [name, contents] of [
      ["p384.p8", pem("secp384r1")],
      ["text.p8", "not a key"],
    ] as const) {
      const file = await write(name, contents)
      const refusal = await readSecretP256KeyFile(file).catch(
        (error: Error) => error.message
      )
      expect(refusal).toBe(`Invalid secret key file: ${file}`)
    }
  })

  it("decodes only canonical 32-byte base64url key files", async () => {
    const directory = await mkdtemp(join(tmpdir(), "aos-secret-key-"))
    temporaryDirectories.push(directory)
    const valid = join(directory, "valid")
    const invalid = join(directory, "invalid")
    await writeFile(valid, `${Buffer.alloc(32, 7).toString("base64url")}\n`, {
      mode: 0o600,
    })
    await writeFile(invalid, Buffer.alloc(31, 7).toString("base64url"), {
      mode: 0o600,
    })
    await expect(readSecretKeyFile(valid)).resolves.toEqual(
      new Uint8Array(Buffer.alloc(32, 7))
    )
    await expect(readSecretKeyFile(invalid)).rejects.toThrow(
      "Invalid secret key file"
    )
  })
})

describe("voice configuration", () => {
  function validTranscription() {
    return {
      provider: "openai-compatible" as const,
      baseUrl: "https://stt.example.test/v1",
      apiKeyFile: "/run/secrets/voice-stt-key",
      model: "whisper-1",
    }
  }

  function validSpeech() {
    return {
      provider: "openai-compatible" as const,
      baseUrl: "https://tts.example.test/v1",
      apiKeyFile: "/run/secrets/voice-tts-key",
      model: "tts-1",
      voice: "alloy",
    }
  }

  it("accepts a full voice block and applies defaults for mode, format, and timeoutMs", () => {
    const input = {
      ...validConfig(),
      voice: {
        transcription: validTranscription(),
        speech: { ...validSpeech(), mode: "override" as const },
      },
    }
    const parsed = parseGatewayConfig(input)
    expect(parsed.voice?.transcription).toMatchObject({
      ...validTranscription(),
      mode: "fallback",
      timeoutMs: 60_000,
    })
    expect(parsed.voice?.speech).toMatchObject({
      ...validSpeech(),
      mode: "override",
      format: "mp3",
      timeoutMs: 60_000,
    })
  })

  it.each([
    ["transcription", "speech", validTranscription(), "whisper-1"],
    ["speech", "transcription", validSpeech(), "tts-1"],
  ] as const)(
    "accepts a voice block with only %s",
    (present, absent, child, model) => {
      const parsed = parseGatewayConfig({
        ...validConfig(),
        voice: { [present]: child },
      })
      expect(parsed.voice?.[present]?.model).toBe(model)
      expect(parsed.voice?.[absent]).toBeUndefined()
    }
  )

  it.each([
    ["an empty voice block", {}],
    [
      "an unknown provider",
      { transcription: { ...validTranscription(), provider: "azure" } },
    ],
    [
      "an unknown key inside a voice child",
      { transcription: { ...validTranscription(), extra: true } },
    ],
    [
      "a relative apiKeyFile",
      {
        transcription: { ...validTranscription(), apiKeyFile: "relative/path" },
      },
    ],
    [
      "speech without the speaker voice field",
      {
        speech: {
          provider: "openai-compatible",
          baseUrl: "https://tts.example.test/v1",
          model: "tts-1",
        },
      },
    ],
    [
      "timeoutMs below minimum",
      { transcription: { ...validTranscription(), timeoutMs: 500 } },
    ],
  ])("rejects %s", (_case, voice) => {
    expect(() => parseGatewayConfig({ ...validConfig(), voice })).toThrow(
      "Invalid gateway configuration"
    )
  })

  it("validates language: rejects 'english', accepts 'he' and 'en-US'", () => {
    expect(() =>
      parseGatewayConfig({
        ...validConfig(),
        voice: {
          transcription: { ...validTranscription(), language: "english" },
        },
      })
    ).toThrow("Invalid gateway configuration")
    for (const language of ["he", "en-US"]) {
      expect(
        parseGatewayConfig({
          ...validConfig(),
          voice: {
            transcription: { ...validTranscription(), language },
          },
        }).voice?.transcription?.language
      ).toBe(language)
    }
  })

  it("enforces HTTPS or loopback when apiKeyFile is set", () => {
    // http non-loopback with key → rejected
    expect(() =>
      parseGatewayConfig({
        ...validConfig(),
        voice: {
          transcription: {
            ...validTranscription(),
            baseUrl: "http://stt.example.test/v1",
          },
        },
      })
    ).toThrow("Invalid gateway configuration")

    // http loopback with key → accepted
    expect(
      parseGatewayConfig({
        ...validConfig(),
        voice: {
          transcription: {
            ...validTranscription(),
            baseUrl: "http://127.0.0.1:8000/v1",
          },
        },
      }).voice?.transcription?.model
    ).toBe("whisper-1")

    // http non-loopback without key → accepted
    expect(
      parseGatewayConfig({
        ...validConfig(),
        voice: {
          transcription: {
            provider: "openai-compatible" as const,
            baseUrl: "http://stt.example.test/v1",
            model: "whisper-1",
          },
        },
      }).voice?.transcription?.model
    ).toBe("whisper-1")
  })
})

describe("isHttpsOrLoopback", () => {
  it("accepts HTTPS and loopback HTTP URLs", () => {
    expect(isHttpsOrLoopback(new URL("https://example.test"))).toBe(true)
    expect(isHttpsOrLoopback(new URL("http://127.0.0.1:3000"))).toBe(true)
    expect(isHttpsOrLoopback(new URL("http://localhost:3000"))).toBe(true)
    expect(isHttpsOrLoopback(new URL("http://[::1]:3000"))).toBe(true)
  })

  it("rejects non-loopback HTTP URLs", () => {
    expect(isHttpsOrLoopback(new URL("http://example.test"))).toBe(false)
    expect(isHttpsOrLoopback(new URL("http://192.168.1.4:3000"))).toBe(false)
  })
})

describe("MCP Apps fallback credentials", () => {
  const withHeaders = (headers: Record<string, unknown>) => ({
    ...validConfig(),
    mcpApps: { fallback: { servers: { weather: { headers } } } },
  })

  it("accepts a header whose value lives in an absolute file", () => {
    const parsed = parseGatewayConfig(
      withHeaders({ Authorization: { file: "/run/secrets/weather-mcp" } })
    )
    expect(parsed.mcpApps?.fallback?.servers.weather?.headers).toEqual({
      Authorization: { file: "/run/secrets/weather-mcp" },
    })
  })

  it("rejects a relative file, an inline value, and a header name that is not a token", () => {
    for (const headers of [
      { Authorization: { file: "secrets/weather-mcp" } },
      { Authorization: "Bearer inline" },
      { "Bad Header": { file: "/run/secrets/weather-mcp" } },
    ])
      expect(() => parseGatewayConfig(withHeaders(headers))).toThrow(
        "Invalid gateway configuration"
      )
  })
  const withServer = (server: Record<string, unknown>) => ({
    ...validConfig(),
    mcpApps: { fallback: { servers: { "aos-ui": server } } },
  })
  const header = { Authorization: { file: "/run/secrets/aos-ui-mcp" } }

  it("accepts a URL override alone, including a plain-HTTP Compose service", () => {
    const parsed = parseGatewayConfig(
      withServer({ url: "http://tools-mcp:4110/mcp" })
    )
    expect(parsed.mcpApps?.fallback?.servers["aos-ui"]).toEqual({
      url: "http://tools-mcp:4110/mcp",
    })
  })

  it("keys a stable origin to an override written with a trailing slash as to its canonical form", () => {
    const url = parseGatewayConfig(
      withServer({ url: "http://tools-mcp:4110/mcp/" })
    ).mcpApps?.fallback?.servers["aos-ui"]?.url

    expect(url).toBe("http://tools-mcp:4110/mcp")
    // The key of `http://tools-mcp:4110/mcp`.
    expect(mcpAppStableOriginKey(url ?? "")).toBe(
      "5c25e9af9fca8071e322bd227eaaa176"
    )
  })

  it("accepts a URL override with headers over HTTPS or loopback", () => {
    for (const url of [
      "https://tools.example.test/mcp",
      "http://127.0.0.1:4110/mcp",
    ])
      expect(
        parseGatewayConfig(withServer({ url, headers: header })).mcpApps
          ?.fallback?.servers["aos-ui"]
      ).toEqual({ url, headers: header })
  })

  it("rejects a non-HTTP URL, headers over non-loopback HTTP, and an empty entry", () => {
    for (const server of [
      { url: "ws://tools-mcp:4110/mcp" },
      { url: "file:///run/mcp" },
      { url: "http://tools-mcp:4110/mcp", headers: header },
      {},
    ])
      expect(() => parseGatewayConfig(withServer(server))).toThrow(
        "Invalid gateway configuration"
      )
  })
})

describe("MCP App files", () => {
  const withFolder = (folder: string) => ({
    ...validConfig(),
    mcpApps: { files: { guest: { allow: [folder], deny: [folder] } } },
  })

  it("rejects a relative or home-relative folder", () => {
    expect(
      parseGatewayConfig(withFolder("/srv/shared")).mcpApps?.files?.guest
    ).toEqual({ allow: ["/srv/shared"], deny: ["/srv/shared"] })
    for (const folder of ["srv/shared", "~/shared"])
      expect(() => parseGatewayConfig(withFolder(folder))).toThrow(
        "Invalid gateway configuration"
      )
  })
})

describe("the Artifact viewer", () => {
  const withViewer = (viewer: unknown) => ({
    ...validConfig(),
    mcpApps: { files: { viewer } },
  })

  it("defaults to aos-ui's artifact view and takes another server's ui:// resource", () => {
    expect(appFileSettings(undefined).viewer).toEqual({
      server: "aos-ui",
      resource: "ui://aos-ui/artifact",
    })
    const viewer = { server: "files", resource: "ui://files/viewer" }
    expect(
      parseGatewayConfig(withViewer(viewer)).mcpApps?.files?.viewer
    ).toEqual(viewer)
  })

  it.each([
    ["a relative resource", { server: "aos-ui", resource: "artifact" }],
    ["a non-ui resource", { server: "aos-ui", resource: "https://x.test/v" }],
    ["no server", { server: "", resource: "ui://aos-ui/artifact" }],
    ["no resource", { server: "aos-ui" }],
  ])("rejects %s", (_, viewer) => {
    expect(() => parseGatewayConfig(withViewer(viewer))).toThrow(
      "Invalid gateway configuration"
    )
  })
})

describe("the shipped examples", () => {
  /** The secret files each example names; a client's Compose mounts them here. */
  it.each([
    [
      "config.hermes.example.yaml",
      ["/run/secrets/hermes-token", "/run/secrets/guest-invite-signing-key"],
    ],
    [
      "config.openclaw.example.yaml",
      [
        "/run/secrets/openclaw-device-identity",
        "/run/secrets/openclaw-device-token",
        "/run/secrets/guest-invite-signing-key",
      ],
    ],
    [
      "config.opencode.example.yaml",
      [
        "/run/secrets/opencode-password",
        "/run/secrets/guest-invite-signing-key",
      ],
    ],
  ])(
    "ships %s as a loadable configuration without push, reading its secrets from the mounted files",
    async (filename, secretFiles) => {
      const example: unknown = parse(
        await readFile(
          join(import.meta.dirname, "../examples", filename),
          "utf8"
        )
      )
      const config = parseGatewayConfig(example)
      expect(config.push).toBeUndefined()
      const named = JSON.stringify(config).match(/"\/run\/secrets\/[^"]+"/gu)
      expect(named?.map((path) => JSON.parse(path) as string)).toEqual(
        secretFiles
      )
    }
  )
})
