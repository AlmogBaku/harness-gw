import { HGW_API_PREFIX } from "../../protocol/acp"
import { OPERATOR_PRINCIPAL, tailnetOperatorPrincipal } from "../core/principal"
import { errorResponse } from "../routes/http"

/** What one request on the operator tailnet endpoint is, by its identity headers. */
export type TailnetIdentity =
  | { kind: "operator"; principalId: string }
  /** Liveness, which a probe reads with no identity. */
  | { kind: "open" }
  /** Authentication failed: Tailscale vouched for no login. */
  | { kind: "refused"; status: 401; code: "unauthenticated" }
  /** Authorization failed: the login lacks the operator app capability. */
  | { kind: "refused"; status: 403; code: "forbidden" }

const OPEN_PATH = `${HGW_API_PREFIX}/healthz`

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
 * headers are trusted here and nowhere else. A login with the operator app
 * capability is the operator `operator:<login>`; a login without it is
 * forbidden; no login, which includes every Funnel request from the public
 * internet, is unauthenticated. Liveness stays open.
 */
export function tailnetIdentity(
  request: { pathname: string; headers: Headers },
  capability: string
): TailnetIdentity {
  if (request.pathname === OPEN_PATH) return { kind: "open" }
  const { headers } = request
  if (headers.has(FUNNEL_HEADER)) return UNAUTHENTICATED
  const login = headers.get(LOGIN_HEADER)?.trim()
  if (!login) return UNAUTHENTICATED
  if (!grants(headers.get(CAPABILITIES_HEADER), capability)) return FORBIDDEN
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
    /** The operator tailnet endpoint's check, for the operator `capability`. */
    identifyTailnet(capability: string) {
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
