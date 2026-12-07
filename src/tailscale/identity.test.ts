import { describe, expect, it } from "vitest"

import { OPERATOR_PRINCIPAL } from "../core/principal"
import { createOperatorPrincipals, tailnetIdentity } from "./identity"

const CAPABILITY = "example.com/cap/aos-operator"
const LOGIN = "dana@example.com"
const GRANTED = JSON.stringify({ [CAPABILITY]: [{}] })

describe("tailnet identity", () => {
  it.each<
    [string, string | undefined, string, Record<string, string>, unknown]
  >([
    [
      "a login with the operator capability",
      CAPABILITY,
      "/api/v1/acp",
      {
        "tailscale-user-login": LOGIN,
        "tailscale-app-capabilities": GRANTED,
      },
      { kind: "operator", principalId: "operator:dana@example.com" },
    ],
    [
      "a login without the capability header",
      CAPABILITY,
      "/api/v1/acp",
      { "tailscale-user-login": LOGIN },
      { kind: "refused", status: 403, code: "forbidden" },
    ],
    [
      "a login granted other capabilities only",
      CAPABILITY,
      "/api/v1/acp",
      {
        "tailscale-user-login": LOGIN,
        "tailscale-app-capabilities": JSON.stringify({
          "example.com/cap/other": [{}],
        }),
      },
      { kind: "refused", status: 403, code: "forbidden" },
    ],
    [
      "a capability header that is not JSON",
      CAPABILITY,
      "/api/v1/acp",
      {
        "tailscale-user-login": LOGIN,
        "tailscale-app-capabilities": `${CAPABILITY}`,
      },
      { kind: "refused", status: 403, code: "forbidden" },
    ],
    [
      "a capability whose value is not a list",
      CAPABILITY,
      "/api/v1/acp",
      {
        "tailscale-user-login": LOGIN,
        "tailscale-app-capabilities": JSON.stringify({ [CAPABILITY]: true }),
      },
      { kind: "refused", status: 403, code: "forbidden" },
    ],
    [
      "a capability header that is a list",
      CAPABILITY,
      "/api/v1/acp",
      {
        "tailscale-user-login": LOGIN,
        "tailscale-app-capabilities": JSON.stringify([CAPABILITY]),
      },
      { kind: "refused", status: 403, code: "forbidden" },
    ],
    [
      "no login, though the capability arrives",
      CAPABILITY,
      "/api/v1/acp",
      { "tailscale-app-capabilities": GRANTED },
      { kind: "refused", status: 401, code: "unauthenticated" },
    ],
    [
      "an empty login",
      CAPABILITY,
      "/api/v1/acp",
      { "tailscale-user-login": " ", "tailscale-app-capabilities": GRANTED },
      { kind: "refused", status: 401, code: "unauthenticated" },
    ],
    [
      "a Funnel request, even with a login and the capability",
      CAPABILITY,
      "/api/v1/acp",
      {
        "tailscale-funnel-request": "?1",
        "tailscale-user-login": LOGIN,
        "tailscale-app-capabilities": GRANTED,
      },
      { kind: "refused", status: 401, code: "unauthenticated" },
    ],
    [
      "liveness, with no identity at all",
      CAPABILITY,
      "/api/v1/healthz",
      {},
      { kind: "open" },
    ],
    [
      "the view identity keys, with no identity at all",
      CAPABILITY,
      "/api/v1/mcp-apps/keys",
      {},
      { kind: "open" },
    ],
    [
      "readiness, which is not open",
      CAPABILITY,
      "/api/v1/readyz",
      {},
      { kind: "refused", status: 401, code: "unauthenticated" },
    ],
    [
      "any login, with no capability configured",
      undefined,
      "/api/v1/acp",
      { "tailscale-user-login": LOGIN },
      { kind: "operator", principalId: "operator:dana@example.com" },
    ],
    [
      "no login, a tagged device's request, with no capability configured",
      undefined,
      "/api/v1/acp",
      {},
      { kind: "refused", status: 401, code: "unauthenticated" },
    ],
    [
      "a Funnel request with a login, with no capability configured",
      undefined,
      "/api/v1/acp",
      { "tailscale-funnel-request": "?1", "tailscale-user-login": LOGIN },
      { kind: "refused", status: 401, code: "unauthenticated" },
    ],
    [
      "liveness, with no capability configured",
      undefined,
      "/api/v1/healthz",
      {},
      { kind: "open" },
    ],
  ])("judges %s", (_case, capability, pathname, headers, expected) => {
    expect(
      tailnetIdentity({ pathname, headers: new Headers(headers) }, capability)
    ).toEqual(expected)
  })
})

describe("operator tailnet endpoint check", () => {
  it.each([
    ["no login", {}, 401],
    ["a login without the capability", { "tailscale-user-login": LOGIN }, 403],
  ])("refuses %s and records no operator", async (_case, headers, status) => {
    const principals = createOperatorPrincipals()
    const request = new Request("http://127.0.0.1/api/v1/acp", { headers })
    const response = principals.identifyTailnet(CAPABILITY)(request)
    expect(response?.status).toBe(status)
    expect(principals.principalOf(request)).toBe(OPERATOR_PRINCIPAL)
  })

  it("records the granted login for that request only", () => {
    const principals = createOperatorPrincipals()
    const granted = new Request("http://127.0.0.1/api/v1/acp", {
      headers: {
        "tailscale-user-login": LOGIN,
        "tailscale-app-capabilities": GRANTED,
      },
    })
    expect(principals.identifyTailnet(CAPABILITY)(granted)).toBeUndefined()
    expect(principals.principalOf(granted)).toBe("operator:dana@example.com")
  })
})
