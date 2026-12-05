import { z } from "zod"

import type { TailscaleState } from "../../protocol/tailscale"

/** The part of the node's status (`ipnstate.Status`) the gateway reads. */
export const StatusSchema = z.object({
  BackendState: z.string(),
  AuthURL: z.string().optional(),
  Self: z.object({ DNSName: z.string().optional() }).nullish(),
})
export type TailscaleStatus = z.infer<typeof StatusSchema>

/** The longest `error` a failed state carries. */
const ERROR_MAX = 200

/** `value` when it is an https URL with no credentials in it, else undefined. */
export function httpsUrl(value: string | undefined) {
  if (value === undefined) return undefined
  try {
    const url = new URL(value)
    return url.protocol === "https:" && !url.username && !url.password
      ? url.href
      : undefined
  } catch {
    return undefined
  }
}

/**
 * The state one status reading shows. A node is `running` once it reports
 * `Running` under a DNS name; `needs_login` once it has handed out an https
 * sign-in URL and is not running; every other reading, a node that needs a
 * login but has no URL yet included, is `starting`. Only the node's own
 * AuthURL ever becomes `loginUrl`.
 */
export function stateFromStatus(status: TailscaleStatus): TailscaleState {
  const dnsName = status.Self?.DNSName?.replace(/\.$/u, "")
  if (status.BackendState === "Running" && dnsName)
    return { state: "running", url: `https://${dnsName}` }
  const loginUrl = httpsUrl(status.AuthURL)
  if (loginUrl) return { state: "needs_login", loginUrl }
  return { state: "starting" }
}

/**
 * A failed state whose `error` is `err`'s message, one line, cut short, with
 * every one of `secrets` masked, so neither the auth key nor the LocalAPI
 * credential can reach a client.
 */
export function failedState(
  err: unknown,
  secrets: readonly (string | undefined)[] = []
): TailscaleState {
  let message = err instanceof Error ? err.message : String(err)
  for (const secret of secrets)
    if (secret) message = message.replaceAll(secret, "[redacted]")
  message = message.replace(/\p{Cc}+/gu, " ").trim()
  return {
    state: "failed",
    error: (message || "tailscale node failed").slice(0, ERROR_MAX),
  }
}
