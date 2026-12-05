import { z } from "zod"

/**
 * The embedded Tailscale node's latest state, as `GET /api/v1/tailscale`
 * answers it on the operator listener:
 *
 * - `off`: the configuration has no `tailscale` block, or no listener on the
 *   tailnet, so no node runs.
 * - `starting`: the node is starting, or is between states.
 * - `needs_login`: the node waits for a person to approve it at `loginUrl`,
 *   the sign-in URL the node itself returned.
 * - `running`: the node is on the tailnet; `url` is `https://<its DNS name>`.
 * - `failed`: the node could not start, or stopped answering; `error` says why
 *   in a short message that never carries a credential.
 */
export const TailscaleStateSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("off") }),
  z.strictObject({ state: z.literal("starting") }),
  z.strictObject({
    state: z.literal("needs_login"),
    loginUrl: z.url({ protocol: /^https$/u }).optional(),
  }),
  z.strictObject({
    state: z.literal("running"),
    url: z.url({ protocol: /^https$/u }).optional(),
  }),
  z.strictObject({
    state: z.literal("failed"),
    error: z.string().max(256).optional(),
  }),
])
export type TailscaleState = z.infer<typeof TailscaleStateSchema>

/** The route that answers the node's state, below `/api/v1`. */
export const TAILSCALE_STATE_PATH = "/tailscale"
/** The route that redirects to the node's sign-in URL, below `/api/v1`. */
