import { z } from "zod"

import type { Logger } from "../../lifecycle"
import { sleep as wait } from "../grace"
import type { TailscaleLibrary } from "./library"
import type { ServeConfig } from "./serve-config"

/** How often a starting node's status is read until it runs. */
const STATUS_POLL_MS = 1_000
/** How long a failed serve config waits before it is set again. */
const SERVE_CONFIG_RETRY_MS = 5_000

/** The part of the node's status the gateway reads. */
const StatusSchema = z.object({
  BackendState: z.string(),
  AuthURL: z.string().optional(),
  Self: z.object({ DNSName: z.string().optional() }).nullish(),
})

export type TailscaleNodeOptions = {
  library: TailscaleLibrary
  hostname: string
  stateDir: string
  /** Signs the node in on its first start; absent, a person follows the sign-in URL. */
  authKey?: string
  /** The Serve configuration for the node's DNS name. */
  serveConfig(dnsName: string): ServeConfig
  /** The node runs under `dnsName`; called before its serve config is set. */
  onRunning?(dnsName: string): void
  logger: Logger
  fetch?: typeof fetch
  sleep?: (ms: number) => Promise<void>
  pollMs?: number
  retryMs?: number
}

export type TailscaleNode = {
  /** Settles once the serve config is set, or when the node is closed first. */
  readonly ready: Promise<void>
  /** Closes the node once, however often it is called. */
  close(): void
}

/**
 * Starts the embedded node and, in the background, waits for it to run, then
 * sets its serve config through the LocalAPI, retrying until it holds. The
 * serve config is set on every start rather than trusted from the state
 * directory, so the file's listener modes are always what the node serves. A
 * node that needs a person to sign in logs the sign-in URL alone, never its
 * status.
 */
export function startTailscaleNode(
  options: TailscaleNodeOptions
): TailscaleNode {
  const {
    library,
    logger,
    fetch: fetchImpl = fetch,
    sleep = wait,
    pollMs = STATUS_POLL_MS,
    retryMs = SERVE_CONFIG_RETRY_MS,
  } = options
  const node = library.create()
  library.setDir(node, options.stateDir)
  library.setHostname(node, options.hostname)
  if (options.authKey !== undefined) library.setAuthKey(node, options.authKey)
  library.start(node)
  logger.info({ hostname: options.hostname }, "tailscale.node.started")

  let closed = false

  const running = async () => {
    let shownUrl: string | undefined
    while (!closed) {
      try {
        const status = StatusSchema.parse(library.status(node))
        const dnsName = status.Self?.DNSName?.replace(/\.$/u, "")
        if (status.BackendState === "Running" && dnsName) return dnsName
        if (status.AuthURL && status.AuthURL !== shownUrl) {
          shownUrl = status.AuthURL
          logger.warn({ url: status.AuthURL }, "tailscale.sign_in_required")
        }
      } catch (err) {
        logger.warn({ err }, "tailscale.status.failed")
      }
      await sleep(pollMs)
    }
    return undefined
  }

  const setServeConfig = async (dnsName: string) => {
    const { address, localApiCredential } = library.loopback(node)
    const response = await fetchImpl(
      `http://${address}/localapi/v0/serve-config`,
      {
        method: "POST",
        headers: {
          "sec-tailscale": "localapi",
          authorization: `Basic ${Buffer.from(`:${localApiCredential}`).toString("base64")}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(options.serveConfig(dnsName)),
      }
    )
    if (!response.ok)
      throw new Error(`serve config refused with status ${response.status}`)
  }

  const ready = (async () => {
    const dnsName = await running()
    if (dnsName === undefined) return
    logger.info({ dnsName }, "tailscale.node.running")
    options.onRunning?.(dnsName)
    while (!closed) {
      try {
        await setServeConfig(dnsName)
        logger.info({ dnsName }, "tailscale.serve_config.set")
        return
      } catch (err) {
        logger.warn({ err, retryMs }, "tailscale.serve_config.failed")
        await sleep(retryMs)
      }
    }
  })()

  return {
    ready,
    close() {
      if (closed) return
      closed = true
      try {
        library.close(node)
      } catch (err) {
        logger.warn({ err }, "tailscale.node.close_failed")
      }
    },
  }
}
