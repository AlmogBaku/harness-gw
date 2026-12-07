import { createHash } from "node:crypto"
import { posix } from "node:path"

import { createLocalJWKSet, errors, jwtVerify, type JSONWebKeySet } from "jose"

import {
  MAX_VIEW_IDENTITY_TOKEN_LENGTH,
  VIEW_IDENTITY_ALGORITHM,
  VIEW_IDENTITY_ISSUER,
  ViewIdentityClaimsSchema,
  type ViewIdentityClaims,
} from "./view-identity"

export type { ViewIdentityClaims } from "./view-identity"

/**
 * `@harness-gw/sdk/node`: the identities a server derives, once each, for the
 * gateway and an MCP server alike, and the check an MCP server makes of a
 * view identity. A browser only compares them, so this entry is apart from
 * `@harness-gw/sdk/protocol`, which loads anywhere.
 */

const sha256Hex = (value: string) =>
  createHash("sha256").update(value).digest("hex")

/**
 * A URL as the gateway keeps it: its WHATWG serialization with no trailing
 * slash, so `HTTPS://Example.com:443/mcp/` reads as `https://example.com/mcp`.
 * Throws for anything that is no URL.
 */
export function canonicalUrl(url: string | URL): string {
  return new URL(url).href.replace(/\/$/u, "")
}

/**
 * The first label of an MCP App view's stable origin (`_meta.ui.domain`): the
 * first 32 hex digits of a SHA-256 of the MCP server's URL the gateway dials,
 * in its `canonicalUrl` form; for a URL already in that form, such as
 * `https://example.com/mcp`, Claude's published format. A server declares
 * `<key>.<the host's domain>`; the gateway keeps that `domain` only when its
 * first label is this key of the URL it dialed, however either wrote it.
 */
export function mcpAppStableOriginKey(url: string): string {
  return sha256Hex(canonicalUrl(url)).slice(0, 32)
}

/**
 * A file's identity in a viewer's result: the first 16 hex digits of a
 * SHA-256 of its normalized POSIX path. However a file is shown, it carries
 * the same `fileId`, and the result never carries the path.
 */
export function artifactFileId(path: string): string {
  return sha256Hex(posix.normalize(path)).slice(0, 16)
}

/** The least time between two fetches of the gateway's keys. */
const KEYS_REFETCH_MS = 10_000

export type ViewIdentityVerifierOptions = {
  /**
   * Where the gateway serves its keys (`MCP_APP_KEYS_PATH` on a listener), in
   * the order to try them: the first that answers 200 is read.
   */
  keysUrls: readonly string[]
  /**
   * This server's name as the gateway names the calls it answers, a view
   * identity's `aud`: `aos-ui` for the `aos-ui` server.
   */
  audience: string
  /** Fetches one keys URL; the global `fetch` by default. */
  fetch?: (url: string) => Promise<Response>
  /** The time, in Unix milliseconds; `Date.now` by default. */
  now?: () => number
}

export type ViewIdentityVerifier = {
  /**
   * The claims of `token`, a view identity this server's view passed it, or
   * `undefined` for anything else: no token, one signed by no key the
   * gateway serves or with another algorithm, one for another audience, an
   * expired one, or claims that do not parse.
   */
  verify(token: unknown): Promise<ViewIdentityClaims | undefined>
}

/**
 * Verifies the view identities a gateway signs (`ViewIdentityClaimsSchema`).
 * The gateway's keys are fetched on the first token and kept; a token under a
 * key not among them, as after the gateway restarts, fetches them once more,
 * at most once per 10 s. A fetch no URL answers keeps the keys held before.
 * Nothing is logged, a token least of all.
 */
export function createViewIdentityVerifier({
  keysUrls,
  audience,
  fetch: fetchKeys = (url) => fetch(url),
  now = Date.now,
}: ViewIdentityVerifierOptions): ViewIdentityVerifier {
  let keys: ReturnType<typeof createLocalJWKSet> | undefined
  let fetchedAt: number | undefined
  let fetching: Promise<void> | undefined

  /** The keys the first URL to answer 200 serves, if any URL does. */
  async function fetchFirst() {
    for (const url of keysUrls) {
      try {
        const response = await fetchKeys(url)
        if (response.status !== 200) {
          await response.body?.cancel()
          continue
        }
        // A body that is no JWKS throws here, and the next URL is tried.
        keys = createLocalJWKSet((await response.json()) as JSONWebKeySet)
        return
      } catch {
        // The next URL may answer.
      }
    }
  }

  /** Fetches the keys again unless it did in the last 10 s; one fetch at a time. */
  function refetch() {
    const at = now()
    if (
      fetching ||
      (fetchedAt !== undefined && at - fetchedAt < KEYS_REFETCH_MS)
    )
      return fetching
    fetchedAt = at
    fetching = fetchFirst().finally(() => {
      fetching = undefined
    })
    return fetching
  }

  /** The token's claims, `unknown` when no key held has its `kid`. */
  async function verified(token: string) {
    if (!keys) return "unknown" as const
    try {
      const { payload } = await jwtVerify(token, keys, {
        algorithms: [VIEW_IDENTITY_ALGORITHM],
        issuer: VIEW_IDENTITY_ISSUER,
        audience,
        currentDate: new Date(now()),
        requiredClaims: ["iat", "exp"],
      })
      return ViewIdentityClaimsSchema.safeParse(payload).data
    } catch (error) {
      return error instanceof errors.JWKSNoMatchingKey
        ? ("unknown" as const)
        : undefined
    }
  }

  return {
    async verify(token) {
      if (
        typeof token !== "string" ||
        token.length === 0 ||
        token.length > MAX_VIEW_IDENTITY_TOKEN_LENGTH
      )
        return undefined
      const first = await verified(token)
      if (first !== "unknown") return first
      await refetch()
      const second = await verified(token)
      return second === "unknown" ? undefined : second
    },
  }
}
