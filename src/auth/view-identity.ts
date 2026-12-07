import { randomUUID } from "node:crypto"

import { exportJWK, generateKeyPair, SignJWT, type JSONWebKeySet } from "jose"

import {
  VIEW_IDENTITY_ALGORITHM,
  VIEW_IDENTITY_ISSUER,
  ViewIdentityClaimsSchema,
  type ViewIdentity,
  type ViewIdentityClaims,
} from "../../protocol/view-identity"

/**
 * View identities (`protocol/view-identity.ts`): EdDSA JWTs that tell an MCP
 * App server who opened a tool call's view. One Ed25519 key pair per
 * process, under a random `kid`, signs them; only its public half leaves the
 * process. A restart signs under a new key, which a verifier fetches when it
 * meets the new `kid`.
 */

export type ViewIdentityService = {
  /** A token for `claims`, signed now under `iss` `harness-gw`. */
  mint(claims: Omit<ViewIdentityClaims, "iss" | "iat">): Promise<ViewIdentity>
  /** The public key alone, as a JWKS. */
  jwks(): Promise<JSONWebKeySet>
}

export function createViewIdentityService(
  options: { now?: () => number } = {}
): ViewIdentityService {
  const clock = options.now ?? Date.now
  const kid = randomUUID()
  // Generated on first use, once: the pair is shared by every caller after.
  let pair: ReturnType<typeof generateKeyPair> | undefined
  const keys = () =>
    (pair ??= generateKeyPair(VIEW_IDENTITY_ALGORITHM, { crv: "Ed25519" }))
  return {
    async mint(claims) {
      const payload = ViewIdentityClaimsSchema.parse({
        ...claims,
        iss: VIEW_IDENTITY_ISSUER,
        iat: Math.floor(clock() / 1_000),
      })
      const token = await new SignJWT(payload)
        .setProtectedHeader({ alg: VIEW_IDENTITY_ALGORITHM, kid })
        .sign((await keys()).privateKey)
      return { token, expiresAt: new Date(payload.exp * 1_000).toISOString() }
    },

    async jwks() {
      const { kty, crv, x } = await exportJWK((await keys()).publicKey)
      return {
        keys: [{ kty, crv, x, kid, alg: VIEW_IDENTITY_ALGORITHM, use: "sig" }],
      }
    },
  }
}
