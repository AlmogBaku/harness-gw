import type { Logger } from "../../lifecycle"
import type { TailscaleState } from "../../protocol/tailscale"
import { sleep as wait } from "../grace"
import type { TailscaleLibrary } from "./library"
import type { ServeConfig } from "./serve-config"
import { failedState, StatusSchema, stateFromStatus } from "./state"
import type { AsyncTailscaleLibrary } from "./worker-library"

/** How often the node's status is read, for the node's whole life. */
const STATUS_POLL_MS = 1_000
/** How long a failed serve config waits before it is set again. */
const SERVE_CONFIG_RETRY_MS = 5_000
/**
 * How many status reads in a row may fail, each a library error or a worker
 * call past its timeout, before the node reads as `failed`.
 */
const STATUS_FAILURES_BEFORE_FAILED = 3
/** How long the first failed certificate fetch waits; each later wait doubles. */
const CERT_RETRY_MS = 2_000
/** How many certificate fetches may fail before the node reads as running anyway. */
const CERT_ATTEMPTS = 5
/**
 * How long a signed-out node waits for a sign-in URL after it asked for one
 * before it asks again; each later wait doubles, up to `LOGIN_RETRY_MAX_MS`.
 */
const LOGIN_RETRY_MS = 30_000
/** The longest wait between two asks for a sign-in URL. */
const LOGIN_RETRY_MAX_MS = 600_000

export type TailscaleNodeOptions = {
  /** The gateway hands in a worker's library; tests may hand in a direct one. */
  library: TailscaleLibrary | AsyncTailscaleLibrary
  hostname: string
  stateDir: string
  /** Signs the node in on its first start; absent, a person follows the sign-in URL. */
  authKey?: string
  /** The Serve configuration for the node's DNS name. */
  serveConfig(dnsName: string): ServeConfig
  /**
   * The node runs under `dnsName`; called before its serve config is set, on
   * the first start and again each time it runs after being signed out, when
   * the name may differ.
   */
  onRunning?(dnsName: string): void
  logger: Logger
  fetch?: typeof fetch
  sleep?: (ms: number) => Promise<void>
  pollMs?: number
  /** How long a failed serve config waits before it is set again. */
  retryMs?: number
  statusFailuresBeforeFailed?: number
  /** How long the first failed certificate fetch waits; each later wait doubles. */
  certRetryMs?: number
  /** How many certificate fetches may fail before the node reads as running anyway. */
  certAttempts?: number
  /** How long a signed-out node waits for a sign-in URL before it asks again. */
  loginRetryMs?: number
}

export type TailscaleNode = {
  /**
   * Settles once the serve config is first set and the certificate fetched
   * (or given up on), or when the node is closed first;
   * rejects when the node could not start. The node's status is still read
   * after it settles, until the node is closed.
   */
  readonly ready: Promise<void>
  /**
   * The node's latest state: `starting` until a status read says otherwise,
   * and while a running node sets its serve config and gets its HTTPS
   * certificate (`running` only once both are done or the fetches gave up),
   * `failed` when it could not start or when status reads fail
   * `statusFailuresBeforeFailed` times in a row, and the read state again
   * once one answers. A node signed out after it ran (removed in the admin
   * console, its key expired, or logged out) reads as `needs_login` with a
   * new sign-in URL, and as `running` again once it is signed back in.
   */
  state(): TailscaleState
  /**
   * Closes the node once, however often it is called; the promise settles,
   * never rejecting, when the library has answered.
   */
  close(): Promise<void>
}

/**
 * Starts the embedded node in the background, waits for it to run, then sets
 * its serve config through the LocalAPI, retrying until it holds. It keeps
 * reading the node's status for the node's life: a node signed out after it
 * ran asks the node for a sign-in URL, which the node's own start alone does
 * otherwise, and once signed back in it is brought up again under its DNS
 * name, which may have changed. The node
 * asks for no tag: it joins as whoever signs it in, or with its auth key's
 * tags, so a personal tailnet needs no policy edit. Every library call is
 * awaited, so nothing here waits on the library in step with its caller.
 * The serve config is set on every start rather than trusted from
 * the state directory, so the file's listener modes are always what the node
 * serves. A node that serves anything then fetches its HTTPS certificate, so
 * Let's Encrypt issuance happens before it reads as running rather than on
 * the first client's TLS handshake; one certificate covers every served port. A node that needs a person to sign in logs the sign-in URL alone,
 * never its status.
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
    statusFailuresBeforeFailed = STATUS_FAILURES_BEFORE_FAILED,
    certRetryMs = CERT_RETRY_MS,
    certAttempts = CERT_ATTEMPTS,
    loginRetryMs = LOGIN_RETRY_MS,
  } = options
  let closed = false
  let current: TailscaleState = { state: "starting" }
  /** What a failure's message must never show. */
  const secrets: (string | undefined)[] = [options.authKey]

  const created = (async () => await library.create())()
  const started = (async () => {
    const node = await created
    await library.setDir(node, options.stateDir)
    await library.setHostname(node, options.hostname)
    if (options.authKey !== undefined)
      await library.setAuthKey(node, options.authKey)
    await library.start(node)
    logger.info({ hostname: options.hostname }, "tailscale.node.started")
    return node
  })()

  /**
   * Sends one request to the node's LocalAPI, a JSON `body` with a POST,
   * discarding the answer; throws on any answer but a success.
   */
  const localApi = async (
    node: number,
    method: "GET" | "POST",
    path: string,
    body?: unknown
  ) => {
    const { address, localApiCredential } = await library.loopback(node)
    if (!secrets.includes(localApiCredential)) secrets.push(localApiCredential)
    const response = await fetchImpl(`http://${address}/localapi/v0/${path}`, {
      method,
      headers: {
        "sec-tailscale": "localapi",
        authorization: `Basic ${Buffer.from(`:${localApiCredential}`).toString("base64")}`,
        ...(method === "POST" ? { "content-type": "application/json" } : {}),
      },
      ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
    })
    await response.body?.cancel()
    if (!response.ok)
      throw new Error(
        `LocalAPI ${method} ${path} refused with status ${response.status}`
      )
  }

  /**
   * Fetches the node's certificate for `dnsName`, which has the node get one
   * from Let's Encrypt when it holds none; only the certificate, never its
   * key, is asked for. Retries with a doubling wait, and gives up after
   * `certAttempts` failures, logging why.
   */
  const fetchCertificate = async (node: number, dnsName: string) => {
    for (let attempt = 1; !closed; attempt += 1) {
      try {
        await localApi(node, "GET", `cert/${dnsName}?type=cert`)
        logger.info({ dnsName }, "tailscale.cert.ready")
        return
      } catch (err) {
        if (attempt >= certAttempts) {
          logger.warn(
            {
              err,
              dnsName,
              attempts: attempt,
              hint: "enable HTTPS certificates under DNS in the admin console",
            },
            "tailscale.cert.gave_up"
          )
          return
        }
        const waitMs = certRetryMs * 2 ** (attempt - 1)
        logger.warn({ err, retryMs: waitMs }, "tailscale.cert.failed")
        await sleep(waitMs)
      }
    }
  }

  /**
   * Brings a node that runs under `dnsName` up: hands the name on, sets the
   * serve config built for it, retrying until it holds, fetches its
   * certificate when it serves anything, then reads as `state`. The node
   * reads as starting meanwhile.
   */
  const bringUp = async (
    node: number,
    dnsName: string,
    state: TailscaleState
  ) => {
    current = { state: "starting" }
    logger.info({ dnsName }, "tailscale.node.running")
    options.onRunning?.(dnsName)
    const config = options.serveConfig(dnsName)
    while (!closed) {
      try {
        await localApi(node, "POST", "serve-config", config)
        logger.info({ dnsName }, "tailscale.serve_config.set")
        break
      } catch (err) {
        logger.warn({ err, retryMs }, "tailscale.serve_config.failed")
        await sleep(retryMs)
      }
    }
    if (Object.keys(config.TCP).length > 0)
      await fetchCertificate(node, dnsName)
    if (!closed) current = state
  }

  /**
   * Reads the node's status every `pollMs` until it is closed, bringing it up
   * each time it starts running under a DNS name it was not brought up under;
   * `onFirstUp` is called after the first. A node signed out after it ran,
   * which the node never asks a sign-in URL for itself, is asked for one once
   * it needs a login and has none, and asked again after a doubling wait
   * while none appears.
   */
  const watch = async (node: number, onFirstUp: () => void) => {
    let shownUrl: string | undefined
    let failures = 0
    /** The DNS name the node was brought up under; absent while it is not running. */
    let upAs: string | undefined
    let wasUp = false
    /** Since the last ask for a sign-in URL in this signed-out spell, if any. */
    let login: { sinceMs: number; waitMs: number } | undefined
    while (!closed) {
      let runningAs: { dnsName: string; state: TailscaleState } | undefined
      try {
        const status = StatusSchema.parse(await library.status(node))
        failures = 0
        const read = stateFromStatus(status)
        const dnsName = status.Self?.DNSName?.replace(/\.$/u, "")
        if (read.state === "running" && dnsName) {
          if (dnsName === upAs) current = read
          else runningAs = { dnsName, state: read }
        } else {
          if (upAs !== undefined) {
            upAs = undefined
            logger.warn(
              { backendState: status.BackendState },
              "tailscale.node.signed_out"
            )
          }
          current = read
          if (status.AuthURL && status.AuthURL !== shownUrl) {
            shownUrl = status.AuthURL
            logger.warn({ url: status.AuthURL }, "tailscale.sign_in_required")
          }
          if (wasUp && status.BackendState === "NeedsLogin" && !status.AuthURL)
            login = await askForLogin(node, login)
        }
      } catch (err) {
        logger.warn({ err }, "tailscale.status.failed")
        failures += 1
        if (failures >= statusFailuresBeforeFailed)
          current = failedState(err, secrets)
      }
      if (runningAs) {
        await bringUp(node, runningAs.dnsName, runningAs.state)
        upAs = runningAs.dnsName
        login = undefined
        if (!wasUp) onFirstUp()
        wasUp = true
      }
      if (closed) return
      await sleep(pollMs)
      if (login) login.sinceMs += pollMs
    }
  }

  /**
   * Asks the node to sign in interactively, which has it get a sign-in URL,
   * unless it already asked and the wait since has not passed; answers the
   * spell's ask record. A refused ask waits like one that brought no URL.
   */
  const askForLogin = async (
    node: number,
    asked: { sinceMs: number; waitMs: number } | undefined
  ) => {
    if (asked && asked.sinceMs < asked.waitMs) return asked
    try {
      await localApi(node, "POST", "login-interactive")
      logger.info({}, "tailscale.login.requested")
    } catch (err) {
      logger.warn({ err }, "tailscale.login.failed")
    }
    return {
      sinceMs: 0,
      waitMs: asked
        ? Math.min(asked.waitMs * 2, LOGIN_RETRY_MAX_MS)
        : loginRetryMs,
    }
  }

  let firstUp!: () => void
  const up = new Promise<void>((resolve) => {
    firstUp = resolve
  })
  const watching = (async () => {
    const node = await started.catch((err: unknown) => {
      current = failedState(err, secrets)
      throw err
    })
    await watch(node, firstUp)
  })()
  const ready = Promise.race([up, watching])

  let closing: Promise<void> | undefined
  return {
    ready,
    state: () => current,
    close() {
      closed = true
      closing ??= created
        .then((node) => library.close(node))
        .then(
          () => undefined,
          (err: unknown) => logger.warn({ err }, "tailscale.node.close_failed")
        )
      return closing
    },
  }
}
