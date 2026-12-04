/**
 * Forking a Hermes Session: `session.mutate` `branch`, the one native write
 * the fork action and a typed `/branch` share. Hermes copies the conversation
 * into a new stored Session, which it keeps listed, and leaves the original as
 * it was; its CLI `/branch` is the path that ends the original, so nothing
 * here goes through the slash worker. Hermes attaches the forking socket to
 * the new Session, as a create does, so the fork releases that viewer.
 */
import {
  HermesRpcRejectedError,
  HermesRpcUncertainError,
  throwUnavailable,
  type HermesLog,
  type HermesRpcTransport,
} from "./gateway"
import { bindingRefused, isFenceRefusal } from "./attachment-registry"
import { isRecord, nativeId, sessionParams, trimmedText } from "./native"
import { publicDetail } from "./run-failures"

/** What Hermes forked a Session into. */
export type HermesBranch = {
  /** The new Session's stored id, the one it is listed and resumed by. */
  storedSessionId: string
  title?: string
}

/**
 * Hermes may have stored the fork without answering for it: the answer was
 * lost, or named no Session. Reconcile with the Session list before forking
 * again.
 */
export class HermesForkUncertainError extends Error {
  constructor(options?: ErrorOptions) {
    super("Hermes may have forked the Session", options)
    this.name = "HermesForkUncertainError"
  }
}

/** Hermes refused the fork as asked; the same fork meets the same refusal. */
export class HermesForkRefusedError extends Error {
  constructor(
    /** Hermes' own words for the refusal, bounded. */
    readonly detail: string | undefined,
    options?: ErrorOptions
  ) {
    super("Hermes refused to fork the Session", options)
    this.name = "HermesForkRefusedError"
  }
}

/**
 * The Session moved since the numbers the fork presented. A fork is never
 * sent again on its own: the operator decides on the Session as it now is.
 */
export class HermesForkConflictError extends Error {
  constructor(options?: ErrorOptions) {
    super("The Session changed before Hermes could fork it", options)
    this.name = "HermesForkConflictError"
  }
}

/** A fenced `session.mutate` of the Session being forked. */
export type HermesSessionMutation = (
  operation: string,
  payload: Readonly<Record<string, unknown>>
) => Promise<Readonly<Record<string, unknown>>>

/**
 * Forks the Session `mutate` writes to, under `name` or the title Hermes
 * derives from the original's, then releases the viewer Hermes attached this
 * socket to the fork with; the fork's stored row stays resumable. A refusal
 * saying the binding no longer holds is rethrown as it is, so the caller
 * rebinds and forks again: nothing was written.
 */
export async function branchSession(
  transport: Pick<HermesRpcTransport, "request">,
  mutate: HermesSessionMutation,
  profile: string,
  options: {
    /** The fork's title; Hermes derives one from the original's without it. */
    name?: string
    log?: HermesLog
  } = {}
): Promise<HermesBranch> {
  let receipt: Readonly<Record<string, unknown>>
  try {
    receipt = await mutate(
      "branch",
      options.name ? { title: options.name } : {}
    )
  } catch (error) {
    if (error instanceof HermesRpcUncertainError)
      throw new HermesForkUncertainError({ cause: error })
    if (error instanceof HermesRpcRejectedError) {
      options.log?.warn(
        {
          method: "session.mutate",
          code: error.code,
          ...(error.reason ? { reason: error.reason } : {}),
        },
        "hermes.native.rejected"
      )
      if (bindingRefused(error)) throw error
      if (isFenceRefusal(error))
        throw new HermesForkConflictError({ cause: error })
      if (error.reason === "invalid_params")
        throw new HermesForkRefusedError(publicDetail(error.nativeMessage), {
          cause: error,
        })
    }
    throwUnavailable(error)
  }
  const storedSessionId = nativeId(receipt.branched_session_id, 256)
  // Hermes answered for a fork it made: one whose id cannot be read may stand.
  if (!storedSessionId) throw new HermesForkUncertainError()
  const title =
    (await releaseFork(transport, storedSessionId, profile, options.log)) ??
    options.name
  return { storedSessionId, ...(title ? { title } : {}) }
}

/**
 * Releases the viewer Hermes attached this socket to the fork with
 * (`session.detach` needs its subscription id, which only a resume of the
 * fork names), and answers the fork's title from that resume. Best effort:
 * the socket's close releases the viewer anyway, and the fork stays stored.
 */
async function releaseFork(
  transport: Pick<HermesRpcTransport, "request">,
  storedSessionId: string,
  profile: string,
  log: HermesLog | undefined
) {
  let title: string | undefined
  try {
    const fork = { agentId: profile, providerSessionId: storedSessionId }
    const attached = await transport.request("session.resume", {
      omit_messages: true,
      ...sessionParams(fork),
    })
    if (!isRecord(attached)) return undefined
    title = isRecord(attached.info)
      ? trimmedText(attached.info.title)
      : undefined
    const subscriptionId = nativeId(attached.subscription_id, 256)
    if (subscriptionId)
      await transport.request("session.detach", {
        subscription_id: subscriptionId,
        ...sessionParams(fork),
      })
  } catch (err) {
    log?.warn({ err }, "hermes.fork.release_failed")
  }
  return title
}
