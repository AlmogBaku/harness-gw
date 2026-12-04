/**
 * Which durable Sessions this socket has attached to Hermes' gateway, and what
 * the gateway numbers each by. This registry is deliberately private to the
 * Hermes adapter: callers only use durable Agent/Session identities and never
 * observe transport details.
 *
 * Observation is owned here. The registry subscribes once to the gateway's
 * event and connection hooks and keeps that subscription for its whole life, so
 * a redial never multiplies deliveries. Bindings survive a socket loss, so a
 * heal re-resumes them; they are dropped only when Hermes says the Session is
 * gone, and cleared when Hermes restarts.
 */
import { backoffDelay } from "../../../lifecycle"
import { withinGrace } from "../../grace"
import {
  HermesAuthenticationError,
  HermesRpcRejectedError,
  type HermesLog,
  type HermesRpcTransport,
} from "./gateway"
import { isRecord, nativeId, publicReason, sessionKey } from "./native"

export type HermesAttachmentScope = {
  agentId: string
  providerSessionId: string
  sessionId: string
}

export type HermesAttachment = HermesAttachmentScope & {
  /**
   * The id Hermes answered the Session's resume or create with, which every
   * call about it names. Hermes' gateway answers with the stored id, so this
   * is `providerSessionId`; the turn and question modules still thread it
   * under the name of the separate live id the old dashboard minted.
   */
  liveSessionId: string
}

/**
 * What Hermes' gateway numbers an attached Session by, as its resume or create
 * answered and later events and write receipts moved them: the fence a write
 * presents (`revision`, `executionGeneration`), the viewer this socket holds
 * (`subscriptionId`), and the replay cursor (`lastSequence` in `replayEpoch`).
 * `executionGeneration` is Hermes' `execution_generation`; plain "generation"
 * already names a socket generation, a registry generation and a turn's
 * assistant generation in this adapter.
 */
export type HermesSessionNumbers = {
  revision: number
  executionGeneration: number
  subscriptionId: string
  lastSequence: number
  replayEpoch: string
}

/** What a resume or a create bound a durable Session to. */
export type HermesBinding = {
  liveSessionId: string
  running?: boolean
  /** Absent where the answer carried no usable numbers. */
  numbers?: HermesSessionNumbers
}

/**
 * What an observer of one durable Session learns. `reattached` means the
 * Session answered again after a heal, so a run can catch up from its cursor.
 * Every `lost` reason ends the observed frame stream: `rebound` means Hermes
 * holds the Session no more, `restart` that Hermes restarted, `disconnected`
 * that the socket stayed down past the heal grace window.
 */
export type AttachmentSignal =
  | { kind: "event"; event: unknown }
  | { kind: "reattached" }
  | { kind: "lost"; reason: "disconnected" | "rebound" | "restart" }

export type AttachmentObserver = (signal: AttachmentSignal) => void

type RegistryNative = {
  /** Rejects with `HermesSessionGoneError` when Hermes has no such Session. */
  resume(scope: HermesAttachmentScope): Promise<HermesBinding>
  /**
   * Releases this socket's viewer of an idle Session (`session.detach`). It
   * frees nothing: Hermes keeps and lists the Session, and its next turn
   * reopens it.
   */
  detach(scope: HermesAttachmentScope, subscriptionId: string): Promise<void>
  /** The registry dropped this Session's entry; drop what is kept beside it. */
  forget?(scope: HermesAttachmentScope): void
}

/**
 * Observation is not optional: a registry that could not subscribe would route
 * no frame and rebind no Session, so the hooks are required here rather than
 * silently skipped.
 */
type RegistryGateway = Required<
  Pick<HermesRpcTransport, "subscribeEvents" | "subscribeConnection">
>

type Entry = {
  /** Its `liveSessionId` is empty while nothing is bound. */
  attachment: HermesAttachment
  /** The binding's numbers, kept and dropped with it. */
  numbers?: HermesSessionNumbers
  resuming?: Promise<HermesAttachment>
  retainers: Map<string, number>
  observers: Set<AttachmentObserver>
  /** Last known native turn state; a running Session is never detached. */
  running: boolean
  /** When Hermes last answered a resume for this entry. */
  resumedAt?: number
  idle?: ReturnType<typeof setTimeout>
  /** A running entry already spent its extra idle window without a frame. */
  graced?: boolean
  /**
   * The socket generation Hermes last answered a resume for this entry in. A
   * binding from an earlier one is no longer known to be attached to the
   * current socket, because a heal skipped this entry or its rebind has not
   * succeeded yet: the next `ensure()` resumes it so the durable Session is
   * rebound before anyone addresses it again.
   */
  generation: number
  /** The pending retry of a rebind that failed. */
  rebindRetry?: ReturnType<typeof setTimeout>
}

/** The full-jitter backoff a failed rebind is retried on. */
export const REBIND_BACKOFF = { baseMs: 1_000, capMs: 30_000 }

/** How long a binding nobody uses is kept before it is released (5 min). */
export const DEFAULT_IDLE_MS = 300_000

/**
 * The code Hermes' gateway refuses every Session call with, whatever the
 * cause: the cause is the refusal's `data.reason` (`invalid_params`,
 * `revision_conflict`, `stale_generation`, `session_busy`, `not_found`,
 * `permission_denied`, `profile_mismatch`, ...).
 */
const GATEWAY_REFUSAL = 4001

function refusedFor(error: unknown, reason: string) {
  return (
    error instanceof HermesRpcRejectedError &&
    error.code === GATEWAY_REFUSAL &&
    error.reason === reason
  )
}

/** Hermes holds no record of the Session a call named (`not_found`). */
export function isSessionGone(error: unknown) {
  return refusedFor(error, "not_found")
}

/**
 * Hermes refused a Session call because this socket holds no viewer of the
 * Session (`permission_denied`): a caller must resume it on this socket
 * before it is addressed again. On the durable resume it says nothing about
 * whether the Session exists.
 */
export function isUnattached(error: unknown) {
  return refusedFor(error, "permission_denied")
}

/**
 * A call naming a bound Session was refused before it ran because the
 * binding no longer holds: resumed again, the Session either answers or is
 * found gone.
 */
export function bindingRefused(error: unknown) {
  return isSessionGone(error) || isUnattached(error)
}

/**
 * Hermes refused a fenced write because the Session moved since the numbers
 * it presented: its revision (`revision_conflict`) or the execution it ran
 * (`stale_generation`). The refusal carries the current numbers.
 */
export function isFenceRefusal(error: unknown) {
  return (
    refusedFor(error, "revision_conflict") ||
    refusedFor(error, "stale_generation")
  )
}

/**
 * The durable Session is gone: Hermes answered its resume with no record, so
 * no rebind can bring it back.
 */
export class HermesSessionGoneError extends Error {
  constructor(options?: ErrorOptions) {
    super("The Hermes Session is gone", options)
    this.name = "HermesSessionGoneError"
  }
}

/** The ids Hermes binds a Session by are bounded native identifiers. */
function liveId(value: unknown) {
  return nativeId(value, 256)
}

function eventLiveId(event: unknown) {
  if (!isRecord(event)) return undefined
  return liveId(event.session_id)
}

function count(value: unknown) {
  return Number.isSafeInteger(value) && (value as number) >= 0
    ? (value as number)
    : undefined
}

/**
 * The numbers a `session.resume` or `session.create` answer carries, or none
 * when any is missing or unusable: a write fenced on a guessed number would be
 * refused, or worse, land on the wrong revision.
 */
export function sessionNumbers(
  answer: unknown
): HermesSessionNumbers | undefined {
  if (!isRecord(answer)) return undefined
  const numbers = {
    revision: count(answer.revision),
    executionGeneration: count(answer.execution_generation),
    subscriptionId: nativeId(answer.subscription_id, 256),
    lastSequence: count(answer.last_sequence),
    replayEpoch: nativeId(answer.replay_epoch, 256),
  }
  return Object.values(numbers).every((value) => value !== undefined)
    ? (numbers as HermesSessionNumbers)
    : undefined
}

/**
 * `current` moved by what Hermes reported since: an event frame (`seq`,
 * `replay_epoch`, `execution_generation`) or a write receipt (`revision`,
 * `execution_generation`). A count only moves forward, so a late answer never
 * undoes a newer one, and a sequence restarts only with a new replay epoch.
 */
function movedNumbers(
  current: HermesSessionNumbers,
  reported: unknown
): HermesSessionNumbers {
  if (!isRecord(reported)) return current
  const forward = (kept: number, value: unknown) =>
    Math.max(kept, count(value) ?? kept)
  const epoch = nativeId(reported.replay_epoch, 256)
  const sequence = count(reported.seq) ?? count(reported.last_sequence)
  const restarted = epoch !== undefined && epoch !== current.replayEpoch
  return {
    revision: forward(current.revision, reported.revision),
    executionGeneration: forward(
      current.executionGeneration,
      reported.execution_generation
    ),
    subscriptionId:
      nativeId(reported.subscription_id, 256) ?? current.subscriptionId,
    lastSequence: restarted
      ? (sequence ?? 0)
      : forward(current.lastSequence, sequence),
    replayEpoch: epoch ?? current.replayEpoch,
  }
}

export class HermesAttachmentRegistry {
  readonly #entries = new Map<string, Entry>()
  readonly #idleMs: number
  readonly #closeFlushMs: number
  readonly #now: () => number
  readonly #log: HermesLog | undefined
  readonly #stopEvents: () => void
  readonly #stopConnection: () => void
  /** Moves on every heal, restart and close. */
  #generation = 0

  constructor(
    private readonly native: RegistryNative,
    gateway: RegistryGateway,
    options: {
      idleMs?: number
      /** How long `close()` waits for its best-effort native detaches (1 s). */
      closeFlushMs?: number
      now?: () => number
      log?: HermesLog
    } = {}
  ) {
    this.#idleMs = options.idleMs ?? DEFAULT_IDLE_MS
    this.#closeFlushMs = options.closeFlushMs ?? 1_000
    this.#now = options.now ?? Date.now
    this.#log = options.log
    this.#stopEvents = gateway.subscribeEvents((event) => this.#route(event))
    this.#stopConnection = gateway.subscribeConnection({
      restored: () => this.rebindAll(),
      lost: () => this.#reportLoss("disconnected"),
      epochChanged: () => this.#restart(),
    })
  }

  /**
   * Whether this process holds the Session at all: bound, being resumed, or
   * kept by a retainer or an observer.
   */
  holds(scope: HermesAttachmentScope) {
    return this.#entries.has(sessionKey(scope))
  }

  /** How many durable Sessions the registry holds an entry for. */
  get size() {
    return this.#entries.size
  }

  /**
   * A durable Session's binding, resuming it when this socket has no usable
   * one. `refresh` asks Hermes again even when one exists: a caller that
   * needs the authoritative Session state (what is still waiting on it, whether
   * it is running) cannot read it from a cached binding. `freshForMs` bounds
   * that cost for a caller whose refresh only has to be recent, not immediate:
   * a binding Hermes answered for that recently is accepted as it stands, so a
   * burst of such callers costs one `session.resume` rather than one each.
   */
  async ensure(
    scope: HermesAttachmentScope,
    options: { refresh?: boolean; freshForMs?: number } = {}
  ): Promise<HermesAttachment> {
    const entry = this.#entry(scope)
    this.#cancelIdle(entry)
    // A heal keeps the old binding until its resume answers. Joining the
    // in-flight call means no caller leaves with numbers this heal replaces.
    if (entry.resuming) return entry.resuming
    if (
      entry.attachment.liveSessionId &&
      !this.#stale(entry.generation) &&
      (!options.refresh || this.#resumedWithin(entry, options.freshForMs))
    ) {
      // Using a cached binding counts as activity: its idle window restarts.
      this.#scheduleIdle(entry)
      return entry.attachment
    }
    return this.#resumeOnce(entry)
  }

  #resumedWithin(entry: Entry, freshForMs: number | undefined) {
    return (
      freshForMs !== undefined &&
      entry.resumedAt !== undefined &&
      this.#now() - entry.resumedAt < freshForMs
    )
  }

  /**
   * The id a durable Session is bound by on this socket, or `undefined`,
   * never resuming one: for a caller that must not attach a Session just to
   * ask about it. A binding a resume is replacing is none yet.
   */
  bound(scope: HermesAttachmentScope): string | undefined {
    const entry = this.#current(scope)
    return entry?.attachment.liveSessionId
  }

  /**
   * Binds a Session Hermes attached to this socket outside a resume: the
   * answer of the `session.create` that made it.
   */
  attached(
    scope: HermesAttachmentScope,
    binding: HermesBinding
  ): HermesAttachment {
    const entry = this.#entry(scope)
    try {
      return this.#bind(entry, binding)
    } finally {
      this.#forget(entry)
    }
  }

  /** The numbers of a durable Session's binding on this socket, if bound. */
  numbers(
    scope: HermesAttachmentScope
  ): Readonly<HermesSessionNumbers> | undefined {
    return this.#current(scope)?.numbers
  }

  /**
   * Moves a bound Session's numbers by what Hermes reported about it since its
   * resume: an event frame of it, or the receipt of a write to it.
   */
  updateNumbers(scope: HermesAttachmentScope, reported: unknown) {
    const entry = this.#current(scope)
    if (entry?.numbers) entry.numbers = movedNumbers(entry.numbers, reported)
  }

  /** The entry bound on this socket, none while a resume replaces it. */
  #current(scope: HermesAttachmentScope) {
    const entry = this.#entries.get(sessionKey(scope))
    return entry?.attachment.liveSessionId &&
      !entry.resuming &&
      !this.#stale(entry.generation)
      ? entry
      : undefined
  }

  /**
   * The entry bound by `liveSessionId`. Hermes' gateway addresses a Session by
   * that id alone, profile or not, so at most one entry holds it.
   */
  #boundBy(liveSessionId: string) {
    for (const entry of this.#entries.values())
      if (entry.attachment.liveSessionId === liveSessionId) return entry
    return undefined
  }

  async retain(scope: HermesAttachmentScope, reason: string) {
    await this.ensure(scope)
    const entry = this.#entry(scope)
    entry.retainers.set(reason, (entry.retainers.get(reason) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const count = entry.retainers.get(reason) ?? 0
      if (count <= 1) entry.retainers.delete(reason)
      else entry.retainers.set(reason, count - 1)
      this.#scheduleIdle(entry)
      this.#forget(entry)
    }
  }

  async subscribe(scope: HermesAttachmentScope, observer: AttachmentObserver) {
    // The retainer resumes the binding and is taken first: a subscription that
    // cannot be retained must leave no observer behind, because its caller got
    // no unsubscribe handle to remove one with.
    const release = await this.retain(scope, "subscriber")
    const entry = this.#entry(scope)
    entry.observers.add(observer)
    return () => {
      entry.observers.delete(observer)
      release()
    }
  }

  async subscribeLive(liveSessionId: string, observer: AttachmentObserver) {
    const entry = this.#boundBy(liveSessionId)
    if (!entry) throw new Error("Hermes Session is not attached")
    return this.subscribe(entry.attachment, observer)
  }

  /**
   * The durable Session bound by an id, if this registry bound it. A native
   * frame or server request names only that id, so this is how a
   * Session-scoped concern routes one without keeping its own binding map.
   */
  scopeFor(liveSessionId: string): HermesAttachmentScope | undefined {
    const entry = this.#boundBy(liveSessionId)
    if (!entry) return undefined
    const { agentId, providerSessionId, sessionId } = entry.attachment
    return { agentId, providerSessionId, sessionId }
  }

  /**
   * Hermes answered a session-scoped call with "that Session is not attached
   * here", or the caller ended it. Drop the binding, here alone, so the next
   * `ensure()` resumes the durable Session again.
   */
  invalidate(liveSessionId: string) {
    const entry = this.#boundBy(liveSessionId)
    if (entry) this.#unbind(entry)
  }

  /**
   * The socket is open again, a new generation. Re-resume every bound Session
   * someone still cares about before the gateway releases callers waiting on
   * the connection, so no later call names a Session this socket has not
   * attached. Every other binding is stale from here: it is not worth a
   * resume now, and whoever addresses it next resumes it onto the current
   * socket first.
   */
  async rebindAll(): Promise<void> {
    const generation = ++this.#generation
    const pending: Array<Promise<void>> = []
    for (const entry of [...this.#entries.values()])
      if (entry.attachment.liveSessionId && this.#inUse(entry))
        pending.push(this.#rebind(entry, generation))
    await Promise.all(pending)
  }

  async close() {
    this.#stopEvents()
    this.#stopConnection()
    const detaching: Array<Promise<void>> = []
    for (const entry of this.#entries.values()) {
      this.#cancelIdle(entry)
      clearTimeout(entry.rebindRetry)
      // Shutdown detaches work. A retained or running Session can still be
      // working, stopping, waiting for input, or reconciling; never issue
      // native Stop or release it as a side effect of the gateway going away.
      const detach = this.#detachable(entry)
      if (entry.retainers.size === 0 && !entry.running && detach)
        detaching.push(detach().catch(() => undefined))
    }
    // A rebind still in flight must not schedule a retry past close.
    this.#generation += 1
    this.#entries.clear()
    await this.#flushDetaches(detaching)
  }

  /**
   * The courtesy detach of every idle Session, together and bounded. A
   * shutdown has already stopped observing Hermes, so a native call no socket
   * will answer must never hold the process open; the socket's close releases
   * its viewers anyway.
   */
  async #flushDetaches(detaching: ReadonlyArray<Promise<void>>) {
    if (detaching.length === 0) return
    // Already in flight, so the bound covers them together rather than one
    // per-call timeout after another.
    await withinGrace(() => Promise.allSettled(detaching), this.#closeFlushMs)
  }

  /**
   * The release of the viewer this socket holds of an entry's Session, or
   * none: a binding from an earlier socket died with it, and one whose answer
   * named no subscription has nothing to name.
   */
  #detachable(entry: Entry) {
    const { agentId, providerSessionId, sessionId, liveSessionId } =
      entry.attachment
    const subscriptionId = entry.numbers?.subscriptionId
    if (!liveSessionId || !subscriptionId || this.#stale(entry.generation))
      return undefined
    const scope = { agentId, providerSessionId, sessionId }
    return () => this.native.detach(scope, subscriptionId)
  }

  #entry(scope: HermesAttachmentScope) {
    const id = sessionKey(scope)
    let entry = this.#entries.get(id)
    if (!entry) {
      entry = {
        attachment: { ...scope, liveSessionId: "" },
        retainers: new Map(),
        observers: new Set(),
        running: false,
        generation: this.#generation,
      }
      this.#entries.set(id, entry)
    }
    return entry
  }

  #resumeOnce(entry: Entry) {
    if (!entry.resuming) {
      const resuming = this.#resume(entry)
      entry.resuming = resuming
      const clear = () => {
        if (entry.resuming === resuming) entry.resuming = undefined
        this.#forget(entry)
      }
      void resuming.then(clear, clear)
    }
    return entry.resuming
  }

  /**
   * Drop an entry nobody holds once nothing is bound. A resume reads
   * everything it kept again, so keeping it would only grow with every Session
   * the process ever touched.
   */
  #forget(entry: Entry) {
    if (entry.attachment.liveSessionId || entry.resuming || this.#inUse(entry))
      return
    const key = sessionKey(entry.attachment)
    if (this.#entries.get(key) !== entry) return
    this.#cancelIdle(entry)
    clearTimeout(entry.rebindRetry)
    this.#entries.delete(key)
    this.native.forget?.(entry.attachment)
  }

  async #resume(entry: Entry) {
    return this.#bind(entry, await this.native.resume(entry.attachment))
  }

  #bind(entry: Entry, binding: HermesBinding) {
    const liveSessionId = liveId(binding.liveSessionId)
    if (!liveSessionId) throw new Error("Hermes returned an invalid Session")
    entry.attachment = { ...entry.attachment, liveSessionId }
    entry.numbers = binding.numbers
    // A reply only arrives on the socket that is open now.
    entry.generation = this.#generation
    entry.resumedAt = this.#now()
    if (typeof binding.running === "boolean") entry.running = binding.running
    this.#scheduleIdle(entry)
    return entry.attachment
  }

  /** Drops an entry's binding here alone, telling Hermes nothing. */
  #unbind(entry: Entry) {
    this.#cancelIdle(entry)
    entry.attachment = { ...entry.attachment, liveSessionId: "" }
    entry.numbers = undefined
    entry.running = false
    this.#forget(entry)
  }

  /** True for a binding or a rebind from an earlier socket generation. */
  #stale(generation: number) {
    return generation !== this.#generation
  }

  /** Someone observes or retains this Session. */
  #inUse(entry: Entry) {
    return entry.observers.size > 0 || entry.retainers.size > 0
  }

  async #rebind(entry: Entry, generation: number, attempt = 0) {
    try {
      await this.#resumeOnce(entry)
      if (!this.#stale(generation)) this.#signal(entry, { kind: "reattached" })
    } catch (error) {
      // A later heal, restart or close owns this entry now.
      if (this.#stale(generation)) return
      // Nothing is left to rebind: whoever addresses the Session next learns
      // it is gone from its own resume.
      if (error instanceof HermesSessionGoneError) {
        this.#unbind(entry)
        this.#signal(entry, { kind: "lost", reason: "rebound" })
        return
      }
      // The binding stays addressable for a caller that already holds its
      // id, but it stays stale until a retry or the next ensure() resumes it.
      // A refused token waits for the heal a new token brings.
      this.#log?.warn(
        { reason: publicReason(error), attempt },
        "hermes.attachment.rebind_failed"
      )
      if (!(error instanceof HermesAuthenticationError))
        this.#retryRebind(entry, generation, attempt)
    }
  }

  /**
   * Retry a failed rebind on backoff until it succeeds, Hermes says the
   * Session is gone, or a later generation takes the entry over.
   */
  #retryRebind(entry: Entry, generation: number, attempt: number) {
    clearTimeout(entry.rebindRetry)
    const retry = setTimeout(
      () => {
        entry.rebindRetry = undefined
        // A caller's ensure() may have rebound it, or nobody needs it any more.
        if (
          this.#stale(generation) ||
          !this.#stale(entry.generation) ||
          !entry.attachment.liveSessionId ||
          !this.#inUse(entry)
        )
          return
        void this.#rebind(entry, generation, attempt + 1).catch(
          (error: unknown) =>
            this.#log?.warn(
              { reason: publicReason(error) },
              "hermes.attachment.rebind_failed"
            )
        )
      },
      backoffDelay(attempt, REBIND_BACKOFF)
    )
    // Like the idle release, a retry never keeps the process alive.
    if (typeof retry !== "number") retry.unref()
    entry.rebindRetry = retry
  }

  #reportLoss(reason: "disconnected" | "restart") {
    for (const entry of [...this.#entries.values()])
      this.#signal(entry, { kind: "lost", reason })
  }

  /** Hermes restarted: every binding and number it answered before is dead. */
  #restart() {
    this.#generation += 1
    for (const entry of [...this.#entries.values()]) this.#unbind(entry)
    this.#reportLoss("restart")
  }

  #route(event: unknown) {
    const id = eventLiveId(event)
    const entry = id ? this.#boundBy(id) : undefined
    if (!entry) return
    this.#observeTurnState(entry, event)
    this.#cancelIdle(entry)
    this.#signal(entry, { kind: "event", event })
    this.#scheduleIdle(entry)
  }

  /**
   * Track whether Hermes is running a turn on this Session. The gateway only
   * holds a retainer while it observes a run; a turn started elsewhere (or
   * queued after a steer) must still survive the idle release.
   */
  #observeTurnState(entry: Entry, event: unknown) {
    if (!isRecord(event)) return
    if (event.type === "message.start") entry.running = true
    else if (event.type === "message.complete") entry.running = false
    else if (event.type === "session.info") {
      const running = isRecord(event.payload)
        ? event.payload.running
        : undefined
      if (typeof running === "boolean") entry.running = running
    }
  }

  #signal(entry: Entry, signal: AttachmentSignal) {
    for (const observer of [...entry.observers])
      try {
        observer(signal)
      } catch (error) {
        this.#log?.warn(
          {
            kind: signal.kind,
            reason: publicReason(error),
          },
          "hermes.attachment.observer_failed"
        )
      }
  }

  #cancelIdle(entry: Entry) {
    if (!entry.idle) return
    clearTimeout(entry.idle)
    entry.idle = undefined
  }

  #scheduleIdle(entry: Entry, afterGrace = false) {
    this.#cancelIdle(entry)
    if (!afterGrace) entry.graced = false
    if (entry.retainers.size > 0 || !entry.attachment.liveSessionId) return
    const idle = setTimeout(() => {
      entry.idle = undefined
      if (entry.retainers.size > 0 || !entry.attachment.liveSessionId) return
      // A running turn may still report an edge; grant it one more window.
      if (entry.running && !entry.graced) {
        entry.graced = true
        this.#scheduleIdle(entry, true)
        return
      }
      // A turn silent for a whole grace window is one this socket cannot see
      // any more (typically a socket that never healed): only the local
      // binding goes, and the next ensure() resumes the Session.
      const detach = entry.running ? undefined : this.#detachable(entry)
      this.#unbind(entry)
      detach?.().catch((error: unknown) =>
        this.#log?.warn(
          { reason: publicReason(error) },
          "hermes.attachment.detach_failed"
        )
      )
    }, this.#idleMs)
    // Idle retention is housekeeping: it must never be the reason the process
    // stays alive after everything else has been closed.
    if (typeof idle !== "number") idle.unref()
    entry.idle = idle
  }
}
