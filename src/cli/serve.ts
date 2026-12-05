import { hostname as machineHostname } from "node:os"

import { HGW_ACP_PATH, HGW_API_PREFIX } from "../../protocol/acp"
import { createConfiguredGateway } from "../composition"
import { loadGatewayConfig, nodeConfigFileAccess } from "../config-file"
import {
  startGatewayServer,
  type ShutdownSettlement,
  type SocketUpgrade,
} from "../server"
import { withinGrace } from "../grace"
import { startTailscaleNode, type TailscaleNode } from "../tailscale/node"
import { defaultNodeName } from "../tailscale/node-name"
import { serveConfig } from "../tailscale/serve-config"
import { openWorkerTailscaleLibrary } from "../tailscale/worker-library"
import type { GatewayCliDependencies, GatewayLifecycle } from "./types"

/** A listener answers its API and nothing else: pages belong to the client. */
function listenerApp(
  api: {
    fetch(request: Request, server?: unknown): Response | Promise<Response>
  },
  apiPrefix: string
) {
  return {
    fetch(request: Request, server?: unknown) {
      return new URL(request.url).pathname.startsWith(apiPrefix)
        ? api.fetch(request, server)
        : new Response(null, { status: 404 })
    },
  }
}

/**
 * How long shutdown waits for the node to close before it ends the library's
 * worker, whatever call the worker is in.
 */
const TAILSCALE_CLOSE_GRACE_MS = 2_000

/** The address a listener bound to `host` is reached at from its own host. */
export function loopbackUrl(host: string, port: number) {
  if (host === "::1") return `http://[::1]:${port}`
  return `http://127.0.0.1:${port}`
}

/** The configuration `serve` runs with; `config check` loads it and stops. */
export function loadServeConfig(
  { config }: { config?: string },
  dependencies: GatewayCliDependencies
) {
  return loadGatewayConfig({
    flag: config,
    getenv: dependencies.getenv,
    discover: true,
    ...nodeConfigFileAccess(dependencies),
  })
}

export async function serveGateway(
  { config }: { config?: string },
  dependencies: GatewayCliDependencies
): Promise<GatewayLifecycle> {
  const input = await loadServeConfig({ config }, dependencies)
  const logger = dependencies.createLogger(input.log.level)
  const configured = await createConfiguredGateway(input, {
    ...dependencies,
    logger,
  })
  const start = dependencies.start ?? startGatewayServer
  const graceMs = configured.config.shutdownGraceMs
  const { tailnet } = configured
  /** The operator tailnet endpoint exists only while the operator listener is on the tailnet. */
  const operatorOnTailnet =
    tailnet !== undefined && tailnet.config.operator.mode !== "off"
  const listenerCount =
    1 + (configured.guest ? 1 : 0) + (operatorOnTailnet ? 1 : 0)
  // A node runs only for a listener on the tailnet. Its library is opened, on
  // its own worker thread, before any listener starts, so a missing one fails
  // startup; after that no library call runs on the listeners' thread.
  const nodeRuns =
    tailnet !== undefined &&
    (operatorOnTailnet || tailnet.config.guest.mode !== "off")
  const library = nodeRuns
    ? await (dependencies.tailscaleLibrary ?? openWorkerTailscaleLibrary)()
    : undefined
  let node: TailscaleNode | undefined
  let runtimeClosed: Promise<void> | undefined
  /** One runtime is shared by every listener, so every shutdown path closes it once. */
  const closeRuntime = () =>
    (runtimeClosed ??= Promise.resolve().then(async () => {
      // Nothing reaches the tailnet paths once the listeners have stopped. A
      // node whose library never answers holds shutdown for the grace alone.
      if (node) {
        const current = node
        await withinGrace(() => current.close(), TAILSCALE_CLOSE_GRACE_MS)
      }
      if (
        library &&
        "terminate" in library &&
        typeof library.terminate === "function"
      )
        library.terminate()
      // Push delivery observes the runtime, so it stops before the runtime does.
      configured.push?.dispatcher.close()
      return configured.runtimeInstance.close()
    }))
  let shutdownAnnounced = false
  const announceShutdown = () => {
    if (shutdownAnnounced) return
    shutdownAnnounced = true
    logger.info({ graceMs }, "gateway.shutdown.started")
  }
  const exit = dependencies.exit ?? ((code: number) => process.exit(code))
  let settledListeners = 0
  let forcedShutdown = false
  /**
   * Every listener has stopped and the runtime is closed, so nothing is left to
   * serve: exiting is the only deterministic end for stray provider work that
   * outlived the grace.
   */
  const onSettled = ({ forced }: ShutdownSettlement) => {
    forcedShutdown ||= forced
    settledListeners += 1
    if (settledListeners < listenerCount) return
    if (forcedShutdown) logger.error({ graceMs }, "gateway.shutdown.forced")
    logger.info({ forced: forcedShutdown }, "gateway.shutdown.completed")
    exit(forcedShutdown ? 1 : 0)
  }
  /** The operator listener's API, on its direct port or the tailnet endpoint. */
  const operatorListener = {
    app: listenerApp(configured.app, HGW_API_PREFIX),
    origins: configured.origins,
    sockets: [
      {
        path: HGW_ACP_PATH,
        // Each Agent's own address sits below the shared one.
        subpaths: true,
        service: configured.acpService,
        maxPeers: configured.config.limits.operatorEventPeers,
      },
    ],
    shutdownGraceMs: graceMs,
    close: closeRuntime,
    onShutdownStarted: announceShutdown,
    onSettled,
  }
  const lifecycle = start<SocketUpgrade>({
    ...operatorListener,
    host: configured.config.listen.host,
    port: configured.config.listen.port,
  })
  // The operator tailnet endpoint: on loopback only, on a port the OS picks,
  // so the embedded node's Serve is the one client that reaches it, and the
  // one listener that reads Tailscale identity headers.
  const tailnetLifecycle =
    tailnet && operatorOnTailnet
      ? start<SocketUpgrade>({
          ...operatorListener,
          identify: tailnet.identify,
          host: "127.0.0.1",
          port: 0,
        })
      : undefined
  const guestLifecycle = configured.guest
    ? start<SocketUpgrade>({
        sockets: [
          {
            path: HGW_ACP_PATH,
            service: configured.guest.acpService,
            maxPeers: configured.config.limits.operatorEventPeers,
          },
        ],
        app: listenerApp(configured.guest.app, HGW_API_PREFIX),
        origins: configured.guest.origins,
        host: configured.config.guest!.listen.host,
        port: configured.config.guest!.listen.port,
        shutdownGraceMs: graceMs,
        close: closeRuntime,
        onShutdownStarted: announceShutdown,
        onSettled,
      })
    : undefined

  if (tailnet && library) {
    const endpointPort = tailnetLifecycle?.server.port
    const guest = configured.config.guest
    node = startTailscaleNode({
      library,
      hostname: tailnet.config.hostname ?? defaultNodeName(machineHostname()),
      stateDir: tailnet.config.stateDir,
      ...(tailnet.authKey === undefined ? {} : { authKey: tailnet.authKey }),
      serveConfig: (dnsName) =>
        serveConfig(tailnet.config, dnsName, {
          operatorEndpoint: loopbackUrl("127.0.0.1", endpointPort ?? 0),
          ...(guest
            ? {
                guestListener: loopbackUrl(
                  guest.listen.host,
                  guest.listen.port
                ),
              }
            : {}),
        }),
      onRunning: tailnet.setOrigins,
      logger,
    })
    tailnet.observe(node.state)
    node.ready.catch((err: unknown) =>
      logger.error({ err }, "tailscale.node.failed")
    )
  }

  logger.info(
    {
      host: configured.config.listen.host,
      port: configured.config.listen.port,
      ...(configured.config.guest
        ? {
            guestHost: configured.config.guest.listen.host,
            guestPort: configured.config.guest.listen.port,
          }
        : {}),
    },
    "gateway.started"
  )

  let shutdownPromise: Promise<void> | undefined
  return {
    server: lifecycle.server,
    ...(guestLifecycle ? { guestServer: guestLifecycle.server } : {}),
    shutdown() {
      shutdownPromise ??= (async () => {
        try {
          await Promise.all([
            lifecycle.shutdown(),
            ...(guestLifecycle ? [guestLifecycle.shutdown()] : []),
            ...(tailnetLifecycle ? [tailnetLifecycle.shutdown()] : []),
          ])
        } finally {
          await closeRuntime()
        }
      })()
      return shutdownPromise
    },
  }
}
