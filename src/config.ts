import { isAbsolute } from "node:path"
import { z } from "zod"

import { canonicalUrl } from "../protocol/node"
import { isUiResourceUri } from "./mcp-apps/policy"

/** The gateway log's levels, quietest last; `info` is the default. */
export const GATEWAY_LOG_LEVELS = ["debug", "info", "warn", "error"] as const
export type GatewayLogLevel = (typeof GATEWAY_LOG_LEVELS)[number]

const AbsoluteSecretFileSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => isAbsolute(value) && !value.includes("\0"))

const AbsoluteDirectorySchema = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => isAbsolute(value) && !value.includes("\0"))

const HttpUrlSchema = z
  .string()
  .max(2048)
  .transform((value, context) => {
    try {
      const url = new URL(value)
      if (
        !["http:", "https:"].includes(url.protocol) ||
        url.username ||
        url.password ||
        url.search ||
        url.hash
      ) {
        context.addIssue({ code: "custom", message: "Invalid URL" })
        return z.NEVER
      }
      return canonicalUrl(url)
    } catch {
      context.addIssue({ code: "custom", message: "Invalid URL" })
      return z.NEVER
    }
  })

export function isHttpsOrLoopback(url: URL): boolean {
  return (
    url.protocol === "https:" ||
    (url.protocol === "http:" &&
      ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname))
  )
}

const PublicOriginSchema = HttpUrlSchema.refine((value) => {
  const url = new URL(value)
  return value === url.origin && isHttpsOrLoopback(url)
})

/** Exact origins only: never `*`, `null`, or a URL with a path. */
const AllowedOriginsSchema = z.array(PublicOriginSchema).min(1).max(16)

/** The browser origins a listener serves: its public origin unless listed. */
export function listenerOrigins(listener: {
  publicOrigin: string
  allowedOrigins?: readonly string[] | undefined
}): readonly string[] {
  return listener.allowedOrigins ?? [listener.publicOrigin]
}

const WebSocketUrlSchema = z
  .string()
  .max(2048)
  .transform((value, context) => {
    try {
      const url = new URL(value)
      if (
        !["ws:", "wss:"].includes(url.protocol) ||
        url.username ||
        url.password ||
        url.search ||
        url.hash
      ) {
        context.addIssue({ code: "custom", message: "Invalid URL" })
        return z.NEVER
      }
      return canonicalUrl(url)
    } catch {
      context.addIssue({ code: "custom", message: "Invalid URL" })
      return z.NEVER
    }
  })

/** VAPID `sub`: the contact a push service can reach an operator at. */
const VapidSubjectSchema = z
  .string()
  .min(1)
  .max(2048)
  .refine((value) => {
    try {
      return ["mailto:", "https:"].includes(new URL(value).protocol)
    } catch {
      return false
    }
  })

/** An Apple key or team id: ten uppercase letters and digits. */
const AppleIdSchema = z.string().regex(/^[A-Z0-9]{10}$/u)

/**
 * Optional push deployment: where devices are kept, and at least one
 * transport to reach them. Web Push signs with a VAPID identity whose public
 * key is derived from the private one on startup rather than configured, so
 * the two halves cannot disagree. APNs signs with an Apple token-signing key,
 * a `.p8` file, for the one app `topic` names, its bundle id.
 */
const PushSchema = z
  .strictObject({
    stateDir: AbsoluteDirectorySchema,
    vapid: z
      .strictObject({
        subject: VapidSubjectSchema,
        privateKeyFile: AbsoluteSecretFileSchema,
      })
      .optional(),
    apns: z
      .strictObject({
        privateKeyFile: AbsoluteSecretFileSchema,
        keyId: AppleIdSchema,
        teamId: AppleIdSchema,
        topic: z
          .string()
          .max(155)
          .regex(/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/u),
      })
      .optional(),
  })
  .refine((push) => push.vapid !== undefined || push.apns !== undefined, {
    message: "At least one of vapid or apns must be present",
  })

/**
 * How a listener reaches the tailnet: not at all, through Tailscale Serve to
 * the tailnet alone, or through Funnel to the public internet as well.
 */
export const TAILNET_MODES = ["off", "serve", "funnel"] as const
export type TailnetMode = (typeof TAILNET_MODES)[number]

/**
 * One listener's tailnet path: its mode and the web app Serve sends every
 * path outside the API to.
 */
const TailnetListenerSchema = z.strictObject({
  mode: z.enum(TAILNET_MODES).default("off"),
  web: HttpUrlSchema.optional(),
})

/**
 * The embedded Tailscale node: its name on the tailnet (absent, the machine's
 * hostname with `-harness-gw`, `src/tailscale/node-name.ts`), its state, the auth
 * key it may first sign in with, the app capability that makes a login an
 * operator (a grant's `domain/path` name; absent, every tailnet login that
 * reaches the node is one), and each listener's tailnet path.
 */
const TailscaleSchema = z
  .strictObject({
    hostname: z
      .string()
      .regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u)
      .optional(),
    stateDir: AbsoluteDirectorySchema,
    authKeyFile: AbsoluteSecretFileSchema.optional(),
    operatorCapability: z
      .string()
      .max(256)
      .regex(/^[a-z0-9-]+(?:\.[a-z0-9-]+)+\/[A-Za-z0-9._~/-]+$/u)
      .optional(),
    operator: TailnetListenerSchema.default({ mode: "off" }),
    guest: TailnetListenerSchema.default({ mode: "off" }),
  })
  .superRefine((tailscale, context) => {
    // The MCP App sandbox is served from the operator's web app whenever any
    // listener is on the tailnet.
    const onTailnet =
      tailscale.operator.mode !== "off" || tailscale.guest.mode !== "off"
    if (onTailnet && tailscale.operator.web === undefined)
      context.addIssue({
        code: "custom",
        path: ["operator", "web"],
        message: "operator.web is required when a listener is on the tailnet",
      })
    if (tailscale.guest.mode !== "off" && tailscale.guest.web === undefined)
      context.addIssue({
        code: "custom",
        path: ["guest", "web"],
        message:
          "guest.web is required when the guest listener is on the tailnet",
      })
  })

const ListenerSchema = z.union([
  z.strictObject({
    host: z.enum(["127.0.0.1", "::1"]),
    port: z.number().int().min(1).max(65535),
  }),
  z.strictObject({
    host: z.enum(["0.0.0.0", "::"]),
    port: z.number().int().min(1).max(65535),
    exposure: z.literal("private-container"),
  }),
])

const SecretKeySchema = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,32}$/u),
  secretFile: AbsoluteSecretFileSchema,
})

const UniqueSecretKeysSchema = z
  .array(SecretKeySchema)
  .min(1)
  .max(3)
  .refine((keys) => new Set(keys.map(({ id }) => id)).size === keys.length)

const LimitsSchema = z.strictObject({
  activeExecutions: z.number().int().min(1).max(4096),
  guestActiveExecutions: z.number().int().min(1).max(4096),
  operatorEventPeers: z.number().int().min(1).max(4096),
  subscriberEvents: z.number().int().min(1).max(16_384),
  subscriberBytes: z
    .number()
    .int()
    .min(1_024)
    .max(64 * 1024 * 1024),
})

const RuntimeIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u)

/** Fields every runtime kind shares. */
const RuntimeFields = {
  id: RuntimeIdSchema,
  /**
   * Whether the media a runtime's Agent delivers natively (a Hermes `MEDIA:`
   * line or TTS receipt, an OpenClaw media block) becomes an Artifact record.
   * Off, none does, and a `MEDIA:` line stays in the text as written. Images
   * the operator uploads are aos-ui's own attachments and stay either way.
   */
  mediaArtifacts: z.boolean().default(true),
}

const RuntimeSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    ...RuntimeFields,
    kind: z.literal("hermes"),
    baseUrl: HttpUrlSchema,
    tokenFile: AbsoluteSecretFileSchema,
    sessionIdleMs: z.number().int().min(1_000).max(86_400_000),
    /**
     * Whether a finite one-shot run (`hermes chat --oneshot`, `-q`, `-z`)
     * is listed and found by search. Hermes stores each as a Session of
     * source `oneshot`, gives it no title, and keeps it out of its own
     * pickers; off, so does the gateway. A one-shot Session still opens by id.
     */
    listOneshotSessions: z.boolean().default(false),
  }),
  z.strictObject({
    ...RuntimeFields,
    kind: z.literal("opencode"),
    baseUrl: HttpUrlSchema,
    directory: AbsoluteDirectorySchema,
    username: z
      .string()
      .min(1)
      .max(255)
      .refine(
        (value) =>
          !value.includes(":") &&
          [...value].every((character) => {
            const code = character.charCodeAt(0)
            return code >= 32 && code !== 127
          })
      ),
    passwordFile: AbsoluteSecretFileSchema,
  }),
  z.strictObject({
    ...RuntimeFields,
    kind: z.literal("acp"),
    /** The Kubernetes namespace whose labelled Sandboxes are the Agents. */
    namespace: z.string().regex(/^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/u),
    /** The folder every Agent's Sessions run in, inside its sandbox. */
    folder: AbsoluteDirectorySchema,
    /** The ACP agent program each sandbox runs, with its arguments. */
    command: z
      .array(z.string().min(1).max(4096))
      .min(1)
      .max(64)
      .default(["claude-agent-acp"]),
    /**
     * The SandboxTemplate in `namespace` that the create-Agent tool copies
     * for each new Agent. Without it, Sessions get no create-Agent tool.
     */
    template: z
      .string()
      .regex(/^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/u)
      .optional(),
    /** Each sandbox's process service, which starts the agent program. */
    sandboxd: z.strictObject({
      port: z.number().int().min(1).max(65_535).default(9090),
      /** sandboxd's file service, which writes starting files and attachments. */
      filesPort: z.number().int().min(1).max(65_535).default(8080),
      tokenFile: AbsoluteSecretFileSchema,
    }),
  }),
  z.strictObject({
    ...RuntimeFields,
    kind: z.literal("openclaw"),
    baseUrl: WebSocketUrlSchema,
    deviceIdentityFile: AbsoluteSecretFileSchema,
    deviceTokenFile: AbsoluteSecretFileSchema,
  }),
])

/** Fields every speech direction shares, whichever provider kind serves it. */
const VoiceProviderFields = {
  provider: z.literal("openai-compatible"),
  baseUrl: HttpUrlSchema,
  apiKeyFile: AbsoluteSecretFileSchema.optional(),
  model: z.string().min(1).max(256),
  mode: z.enum(["fallback", "override"]).default("fallback"),
  timeoutMs: z.number().int().min(1_000).max(300_000).default(60_000),
}

const VoiceTranscriptionVariantSchema = z.strictObject({
  ...VoiceProviderFields,
  language: z
    .string()
    .regex(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/u)
    .optional(),
})

const VoiceTranscriptionSchema = z.discriminatedUnion("provider", [
  VoiceTranscriptionVariantSchema,
])

const VoiceSpeechVariantSchema = z.strictObject({
  ...VoiceProviderFields,
  voice: z.string().min(1).max(128),
  format: z.enum(["mp3", "opus", "wav", "flac"]).default("mp3"),
})

const VoiceSpeechSchema = z.discriminatedUnion("provider", [
  VoiceSpeechVariantSchema,
])

const VoiceSchema = z
  .strictObject({
    transcription: VoiceTranscriptionSchema.optional(),
    speech: VoiceSpeechSchema.optional(),
  })
  .superRefine((voice, context) => {
    if (voice.transcription === undefined && voice.speech === undefined)
      context.addIssue({
        code: "custom",
        message: "At least one of transcription or speech must be present",
      })
    if (
      voice.transcription?.apiKeyFile !== undefined &&
      !isHttpsOrLoopback(new URL(voice.transcription.baseUrl))
    )
      context.addIssue({
        code: "custom",
        path: ["transcription", "baseUrl"],
        message:
          "baseUrl must be HTTPS or loopback when apiKeyFile is configured",
      })
    if (
      voice.speech?.apiKeyFile !== undefined &&
      !isHttpsOrLoopback(new URL(voice.speech.baseUrl))
    )
      context.addIssue({
        code: "custom",
        path: ["speech", "baseUrl"],
        message:
          "baseUrl must be HTTPS or loopback when apiKeyFile is configured",
      })
  })

/** An HTTP field name: RFC 9110 token characters only. */
const HeaderNameSchema = z
  .string()
  .regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,256}$/u)

/**
 * How the MCP Apps fallback reaches one MCP server, keyed by the server name
 * the runtime reports. `url` replaces the URL the runtime reports, for a gateway
 * that reaches the server at a different address than the harness does, such
 * as a Compose service name. Each header value is the whole contents of its
 * file, so a credential never sits in configuration.
 */
const McpAppsServerSchema = z
  .strictObject({
    url: HttpUrlSchema.optional(),
    headers: z
      .record(
        HeaderNameSchema,
        z.strictObject({ file: AbsoluteSecretFileSchema })
      )
      .refine((headers) => Object.keys(headers).length > 0)
      .optional(),
  })
  .superRefine((server, context) => {
    if (server.url === undefined && server.headers === undefined)
      context.addIssue({
        code: "custom",
        message: "At least one of url or headers must be present",
      })
    if (
      server.url !== undefined &&
      server.headers !== undefined &&
      !isHttpsOrLoopback(new URL(server.url))
    )
      context.addIssue({
        code: "custom",
        path: ["url"],
        message: "url must be HTTPS or loopback when headers are configured",
      })
  })

/** One role's folders for MCP App files; `appFileSettings` fills the defaults. */
const McpAppFolderSetSchema = z.strictObject({
  agentFolder: z.boolean().optional(),
  allow: z.array(AbsoluteDirectorySchema).max(64).optional(),
  deny: z.array(AbsoluteDirectorySchema).max(64).optional(),
})

const McpAppsSchema = z.strictObject({
  fallback: z
    .strictObject({
      servers: z.record(z.string().min(1).max(256), McpAppsServerSchema),
    })
    .optional(),
  files: z
    .strictObject({
      servers: z.array(z.string().min(1).max(256)).max(64).optional(),
      operator: McpAppFolderSetSchema.optional(),
      guest: McpAppFolderSetSchema.optional(),
      /**
       * The view a published Artifact opens in: one server's `ui://`
       * resource, read without a tool call.
       */
      viewer: z
        .strictObject({
          server: z.string().min(1).max(256),
          resource: z.string().max(2048).refine(isUiResourceUri),
        })
        .optional(),
    })
    .optional(),
})

export const GatewayConfigSchema = z
  .strictObject({
    version: z.literal(1),
    deploymentId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u),
    listen: ListenerSchema,
    publicOrigin: PublicOriginSchema,
    allowedOrigins: AllowedOriginsSchema.optional(),
    runtime: RuntimeSchema,
    limits: LimitsSchema,
    guest: z
      .strictObject({
        listen: ListenerSchema,
        publicOrigin: PublicOriginSchema,
        allowedOrigins: AllowedOriginsSchema.optional(),
        invitations: z.strictObject({
          keys: UniqueSecretKeysSchema,
          clockSkewSeconds: z.number().int().min(0).max(60).default(0),
        }),
        /**
         * MCP servers whose App calls reach guests whole: the call's result as
         * the operator sees it, never its arguments. Any other App call reaches
         * a guest as its card alone.
         */
        appServers: z
          .array(z.string().min(1).max(256))
          .max(64)
          .default(["aos-ui"]),
      })
      .optional(),
    push: PushSchema.optional(),
    tailscale: TailscaleSchema.optional(),
    voice: VoiceSchema.optional(),
    mcpApps: McpAppsSchema.optional(),
    log: z
      .strictObject({ level: z.enum(GATEWAY_LOG_LEVELS).default("info") })
      .default({ level: "info" }),
    shutdownGraceMs: z.number().int().min(100).max(300_000),
  })
  .superRefine((config, context) => {
    if (config.limits.guestActiveExecutions > config.limits.activeExecutions)
      context.addIssue({
        code: "custom",
        path: ["limits", "guestActiveExecutions"],
        message: "Guest limit exceeds global limit",
      })
    if (
      config.guest &&
      (config.guest.publicOrigin === config.publicOrigin ||
        (config.guest.listen.host === config.listen.host &&
          config.guest.listen.port === config.listen.port))
    )
      context.addIssue({
        code: "custom",
        path: ["guest"],
        message: "Guest must use a separate origin and listener",
      })
    if (
      config.guest &&
      listenerOrigins(config.guest).some((origin) =>
        listenerOrigins(config).includes(origin)
      )
    )
      context.addIssue({
        code: "custom",
        path: ["guest", "allowedOrigins"],
        message: "Guest and operator listeners must not share an origin",
      })
    if (
      config.tailscale &&
      config.tailscale.guest.mode !== "off" &&
      !config.guest
    )
      context.addIssue({
        code: "custom",
        path: ["tailscale", "guest", "mode"],
        message: "A guest tailnet path needs the guest listener",
      })
  })

export type GatewayConfig = z.infer<typeof GatewayConfigSchema>
export type RuntimeConfig = GatewayConfig["runtime"]
export type RuntimeLimits = GatewayConfig["limits"]
export type PushConfig = NonNullable<GatewayConfig["push"]>
export type ApnsConfig = NonNullable<PushConfig["apns"]>
export type TailscaleConfig = NonNullable<GatewayConfig["tailscale"]>
export type VoiceConfig = NonNullable<GatewayConfig["voice"]>
export type McpAppsConfig = NonNullable<GatewayConfig["mcpApps"]>
export type VoiceTranscriptionConfig = NonNullable<VoiceConfig["transcription"]>
export type VoiceSpeechConfig = NonNullable<VoiceConfig["speech"]>

/** Parser issues are hidden because rejected input may contain secrets. */
export function parseGatewayConfig(input: unknown): GatewayConfig {
  const result = GatewayConfigSchema.safeParse(input)
  if (!result.success) throw new Error("Invalid gateway configuration")
  return result.data
}
