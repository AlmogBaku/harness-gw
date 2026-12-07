import { z } from "zod"

/**
 * A view identity: who opened an MCP App tool call's view, in which Session,
 * and which of the call's files the view was offered, signed by the gateway
 * as a short EdDSA JWT. The page hands the token to its view, the view passes
 * it to its own server as a tool argument, and the server verifies it against
 * the gateway's public keys (`createViewIdentityVerifier`,
 * `@harness-gw/sdk/node`), since a runtime forwards a view's `tools/call` with
 * only its name and arguments. It names no App's own concepts: any MCP App
 * server may read it.
 */

/** Every view identity's `iss`. */
export const VIEW_IDENTITY_ISSUER = "harness-gw"

/** The one JWS algorithm a view identity is signed with. */
export const VIEW_IDENTITY_ALGORITHM = "EdDSA"

/**
 * Where every listener serves the gateway's public keys, as a JWKS, to any
 * request: no login, invitation, or tailnet identity is asked for.
 */
export const MCP_APP_KEYS_PATH = "/api/v1/mcp-apps/keys"

/** The longest token a view identity carries, and a verifier reads. */
export const MAX_VIEW_IDENTITY_TOKEN_LENGTH = 65_536

/** An id of 16 lowercase hex digits, as `artifactFileId` writes one. */
const Hex16Schema = z.string().regex(/^[0-9a-f]{16}$/u)

/**
 * A view's identity as its files carry it (`McpAppFiles.identity`): the
 * token, and when it expires, which is when the files' addresses do.
 * Renewing the files renews it.
 */
export const ViewIdentitySchema = z.strictObject({
  token: z.string().min(1).max(MAX_VIEW_IDENTITY_TOKEN_LENGTH),
  expiresAt: z.iso.datetime(),
})
export type ViewIdentity = z.infer<typeof ViewIdentitySchema>

/**
 * A verified view identity's claims. A claim a later gateway adds is
 * dropped, never refused.
 */
export const ViewIdentityClaimsSchema = z.object({
  iss: z.literal(VIEW_IDENTITY_ISSUER),
  /**
   * The server the view's call reached, as the gateway's configuration names
   * it; `aos-ui` for any name a harness gives the `aos-ui` server.
   */
  aud: z.string().min(1),
  /**
   * Who opened the view: `operator` on an operator listener's direct path,
   * `operator:<login>` on its tailnet path, `guest:<token id>` for a guest.
   */
  sub: z.string().min(1),
  /** The Agent the view's Session belongs to. */
  agent: z.string().min(1),
  /**
   * The Session, alike for its operator and every guest invited to it, which
   * name it apart: 16 hex digits of a hash of the native Session.
   */
  session: Hex16Schema,
  /** The Session's title, only where the listener shows it. */
  sessionTitle: z.string().min(1).optional(),
  /**
   * Each argument naming a file the view may read, to that file's
   * `artifactFileId` (`@harness-gw/sdk/node`) of its path as the call wrote it.
   */
  files: z.record(z.string(), Hex16Schema),
  /** When it was signed, in Unix seconds. */
  iat: z.number().int().min(0),
  /** When it expires, in Unix seconds: when the view's file addresses do. */
  exp: z.number().int().min(0),
})
export type ViewIdentityClaims = z.infer<typeof ViewIdentityClaimsSchema>
