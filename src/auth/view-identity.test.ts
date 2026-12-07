import { describe, expect, it } from "vitest"

import { createViewIdentityVerifier } from "../../protocol/node"
import {
  createViewIdentityService,
  type ViewIdentityService,
} from "./view-identity"

const NOW = Date.UTC(2026, 0, 1)
const KEYS = "http://127.0.0.1:4100/api/v1/mcp-apps/keys"
/** A keys URL whose listener is down. */
const DOWN = "http://127.0.0.1:4200/api/v1/mcp-apps/keys"
const claims = {
  aud: "aos-ui",
  sub: "operator",
  agent: "researcher",
  session: "0123456789abcdef",
  files: { path: "69749e306120414a" },
  exp: NOW / 1_000 + 600,
}
const verified = { ...claims, iss: "harness-gw", iat: NOW / 1_000 }

/** One gateway process's key pair, which a restart replaces. */
function gatewayKeys() {
  return { current: createViewIdentityService({ now: () => NOW }) }
}

/**
 * An `aos-ui` server's verifier of `gateway`'s identities, on a clock the
 * case moves, recording each keys URL it fetches.
 */
function serverVerifier(
  gateway: { current: ViewIdentityService },
  keysUrls = [KEYS]
) {
  let at = NOW
  const fetched: string[] = []
  const verifier = createViewIdentityVerifier({
    keysUrls,
    audience: "aos-ui",
    now: () => at,
    fetch: async (url) => {
      fetched.push(url)
      return url === KEYS
        ? Response.json(await gateway.current.jwks())
        : new Response(null, { status: 503 })
    },
  })
  return {
    verifier,
    fetched,
    advance: (ms: number) => {
      at += ms
    },
  }
}

/** `token` claiming another principal under its own signature. */
function tampered(token: string) {
  const [header, payload, signature] = token.split(".")
  const forged = {
    ...(JSON.parse(Buffer.from(payload!, "base64url").toString()) as object),
    sub: "guest:other",
  }
  return [
    header,
    Buffer.from(JSON.stringify(forged)).toString("base64url"),
    signature,
  ].join(".")
}

describe("view identity verifier", () => {
  it("accepts a gateway's identity from the first keys URL that answers, and a restarted gateway's once 10 s have passed", async () => {
    const gateway = gatewayKeys()
    const { verifier, fetched, advance } = serverVerifier(gateway, [DOWN, KEYS])

    const { token } = await gateway.current.mint(claims)

    expect(await verifier.verify(token)).toEqual(verified)
    expect(fetched).toEqual([DOWN, KEYS])
    // The gateway restarts, under a new key.
    gateway.current = createViewIdentityService({ now: () => NOW })
    const restarted = (await gateway.current.mint(claims)).token
    expect(await verifier.verify(restarted)).toBeUndefined()
    expect(fetched).toHaveLength(2)
    advance(10_000)
    expect(await verifier.verify(restarted)).toEqual(verified)
    expect(fetched).toEqual([DOWN, KEYS, DOWN, KEYS])
  })

  it.each<[string, (gateway: ViewIdentityService) => Promise<unknown>, number]>(
    [
      ["no token", async () => undefined, 1],
      [
        "a bad signature",
        async (gateway) => tampered((await gateway.mint(claims)).token),
        1,
      ],
      [
        "an expired token",
        async (gateway) =>
          (await gateway.mint({ ...claims, exp: NOW / 1_000 + 5 })).token,
        1,
      ],
      [
        "another server's token",
        async (gateway) =>
          (await gateway.mint({ ...claims, aud: "search" })).token,
        1,
      ],
      [
        "a key the gateway never served, after one refetch",
        async () =>
          (await createViewIdentityService({ now: () => NOW }).mint(claims))
            .token,
        2,
      ],
    ]
  )("refuses %s", async (_, token, fetches) => {
    const gateway = gatewayKeys()
    const { verifier, fetched, advance } = serverVerifier(gateway)
    // The verifier holds the gateway's keys, which it may fetch again now.
    expect(
      await verifier.verify((await gateway.current.mint(claims)).token)
    ).toEqual(verified)
    advance(10_000)
    const refused = await token(gateway.current)

    expect(await verifier.verify(refused)).toBeUndefined()
    expect(await verifier.verify(refused)).toBeUndefined()
    expect(fetched).toHaveLength(fetches)
  })
})
