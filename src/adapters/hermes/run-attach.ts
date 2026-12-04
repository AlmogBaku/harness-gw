/**
 * Binding a run to a live Hermes Session, and keeping its frames contiguous.
 *
 * A run publishes only frames that are its own and only in Hermes' own order: a
 * new turn starts past Hermes' watermark, a reconnect continues from the cursor
 * the run published, and a gateway restart can claim nothing but Hermes' own open
 * turn. Whenever a sequence is missing, one bounded read of Hermes' ring decides
 * whether the run can continue or the browser has to reconcile.
 */
import type { PendingRequest } from "../../core/events"

import { HermesSessionGoneError } from "./attachment-registry"
import { hermesAdmissionMessageId } from "./history"
import { boundedNativeBytes, sessionKey } from "./native"
import { providerUnavailable, TURN_FAILURES } from "./run-failures"
import {
  bufferNativeEvent,
  drainBufferedEvents,
  firstBufferedSeq,
  nativeEvent,
  nativeEventBuffer,
  nativeEventSessionId,
  payloadOf,
  stableNativeId,
  type BufferedNativeEvents,
  type HermesNativeEvent,
  type HermesRecovery,
} from "./run-frames"
import { settleFrom } from "./run-settlement"
import { sessionModelChoice } from "./session-model"
import {
  failReset,
  safelyUnsubscribe,
  settledStatus,
  type ActiveTurn,
  type HermesTurnScope,
  type TurnEngineHost,
} from "./run-state"

const MAX_RECOVERY_EVENTS = 4_096
const MAX_RECOVERY_BYTES = 4_194_304

/**
 * `barrier`: a new turn, so only frames past Hermes' watermark are its own.
 * `position`: a browser reconnect from the cursor the run already published.
 * `discover`: a gateway restart where only Hermes' own open turn is this run's.
 * `adopt`: a turn Hermes started on its own, which ending first leaves nothing
 * to join.
 */
type AttachMode =
  | { kind: "barrier" }
  | { kind: "position"; epoch: string; after: number }
  | { kind: "discover" }
  | { kind: "adopt" }

/**
 * Where a run's frames start once it is bound. `head` is Hermes' watermark when
 * a page was read, `reconcile` that Hermes cannot place this run in its ring.
 */
type AttachCursor = {
  epoch: string
  barrier: number
  head?: number
  replayed?: readonly HermesNativeEvent[]
  reconcile?: boolean
  /** An adopted turn Hermes already ended: there is no run to bind. */
  ended?: boolean
  /** `replayed` begins at the open native turn's own `message.start`. */
  fromStart?: boolean
}

/** Why the observed frame stream ended. */
type LostReason = "disconnected" | "rebound" | "restart"

/**
 * The one path that binds a run to its Hermes Session: a new turn, a
 * reconnect, discovery and an in-place reattach differ only in `mode`. Resolves
 * whether the run's frames begin at the native turn's first frame, which only a
 * discovery that found Hermes' open turn in its ring can say, or `undefined`
 * when an adopted turn had already ended.
 */
export async function attachTurn(
  host: TurnEngineHost,
  active: ActiveTurn,
  mode: AttachMode
): Promise<boolean | undefined> {
  const buffered = nativeEventBuffer()
  let accepting = false
  let reattached = false
  let lost: LostReason | undefined
  let asked: PendingRequest | undefined
  let held = false
  let unsubscribe: (() => void) | undefined
  let cursor: AttachCursor
  const sessionId = active.scope.providerSessionId
  safelyUnsubscribe(active.unsubscribe)
  // The interactions raise each prompt Hermes asks the user, from the
  // Session's stream or a resume's listing: a prompt pauses this turn wherever
  // it landed. A prompt the gateway holds unrendered pauses it too, and only
  // Stop or its end ends that wait.
  const stopRequests = host.native.subscribePendingRequests(
    active.scope,
    (request) => {
      if (accepting) host.requireAction(active, [request])
      else asked = request
    },
    () => {
      if (accepting) host.awaitStop(active)
      else held = true
    }
  )
  try {
    const resumed = await host.native.resume(active.scope)
    // The model the turn starts on; a change the run observes is reported.
    active.model ??= sessionModelChoice(resumed.info)
    unsubscribe = await host.native.subscribe(active.scope, (signal) => {
      if (signal.kind === "event") {
        if (nativeEventSessionId(signal.event) !== sessionId) return
        if (!accepting) bufferNativeEvent(buffered, signal.event)
        else host.accept(active, signal.event)
        return
      }
      if (signal.kind === "reattached") {
        // Hermes kept this Session's ring across the heal; it holds whatever
        // the socket missed.
        if (accepting) scheduleCatchUp(host, active)
        else reattached = true
        return
      }
      if (signal.kind !== "lost") return
      lost = signal.reason
      if (accepting) lostTurn(host, active, signal.reason)
    })
    cursor = await attachCursor(host, active.scope, mode)
    // A turn this engine did not send is the admission Hermes lists as
    // running. Joined from its first frame, it numbers its responses from
    // there; joined midway, from the ones history already holds of it.
    if (active.adoptsAdmission && resumed.admission !== undefined) {
      adoptAdmission(active, resumed.admission, resumed.identity)
      if (cursor.fromStart !== true)
        active.responses = await host.native.storedResponses(
          active.scope,
          resumed.identity ?? resumed.admission
        )
    }
  } catch (error) {
    safelyUnsubscribe(unsubscribe)
    stopRequests()
    active.uncertain = true
    active.detached = true
    active.queue.close()
    // A Session Hermes holds no record of is gone, not out of reach.
    throw error instanceof HermesSessionGoneError
      ? error
      : providerUnavailable(error)
  }
  active.unsubscribe = () => {
    stopRequests()
    unsubscribe?.()
  }
  active.epoch = cursor.epoch
  active.lastSeen = cursor.barrier
  active.catchUp = undefined
  active.deferredEdge = undefined
  host.turns.set(sessionKey(active.scope), active)
  if (cursor.ended) {
    drainBufferedEvents(buffered)
    host.settle(active)
    return undefined
  }
  if (cursor.reconcile || buffered.overflow) {
    drainBufferedEvents(buffered)
    failReset(
      host,
      active,
      cursor.reconcile ? "attach-cursor-reconcile" : "attach-buffer-overflow"
    )
    return false
  }
  if (lost) {
    drainBufferedEvents(buffered)
    lostTurn(host, active, lost)
    return false
  }
  if (cursor.replayed && !acceptReplayed(host, active, cursor.replayed)) {
    drainBufferedEvents(buffered)
    failReset(host, active, "attach-replay-rejected")
    return false
  }
  // A watermark past the last frame this page carried means the sequences
  // in between are missing rather than delivered: read the ring once more.
  if (cursor.head !== undefined && cursor.head > active.lastSeen)
    scheduleCatchUp(host, active)
  accepting = true
  for (const event of drainBufferedEvents(buffered))
    host.accept(active, event, true)
  if (reattached) scheduleCatchUp(host, active)
  if (asked) host.requireAction(active, [asked])
  if (held) host.awaitStop(active)
  return cursor.fromStart === true
}

/**
 * The run follows `admissionId`, the turn Hermes runs for it, and its messages
 * take the ids history gives them: named after the identity the turn's prompt
 * row carries, the admission's own unless Hermes started the turn itself.
 */
export function adoptAdmission(
  active: ActiveTurn,
  admissionId: string,
  identity = admissionId
) {
  active.adoptsAdmission = false
  active.admissionId = admissionId
  active.followed.add(admissionId)
  if (active.responses === 0)
    active.messageBase = hermesAdmissionMessageId(identity)
}

/** The cursor each attach mode derives from Hermes' own ring. */
async function attachCursor(
  host: TurnEngineHost,
  scope: HermesTurnScope,
  mode: AttachMode
): Promise<AttachCursor> {
  const sessionId = scope.providerSessionId
  // A new turn needs only Hermes' current epoch and watermark: retained
  // frames belong to earlier turns and to authoritative history.
  if (mode.kind === "barrier") {
    const cursor = await host.native.cursor(scope)
    return { epoch: cursor.epoch, barrier: cursor.latestSeq }
  }
  // A reconnect continues in the epoch the browser's cursor names: Hermes
  // answers another one, or a cursor its ring no longer reaches, truncated.
  if (mode.kind === "position") {
    const recovery = await host.native.replay(scope, mode.after, mode.epoch)
    const events = validatedReplay(recovery, sessionId, mode.after)
    const position = {
      epoch: recovery.epoch,
      barrier: mode.after,
      head: recovery.lastSeen,
    }
    return recovery.truncated === true ||
      !events ||
      recovery.epoch !== mode.epoch
      ? { ...position, reconcile: true }
      : { ...position, replayed: events }
  }
  const recovery = await host.native.replay(scope, 0)
  const events = validatedReplay(recovery, sessionId, 0)
  const open = events && openTurnFrames(events)
  if (open)
    return {
      epoch: recovery.epoch,
      barrier: open[0]!.seq! - 1,
      head: recovery.lastSeen,
      replayed: open,
      fromStart: true,
    }
  if (!events || settledStatus(await host.native.status(scope)))
    return {
      epoch: recovery.epoch,
      barrier: recovery.lastSeen,
      ...(events && mode.kind === "adopt"
        ? { ended: true }
        : { reconcile: true }),
    }
  // Hermes is working but its ring no longer holds this turn's start;
  // authoritative history restores the earlier frames.
  const cursor = await host.native.cursor(scope)
  return { epoch: cursor.epoch, barrier: cursor.latestSeq }
}

/**
 * Every replayed frame must belong to this Session, carry a sequence and
 * increase within the page Hermes reported. An unusable page is never partially
 * accepted: the caller reconciles instead.
 */
function validatedReplay(
  recovery: HermesRecovery,
  sessionId: string,
  after?: number
) {
  if (
    !stableNativeId(recovery.epoch) ||
    !Number.isSafeInteger(recovery.lastSeen) ||
    recovery.lastSeen < (after ?? 0) ||
    !Array.isArray(recovery.events) ||
    recovery.events.length > MAX_RECOVERY_EVENTS
  )
    return undefined
  const events: HermesNativeEvent[] = []
  let previous = after
  let recoveryBytes = 0
  for (const raw of recovery.events) {
    const bytes = boundedNativeBytes(raw, MAX_RECOVERY_BYTES - recoveryBytes)
    const event = nativeEvent(raw)
    if (
      bytes === undefined ||
      !event ||
      event.session_id !== sessionId ||
      event.seq === undefined ||
      (previous !== undefined && event.seq <= previous) ||
      event.seq > recovery.lastSeen
    )
      return undefined
    events.push(event)
    recoveryBytes += bytes
    previous = event.seq
  }
  return events
}

/**
 * The frames of the last native turn Hermes has not closed. `message.complete`
 * or an idle `session.info` closes a turn; everything before the last unclosed
 * `message.start` is an earlier turn's, and belongs to history alone.
 */
function openTurnFrames(events: readonly HermesNativeEvent[]) {
  let start = -1
  for (const [index, event] of events.entries()) {
    if (event.type === "message.start") start = index
    else if (
      event.type === "message.complete" ||
      (event.type === "session.info" && payloadOf(event).running === false)
    )
      start = -1
  }
  if (start === -1) return undefined
  const frames = events.slice(start)
  return frames[0]?.seq === undefined ? undefined : frames
}

/**
 * Replayed frames must continue the run's own sequence: a gap means Hermes
 * dropped frames only authoritative history can now reconcile.
 */
function acceptReplayed(
  host: TurnEngineHost,
  active: ActiveTurn,
  events: readonly HermesNativeEvent[]
) {
  for (const event of events) {
    if (active.terminal) return true
    if (event.seq === undefined) {
      host.accept(active, event, true)
      continue
    }
    if (event.seq <= active.lastSeen) continue
    if (event.seq !== active.lastSeen + 1) return false
    host.accept(active, event, true)
  }
  return true
}

/** Hold a live frame behind the single in-flight catch-up for this run. */
export function scheduleCatchUp(
  host: TurnEngineHost,
  active: ActiveTurn,
  value?: unknown
) {
  if (active.terminal) return
  const running = active.catchUp !== undefined
  const buffer = (active.catchUp ??= nativeEventBuffer())
  if (value !== undefined) bufferNativeEvent(buffer, value)
  if (!running)
    catchUp(host, active).catch((err: unknown) =>
      host.log.warn({ err }, "hermes.run.catch_up_failed")
    )
}

/**
 * A catch-up page belongs to the attachment it was read for: after a detach or
 * a later attach it may neither advance the frozen watermark nor fail the run.
 */
function ownsCatchUp(active: ActiveTurn, buffer: BufferedNativeEvents) {
  if (active.catchUp !== buffer) return false
  if (!active.terminal && !active.detached) return true
  active.catchUp = undefined
  return false
}

async function catchUp(host: TurnEngineHost, active: ActiveTurn) {
  const buffer = active.catchUp
  if (!buffer || active.terminal) return
  let recovery: HermesRecovery
  try {
    recovery = await host.native.replay(
      active.scope,
      active.lastSeen,
      active.epoch
    )
  } catch {
    if (!ownsCatchUp(active, buffer)) return
    active.catchUp = undefined
    // The run cannot be made contiguous while Hermes is unreachable; the
    // browser reconnects and replays from the frozen cursor.
    host.detach(active, TURN_FAILURES.connectionInterrupted)
    return
  }
  if (!ownsCatchUp(active, buffer)) return
  const events = validatedReplay(
    recovery,
    active.scope.providerSessionId,
    active.lastSeen
  )
  active.catchUp = undefined
  const held = drainBufferedEvents(buffer)
  if (
    recovery.epoch !== active.epoch ||
    recovery.truncated === true ||
    !events ||
    buffer.overflow ||
    !acceptReplayed(host, active, events) ||
    // A held frame the page never reached means Hermes' ring no longer holds
    // the gap; an empty page with nothing held is a heal that missed nothing.
    (!active.terminal && firstBufferedSeq(held) > active.lastSeen + 1)
  ) {
    failReset(host, active, "catch-up-gap")
    return
  }
  for (const event of held) host.accept(active, event, true)
  const deferredEdge = active.deferredEdge
  active.deferredEdge = undefined
  if (deferredEdge) settleFrom(host, active, deferredEdge)
}

/** The observed frame stream ended; how it ended decides what the run does. */
function lostTurn(
  host: TurnEngineHost,
  active: ActiveTurn,
  reason: LostReason
) {
  if (reason === "disconnected")
    host.detach(active, TURN_FAILURES.connectionInterrupted)
  // A rebound Session or a restarted Hermes cannot answer for this run's cursor.
  else failReset(host, active, `live-session-${reason}`)
}
