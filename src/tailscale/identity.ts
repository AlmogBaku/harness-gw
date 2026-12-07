import { HGW_HEALTH_PATH } from "../../protocol/health"
import { MCP_APP_KEYS_PATH } from "../../protocol/view-identity"
import { OPERATOR_PRINCIPAL, tailnetOperatorPrincipal } from "../core/principal"
import { errorResponse } from "../routes/http"

/** What one request on the operator tailnet endpoint is, by its identity headers. */
export type TailnetIdentity =
  | { kind: "operator"; principalId: string }
  /**
   * Liveness, which a probe reads with no identity, and the view identity
   * keys, which an MCP App server reads with none.
   */
  | { kind: "open" }
  /** Authentication failed: Tailscale vouched for no login. */
  | { kind: "refused"; status: 401; code: "unauthenticated" }
  /** Authorization failed: the login lacks the configured operator app capability. */
  | { kind: "refused"; status: 403; code: "forbidden" }

/** The identity headers Tailscale Serve sets, after removing any a client sent. */
const LOGIN_HEADER = "tailscale-user-login"
const CAPABILITIES_HEADER = "tailscale-app-capabilities"
const FUNNEL_HEADER = "tailscale-funnel-request"

const UNAUTHENTICATED = {
  kind: "refused",
  status: 401,
  code: "unauthenticated",
} as const
const FORBIDDEN = { kind: "refused", status: 403, code: "forbidden" } as const
/** The paths any request reaches, a login or none. */
const OPEN_PATHS: ReadonlySet<string> = new Set([
  HGW_HEALTH_PATH,
  MCP_APP_KEYS_PATH,
])

/**
 * Whether Serve's capability header grants `capability`: a JSON object from
 * capability names to the grants' values, a list each. Anything else is a
 * header no grant produced, and grants nothing.
 */
function grants(header: string | null, capability: string) {
  if (header === null) return false
  let parsed: unknown
  try {
    parsed = JSON.parse(header)
  } catch {
    return false
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    return false
  return Array.isArray((parsed as Record<string, unknown>)[capability])
}

/**
 * The rule for the operator tailnet endpoint, which only the embedded node's
 * Serve can reach (the trusted proxy check is that it listens on loopback).
 * Serve removes any identity header a client sent and sets its own, so these
 * headers are trusted here and nowhere else. With an operator app `capability`
 * configured, a login granted it is the operator `operator:<login>` and a
 * login without it is forbidden; with none, every login is an operator, which
 * fits a personal tailnet, where whoever the policy lets reach the node is its
 * owner. No login, which includes a tagged device and every Funnel request
 * from the public internet, is unauthenticated. Liveness and the view
 * identity keys stay open.
 */
export function tailnetIdentity(
  request: { pathname: string; headers: Headers },
  capability: string | undefined
): TailnetIdentity {
  if (OPEN_PATHS.has(request.pathname)) return { kind: "open" }
  const { headers } = request
  if (headers.has(FUNNEL_HEADER)) return UNAUTHENTICATED
  const login = headers.get(LOGIN_HEADER)?.trim()
  if (!login) return UNAUTHENTICATED
  if (
    capability !== undefined &&
    !grants(headers.get(CAPABILITIES_HEADER), capability)
  )
    return FORBIDDEN
  return { kind: "operator", principalId: tailnetOperatorPrincipal(login) }
}

/**
 * The operator principal of each request. Only the operator tailnet endpoint's
 * check, `identify`, records one, for the request it judged; any other
 * request, on the direct path above all, is the shared operator, whatever
 * identity headers it carries.
 */
export function createOperatorPrincipals() {
  const identified = new WeakMap<Request, string>()
  return {
    principalOf(request: Request) {
      return identified.get(request) ?? OPERATOR_PRINCIPAL
    },
    /**
     * The operator tailnet endpoint's check, for the operator `capability`
     * when one is configured.
     */
    identifyTailnet(capability: string | undefined) {
      return (request: Request): Response | undefined => {
        const identity = tailnetIdentity(
          { pathname: new URL(request.url).pathname, headers: request.headers },
          capability
        )
        if (identity.kind === "refused")
          return errorResponse(identity.code, identity.status)
        if (identity.kind === "operator")
          identified.set(request, identity.principalId)
        return undefined
      }
    },
  }
}
