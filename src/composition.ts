import type { KeyObject } from "node:crypto"

import type { Logger } from "../lifecycle"
import { createOperatorAcpService } from "./acp/operator"
import { createCatalog, type Catalog } from "./core/catalog"
import { createChannels, type HistoryReach } from "./core/channel"
import {
  createRuntimeInstance,
  readRuntimeCredentials,
  type RuntimeFactory,
} from "./adapters/create-runtime"
import { createGatewayApp } from "./app"
import { createFileAccessTokenService } from "./auth/file-access-token"
import { createAppFileCalls } from "./core/app-files"
import { AttachmentStageRegistry } from "./core/attachment-stages"
import {
  createGuestInvitationService,
  type GuestInvitationKey,
  type GuestInvitationService,
} from "./auth/guest-invitation"
import {
  listenerOrigins,
  parseGatewayConfig,
  type McpAppsConfig,
  type PushConfig,
  type VoiceConfig,
} from "./config"
import type { McpServerOverrides } from "./mcp-apps/client"
import type { RuntimeInstance, SessionScope } from "./core/runtime"
import { createSessionRows, type SessionRows } from "./core/session-rows"
import { createGuestAcpService } from "./guest/acp"
import { createGuestApp } from "./guest/app"
import { createGuestAttachmentStages } from "./guest/context"
import { createAgentFacts } from "./push/agent-facts"
import { createApnsSender } from "./push/apns-sender"
import { createPushDispatcher } from "./push/dispatcher"
import { createMacQuestionPush } from "./push/mac-question"
import { createPresenceRegistry } from "./push/presence"
import { openPushRegistrations } from "./push/registrations"
import { createPushSender } from "./push/sender"
import { deriveVapidPublicKey } from "./push/vapid"
import type { OriginPolicy } from "./origins"
import type { TailscaleState } from "../protocol/tailscale"
import { createOperatorPrincipals } from "./tailscale/identity"
import { tailnetOriginsUpdater } from "./tailscale/serve-config"
import { CredentialValues } from "./redaction"
import { appFileSettings, type AppFileOptions } from "./routes/app-files"
import {
  readSecretFile,
  readSecretKeyFile,
  readSecretP256KeyFile,
} from "./secrets"
import {
  createOpenAiCompatibleSynthesizer,
  createOpenAiCompatibleTranscriber,
} from "./voice/openai-compatible"
import { withVoiceProviders, type VoiceProviders } from "./voice/runtime"

export type ConfiguredGatewayDependencies = {
  runtimeFactory?: RuntimeFactory
  logger: Logger
  /** The credential values the log masks; every secret read here joins it. */
  credentials: CredentialValues
  clock?: () => number
  /** Reaches the configured speech providers; tests hand in a stub. */
  fetch?: typeof fetch
  /**
   * How far a resume reads history (`HISTORY_REACH` by default); a small one
   * stands for a long Session.
   */
  historyReach?: HistoryReach
}

/** The composition's secret readers, each recording what it reads. */
type SecretReaders = {
  secret: (path: string) => Promise<string>
  key: (path: string) => Promise<Uint8Array>
  p256Key: (path: string) => Promise<KeyObject>
}

/** One provider per configured direction, each key read once at startup. */
async function createVoiceProviders(
  voice: VoiceConfig,
  fetchImpl: typeof fetch,
  readers: SecretReaders
): Promise<VoiceProviders> {
  const apiKey = (file: string | undefined) =>
    file === undefined ? undefined : readers.secret(file)
  const [transcriptionKey, speechKey] = await Promise.all([
    apiKey(voice.transcription?.apiKeyFile),
    apiKey(voice.speech?.apiKeyFile),
  ])
  return {
    ...(voice.transcription
      ? {
          transcription: {
            mode: voice.transcription.mode,
            provider: createOpenAiCompatibleTranscriber(
              voice.transcription,
              transcriptionKey,
              fetchImpl
            ),
          },
        }
      : {}),
    ...(voice.speech
      ? {
          speech: {
            mode: voice.speech.mode,
            provider: createOpenAiCompatibleSynthesizer(
              voice.speech,
              speechKey,
              fetchImpl
            ),
          },
        }
      : {}),
  }
}

/** Header values, each read once at startup from its own file. */
async function readHeaderFiles(
  headers: Record<string, { file: string }>,
  readers: SecretReaders
) {
  return Object.fromEntries(
    await Promise.all(
      Object.entries(headers).map(
        async ([header, { file }]) =>
          [header, await readers.secret(file)] as const
      )
    )
  )
}

/** Each configured fallback server: its URL override and its headers. */
async function readMcpServerOverrides(
  mcpApps: McpAppsConfig | undefined,
  readers: SecretReaders
): Promise<McpServerOverrides> {
  const servers = Object.entries(mcpApps?.fallback?.servers ?? {})
  return new Map(
    await Promise.all(
      servers.map(
        async ([name, { url, headers }]) =>
          [
            name,
            {
              ...(url ? { url } : {}),
              ...(headers
                ? { headers: await readHeaderFiles(headers, readers) }
                : {}),
            },
          ] as const
      )
    )
  )
}

/**
 * Everything one push-enabled deployment needs: a sender per configured
 * transport, with Web Push's public key derived from its private one, the
 * stored devices, the presence the ACP listener reports into, and the
 * dispatcher that subscribes to the runtime and names Agents from the
 * catalog. A state directory the gateway cannot write, or a key it cannot
 * read, fails startup here rather than at the first notification.
 */
async function createPushDelivery(
  push: PushConfig,
  runtimeInstance: RuntimeInstance,
  sessionRows: SessionRows,
  catalog: Pick<Catalog, "agents" | "agentUpdates">,
  dependencies: ConfiguredGatewayDependencies,
  clock: { now?: () => number },
  readers: SecretReaders
) {
  const { vapid, apns } = push
  const [vapidKey, apnsKey] = await Promise.all([
    vapid && readers.key(vapid.privateKeyFile),
    apns && readers.p256Key(apns.privateKeyFile),
  ])
  const registrations = await openPushRegistrations({
    stateDir: push.stateDir,
    logger: dependencies.logger,
    ...clock,
  })
  const publicKey = vapidKey && deriveVapidPublicKey(vapidKey)
  const presence = createPresenceRegistry(clock)
  const apnsSender =
    apns &&
    apnsKey &&
    createApnsSender({
      key: apnsKey,
      keyId: apns.keyId,
      teamId: apns.teamId,
      topic: apns.topic,
      logger: dependencies.logger,
      ...clock,
    })
  const dispatcher = createPushDispatcher({
    runtimeInstance,
    sessionRows,
    registrations,
    presence,
    senders: {
      ...(vapid && vapidKey && publicKey
        ? {
            webPush: createPushSender({
              vapid: {
                subject: vapid.subject,
                publicKey,
                privateKey: vapidKey,
              },
            }),
          }
        : {}),
      ...(apnsSender ? { apns: apnsSender } : {}),
    },
    agentFacts: createAgentFacts({
      catalog,
      logger: dependencies.logger,
      ...clock,
    }),
    logger: dependencies.logger,
    ...clock,
  })
  return {
    ...(publicKey ? { publicKey } : {}),
    apns: apns !== undefined,
    registrations,
    ...(apnsSender
      ? {
          macQuestion: createMacQuestionPush({
            registrations,
            sender: apnsSender,
            logger: dependencies.logger,
            ...clock,
          }),
        }
      : {}),
    presence,
    dispatcher,
  }
}

/**
 * Reads every secret file the configuration names, with the reader its start
 * uses, and constructs nothing: `config check` fails on a file `serve` would.
 */
export async function checkConfiguredSecrets(input: unknown) {
  const config = parseGatewayConfig(input)
  const credentials = new CredentialValues()
  const readers: SecretReaders = {
    secret: readSecretFile,
    key: readSecretKeyFile,
    p256Key: async (path) => (await readSecretP256KeyFile(path)).key,
  }
  await Promise.all([
    readMcpServerOverrides(config.mcpApps, readers),
    readRuntimeCredentials(config.runtime, credentials),
    ...(config.guest?.invitations.keys ?? []).map(({ secretFile }) =>
      readers.key(secretFile)
    ),
    ...[config.voice?.transcription, config.voice?.speech].map((direction) =>
      direction?.apiKeyFile === undefined
        ? undefined
        : readers.secret(direction.apiKeyFile)
    ),
    config.push?.vapid &&
      readers.key(config.push.vapid.privateKeyFile).then(deriveVapidPublicKey),
    config.push?.apns && readers.p256Key(config.push.apns.privateKeyFile),
    config.tailscale?.authKeyFile === undefined
      ? undefined
      : readers.secret(config.tailscale.authKeyFile),
  ])
}

/** Loads secrets once and constructs one runtime shared by every listener. */
export async function createConfiguredGateway(
  input: unknown,
  dependencies: ConfiguredGatewayDependencies
) {
  const config = parseGatewayConfig(input)
  /** One injected clock, in the shape every constructed service takes it. */
  const clock =
    dependencies.clock === undefined ? {} : { now: dependencies.clock }
  const { credentials } = dependencies
  // Masked by every spelling, the file's own included, then only the key kept.
  const readP256Key = credentials.register(
    readSecretP256KeyFile,
    ({ forms }) => forms
  )
  const readers: SecretReaders = {
    secret: credentials.register(readSecretFile, (value) => [value]),
    // A key file holds the key's base64url spelling, which is what could leak.
    key: credentials.register(readSecretKeyFile, (key) => [
      Buffer.from(key).toString("base64url"),
    ]),
    p256Key: async (path) => (await readP256Key(path)).key,
  }
  const mcpServerOverrides = await readMcpServerOverrides(
    config.mcpApps,
    readers
  )
  const [nativeInstance, invitationKeys, voiceProviders, tailscaleAuthKey] =
    await Promise.all([
      (dependencies.runtimeFactory ?? createRuntimeInstance)(
        config.runtime,
        config.limits,
        { logger: dependencies.logger, credentials, mcpServerOverrides }
      ),
      config.guest
        ? Promise.all(
            config.guest.invitations.keys.map(
              async ({ id, secretFile }): Promise<GuestInvitationKey> => ({
                id,
                secret: await readers.key(secretFile),
              })
            )
          )
        : Promise.resolve(undefined),
      config.voice
        ? createVoiceProviders(
            config.voice,
            dependencies.fetch ?? fetch,
            readers
          )
        : Promise.resolve(undefined),
      config.tailscale?.authKeyFile === undefined
        ? Promise.resolve(undefined)
        : readers.secret(config.tailscale.authKeyFile),
    ])
  // Gateway speech sits in front of the adapter for every listener at once, so the
  // wrapped runtime is the only one any listener or ACP service ever sees.
  const runtimeInstance: RuntimeInstance = voiceProviders
    ? {
        ...nativeInstance,
        runtime: withVoiceProviders(
          nativeInstance.runtime,
          voiceProviders,
          dependencies.logger
        ),
      }
    : nativeInstance
  // The coordinator was built on the adapter's runtime; its capabilities read
  // through the wrapped one, so a provider's speech reaches every subscriber.
  runtimeInstance.sessions.bindCapabilities(runtimeInstance.runtime)
  const invitations =
    config.guest && invitationKeys
      ? createGuestInvitationService({
          issuer: "aos-invite",
          audience: "aos-guest",
          deploymentId: config.deploymentId,
          runtimeId: config.runtime.id,
          keys: invitationKeys,
          clockSkewSeconds: config.guest.invitations.clockSkewSeconds,
          ...clock,
        })
      : undefined
  /**
   * One set of channels per process, like the runtime both listeners share: a
   * channel is one provider Session, whichever listener each of its members arrived
   * on.
   */
  const { sessions } = runtimeInstance
  const { turns } = runtimeInstance.runtime
  /**
   * One row cache per process: the catalog keeps it current and push delivery
   * reads the same rows to gate a notification on read state.
   */
  const sessionRows = createSessionRows({
    ...clock,
    logger: dependencies.logger,
  })
  /** One workspace catalog per process, which both listeners share. */
  const catalog = createCatalog({
    runtime: runtimeInstance.runtime,
    coordinator: sessions,
    rows: sessionRows,
    logger: dependencies.logger,
  })
  const channels = createChannels({
    coordinator: sessions,
    runtime: runtimeInstance.runtime,
    logger: dependencies.logger,
    ...(dependencies.historyReach
      ? { historyReach: dependencies.historyReach }
      : {}),
    // A channel adopts what the runtime starts only where the runtime
    // reports it.
    ...(turns.subscribeTurns
      ? {
          adoption: {
            subscribeTurns: (scope, listener) =>
              turns.subscribeTurns!(scope, listener),
            discover: (scope) => sessions.discover(scope),
            subscribeExecutions: (scope, listener) =>
              sessions.subscribeScope(scope, listener),
            ...(turns.readTerminals
              ? {
                  readTerminals: (scope: SessionScope) =>
                    turns.readTerminals!(scope),
                }
              : {}),
          },
        }
      : {}),
  })
  /**
   * One set of MCP App file settings, file access token key, and looked-up
   * calls per process, which both listeners share: a token names the role it
   * admits.
   */
  const files: AppFileOptions = {
    ...appFileSettings(config.mcpApps?.files),
    fileTokens: createFileAccessTokenService(clock),
    calls: createAppFileCalls(),
    logger: dependencies.logger,
  }
  /** One guest listener: its HTTP app and ACP socket share staged uploads. */
  const guestListener = (
    service: GuestInvitationService,
    appServers: readonly string[]
  ) => {
    const attachmentStages = createGuestAttachmentStages()
    return {
      runtimeInstance,
      invitations: service,
      app: createGuestApp({
        runtime: runtimeInstance,
        invitations: service,
        attachmentStages,
        files,
        ...clock,
      }),
      acpService: createGuestAcpService({
        runtimeInstance,
        invitations: service,
        attachmentStages,
        channels,
        catalog,
        guestActiveExecutions: config.limits.guestActiveExecutions,
        appServers,
        logger: dependencies.logger,
        ...clock,
      }),
    }
  }
  const guest =
    config.guest && invitations
      ? guestListener(invitations, config.guest.appServers)
      : undefined
  const attachmentStages = new AttachmentStageRegistry()
  const push = config.push
    ? await createPushDelivery(
        config.push,
        runtimeInstance,
        sessionRows,
        catalog,
        dependencies,
        clock,
        readers
      )
    : undefined
  /**
   * Which operator each request is: the tailnet endpoint records the operator
   * it identified, and every other request is the shared operator.
   */
  const operatorPrincipals = createOperatorPrincipals()
  /**
   * The node's state as the operator listener reports it: `off` where no node
   * runs, `starting` until `serve` starts the node and observes it.
   */
  const nodeRuns =
    config.tailscale !== undefined &&
    (config.tailscale.operator.mode !== "off" ||
      config.tailscale.guest.mode !== "off")
  let readTailscale = (): TailscaleState =>
    nodeRuns ? { state: "starting" } : { state: "off" }
  const acpService = createOperatorAcpService({
    runtimeInstance,
    attachmentStages,
    channels,
    catalog,
    principalOf: operatorPrincipals.principalOf,
    logger: dependencies.logger,
    ...(push ? { presence: push.presence } : {}),
    ...clock,
  })
  const app = createGatewayApp({
    runtimeInstance,
    attachmentStages,
    files,
    principalOf: operatorPrincipals.principalOf,
    tailscale: () => readTailscale(),
    ...(push
      ? {
          push: {
            ...(push.publicKey ? { publicKey: push.publicKey } : {}),
            apns: push.apns,
            registrations: push.registrations,
            ...(push.macQuestion ? { macQuestion: push.macQuestion } : {}),
          },
        }
      : {}),
    ...(config.guest && invitations
      ? {
          guestInvitations: {
            publicOrigin: config.guest.publicOrigin,
            service: invitations,
          },
        }
      : {}),
    health: () => {
      const { link } = runtimeInstance.runtime
      const state = link.state()
      // Why a lost link is down, where its runtime knows: a credential it
      // refused reads as `runtime_authentication_required`.
      const failure = state === "lost" ? link.failure?.() : undefined
      return {
        links: [
          {
            name: runtimeInstance.id,
            state,
            ...(failure === undefined ? {} : { failure }),
          },
        ],
        gauges: {
          sockets: acpService.sockets() + (guest?.acpService.sockets() ?? 0),
          memberships: channels.memberships(),
          ...sessions.gauges(),
        },
      }
    },
    readiness: async () => {
      try {
        return (await runtimeInstance.runtime.runtimeInfo()).status ===
          "unavailable"
          ? "not-ready"
          : "ready"
      } catch {
        return "not-ready"
      }
    },
    logger: dependencies.logger,
    ...(dependencies.clock === undefined ? {} : { clock: dependencies.clock }),
  })

  /**
   * Each listener's origins: the configured ones, and once the node runs, its
   * tailnet origin for its latest DNS name where the listener is on the
   * tailnet. The policy reads the list on every request, so an origin changed
   * later holds from then on.
   */
  const operatorOrigins = [...listenerOrigins(config)]
  const guestOrigins = config.guest ? [...listenerOrigins(config.guest)] : []
  const { tailscale } = config
  return {
    app,
    origins: { allowedOrigins: operatorOrigins } satisfies OriginPolicy,
    config,
    runtimeInstance,
    acpService,
    sessionRows,
    guest:
      guest && config.guest
        ? {
            ...guest,
            origins: { allowedOrigins: guestOrigins } satisfies OriginPolicy,
          }
        : undefined,
    ...(push ? { push } : {}),
    ...(tailscale
      ? {
          tailnet: {
            config: tailscale,
            ...(tailscaleAuthKey === undefined
              ? {}
              : { authKey: tailscaleAuthKey }),
            /** The operator tailnet endpoint's identity check. */
            identify: operatorPrincipals.identifyTailnet(
              tailscale.operatorCapability
            ),
            /** Reports the started node's state from now on. */
            observe(state: () => TailscaleState) {
              readTailscale = state
            },
            /**
             * Sets the node's tailnet origins each time it runs under
             * `dnsName`, replacing those of the name it ran under before.
             */
            setOrigins: tailnetOriginsUpdater(tailscale, {
              operator: operatorOrigins,
              guest: guestOrigins,
            }),
          },
        }
      : {}),
  }
}
