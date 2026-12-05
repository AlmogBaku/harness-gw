import { HGW_API_PREFIX } from "../../protocol/acp"
import type { TailnetMode, TailscaleConfig } from "../config"

/**
 * The tailnet port each path is served on, all three ports Funnel allows: the
 * operator listener, the guest listener, and the MCP App sandbox.
 */
export const TAILNET_PORTS = {
  operator: 443,
  guest: 10_000,
  sandbox: 8_443,
} as const

/** One Serve handler: where it proxies, and which app capabilities it forwards. */
type ServeHandler = { Proxy: string; AcceptAppCaps?: string[] }

/** The part of Tailscale's `ipn.ServeConfig` the gateway sets. */
export type ServeConfig = {
  TCP: Record<string, { HTTPS: true }>
  Web: Record<string, { Handlers: Record<string, ServeHandler> }>
  AllowFunnel?: Record<string, true>
}

/** Where Serve reaches each listener's API inside the gateway's own host. */
export type ServeTargets = {
  /** The operator tailnet endpoint, the one address that reads identity. */
  operatorEndpoint: string
  /** The guest listener's own port; absent without a guest listener. */
  guestListener?: string
}

const onTailnet = (mode: TailnetMode) => mode !== "off"

/**
 * The Serve configuration for this deployment, given the node's DNS name.
 * Each listener on the tailnet gets its own HTTPS port: its API to the
 * gateway and every other path to its web app. Only the operator API forwards
 * the operator app capability, and only when one is configured. The sandbox port serves the operator's web app
 * whenever any listener is on the tailnet, and Funnel opens exactly the ports
 * of the listeners in `funnel` mode, plus the sandbox when any is.
 */
export function serveConfig(
  tailscale: TailscaleConfig,
  dnsName: string,
  targets: ServeTargets
): ServeConfig {
  const config: ServeConfig = { TCP: {}, Web: {} }
  const funnel: string[] = []
  const expose = (
    port: number,
    handlers: Record<string, ServeHandler>,
    mode: TailnetMode
  ) => {
    const hostPort = `${dnsName}:${port}`
    config.TCP[String(port)] = { HTTPS: true }
    config.Web[hostPort] = { Handlers: handlers }
    if (mode === "funnel") funnel.push(hostPort)
  }
  const api = (base: string) => `${base}${HGW_API_PREFIX}/`
  const { operator, guest } = tailscale

  if (onTailnet(operator.mode))
    expose(
      TAILNET_PORTS.operator,
      {
        [`${HGW_API_PREFIX}/`]: {
          Proxy: api(targets.operatorEndpoint),
          ...(tailscale.operatorCapability === undefined
            ? {}
            : { AcceptAppCaps: [tailscale.operatorCapability] }),
        },
        "/": { Proxy: operator.web! },
      },
      operator.mode
    )
  if (onTailnet(guest.mode) && targets.guestListener !== undefined)
    expose(
      TAILNET_PORTS.guest,
      {
        [`${HGW_API_PREFIX}/`]: { Proxy: api(targets.guestListener) },
        "/": { Proxy: guest.web! },
      },
      guest.mode
    )
  if (onTailnet(operator.mode) || onTailnet(guest.mode))
    expose(
      TAILNET_PORTS.sandbox,
      { "/": { Proxy: operator.web! } },
      operator.mode === "funnel" || guest.mode === "funnel" ? "funnel" : "serve"
    )
  if (funnel.length > 0)
    config.AllowFunnel = Object.fromEntries(funnel.map((key) => [key, true]))
  return config
}

/**
 * The origins the node adds to each listener's origin policy, beside the
 * configured ones: a listener's own tailnet origin when it is on the tailnet.
 * The sandbox origin is never one: no listener serves a page from it.
 */
export function tailnetOrigins(
  tailscale: TailscaleConfig,
  dnsName: string
): { operator: string[]; guest: string[] } {
  return {
    operator: onTailnet(tailscale.operator.mode) ? [`https://${dnsName}`] : [],
    guest: onTailnet(tailscale.guest.mode)
      ? [`https://${dnsName}:${TAILNET_PORTS.guest}`]
      : [],
  }
}

/**
 * Keeps each listener's origin list holding the node's tailnet origins for
 * the DNS name it was last called with: a changed name's origins replace the
 * previous name's, which are removed, rather than adding up. An origin the
 * list held before (a configured one) is never removed.
 */
export function tailnetOriginsUpdater(
  tailscale: TailscaleConfig,
  lists: { operator: string[]; guest: string[] }
) {
  let added: { operator: string[]; guest: string[] } = {
    operator: [],
    guest: [],
  }
  return (dnsName: string) => {
    const next = tailnetOrigins(tailscale, dnsName)
    const nowAdded: typeof added = { operator: [], guest: [] }
    for (const key of ["operator", "guest"] as const) {
      const list = lists[key]
      for (const origin of added[key]) list.splice(list.indexOf(origin), 1)
      for (const origin of next[key])
        if (!list.includes(origin)) {
          list.push(origin)
          nowAdded[key].push(origin)
        }
    }
    added = nowAdded
  }
}
