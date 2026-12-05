import { HGW_API_PREFIX } from "../../protocol/acp"
import {
  TAILSCALE_STATE_PATH,
  TailscaleStateSchema,
  type TailscaleState,
} from "../../protocol/tailscale"
import { loadGatewayConfig, nodeConfigFileAccess } from "../config-file"
import { sleep as wait } from "../grace"
import { loopbackUrl } from "./serve"
import type { GatewayCliDependencies } from "./types"

/** How often `tailscale login` reads the node's state until it runs. */
const LOGIN_POLL_MS = 2_000
/** How long `tailscale login` waits for the node to run. */
const LOGIN_TIMEOUT_MS = 15 * 60_000

export type TailscaleFlags = { config?: string }

export type TailscaleLoginOptions = {
  pollMs?: number
  timeoutMs?: number
}

const NOT_CONFIGURED =
  "Tailscale is not configured: add a tailscale block to the configuration, with operator.mode or guest.mode set to serve or funnel, and restart the gateway"

/**
 * The operator listener's direct address, from the configuration file the
 * flag or `HARNESS_GW_CONFIG_FILE` names. Like `invite`, the file is never
 * discovered.
 */
async function directAddress(
  flags: TailscaleFlags,
  dependencies: GatewayCliDependencies
) {
  const config = await loadGatewayConfig({
    flag: flags.config,
    getenv: dependencies.getenv,
    discover: false,
    ...nodeConfigFileAccess(dependencies),
  })
  return loopbackUrl(config.listen.host, config.listen.port)
}

/** The node's state, read from the operator listener at `address`. */
async function readState(
  address: string,
  fetchImpl: typeof fetch
): Promise<TailscaleState> {
  let response: Response
  try {
    response = await fetchImpl(
      `${address}${HGW_API_PREFIX}${TAILSCALE_STATE_PATH}`,
      { headers: { accept: "application/json" } }
    )
  } catch {
    throw new Error(`The gateway is unreachable at ${address}`)
  }
  if (!response.ok)
    throw new Error(
      `The gateway at ${address} answered the Tailscale state with HTTP ${response.status}`
    )
  const parsed = TailscaleStateSchema.safeParse(
    await response.json().catch(() => undefined)
  )
  if (!parsed.success)
    throw new Error(
      `The gateway at ${address} answered an invalid Tailscale state`
    )
  return parsed.data
}

/** One state as a person reads it, one line each. */
export function describeTailscaleState(state: TailscaleState) {
  switch (state.state) {
    case "off":
      return "Tailscale: not configured (the configuration has no tailscale block)"
    case "starting":
      return "Tailscale: starting"
    case "needs_login":
      return state.loginUrl
        ? `Tailscale: waiting for sign-in\nOpen this link to approve the gateway on your tailnet:\n  ${state.loginUrl}`
        : "Tailscale: waiting for sign-in"
    case "running":
      return `Tailscale: connected at ${state.url ?? "(no address)"}`
    case "failed":
      return `Tailscale: failed: ${state.error ?? "unknown error"}`
  }
}

/** `harness-gw tailscale status`: prints the node's state once. */
export async function printTailscaleStatus(
  flags: TailscaleFlags,
  dependencies: GatewayCliDependencies
) {
  const writeOut =
    dependencies.writeOut ?? process.stdout.write.bind(process.stdout)
  const address = await directAddress(flags, dependencies)
  const state = await readState(address, dependencies.fetch ?? fetch)
  writeOut(`${describeTailscaleState(state)}\n`)
}

/**
 * `harness-gw tailscale login`: prints the sign-in link and reads the state
 * every `pollMs` until the node runs, then prints its address. A node that
 * already runs prints its address at once; one that is not configured, has
 * failed, or does not run within `timeoutMs` fails the command.
 */
export async function loginTailscale(
  flags: TailscaleFlags,
  dependencies: GatewayCliDependencies,
  {
    pollMs = LOGIN_POLL_MS,
    timeoutMs = LOGIN_TIMEOUT_MS,
  }: TailscaleLoginOptions = {}
) {
  const writeOut =
    dependencies.writeOut ?? process.stdout.write.bind(process.stdout)
  const sleep = dependencies.sleep ?? wait
  const fetchImpl = dependencies.fetch ?? fetch
  const address = await directAddress(flags, dependencies)
  let shownUrl: string | undefined
  let shownStarting = false
  for (let waited = 0; ; waited += pollMs) {
    const state = await readState(address, fetchImpl)
    switch (state.state) {
      case "off":
        throw new Error(NOT_CONFIGURED)
      case "failed":
        throw new Error(
          `The Tailscale node failed: ${state.error ?? "unknown error"}`
        )
      case "running":
        writeOut(`Connected: ${state.url ?? "(no address)"}\n`)
        return
      case "needs_login":
        if (state.loginUrl && state.loginUrl !== shownUrl) {
          shownUrl = state.loginUrl
          writeOut(
            `Open this link to approve the gateway on your tailnet:\n  ${state.loginUrl}\n`
          )
        }
        break
      case "starting":
        if (!shownStarting && shownUrl === undefined) {
          shownStarting = true
          writeOut("Waiting for the Tailscale node to start...\n")
        }
        break
    }
    if (waited >= timeoutMs)
      throw new Error(
        `The Tailscale node did not connect within ${Math.round(timeoutMs / 1_000)} s`
      )
    await sleep(pollMs)
  }
}
