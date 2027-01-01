/**
 * An invitation's setup turn on Hermes' gateway.
 *
 * The gateway's `session.create` plants no message, so an invite that carries
 * an instruction is set up by a second step: its `aos.guest.first-turn`
 * envelope, sent as a hidden message, and the Agent's reply to it. No viewer
 * is shown that turn: while it runs, every turn frame of its Session is
 * concealed, and afterwards every frame of its admission, live or replayed.
 * Each concealed frame keeps its place in the Session's stream (its sequence)
 * and nothing else, so a run reading that stream stays contiguous. A setup
 * turn is known from Hermes as well as from this process: a resume lists it
 * among the Session's pending admissions, by its text, and the stored
 * envelope names its admission, so a process that never ran it conceals it.
 * Only an invited Session's envelope is a setup's (`isInvitedSession`).
 */
import type { Clock } from "../../../lifecycle"
import { isFirstTurnEnvelopeText } from "../../auth/guest-runtime-projection"
import { isInviteSessionKey } from "../../core/invite-key"
import type { HermesLog } from "./gateway"
import { DECLINED_CONNECTION } from "./interactions"
import { isRecord, nativeId, parseJson, publicReason, rowText } from "./native"
import {
  nativeEvent,
  payloadOf,
  stableNativeId,
  type HermesNativeEvent,
} from "./run-frames"
import type { HermesInterrupt, HermesSubmitOutcome } from "./run-native"
import { classifyHermesRow } from "./scaffolding"

/** How long a setup turn may run before it is stopped and taken back. */
export const GUEST_SETUP_MS = 60_000

/** How long a stopped setup turn has to end before it is taken back. */
const SETUP_STOP_GRACE_MS = 5_000

/** The type a concealed frame is shown as: its place in the stream alone. */
export const CONCEALED_FRAME = "hgw.concealed"

/**
 * The sources of Sessions a local surface writes (`LEGACY_LOCAL_SOURCES` and
 * `local`, `persistence/authority/vocabulary.py`): an invited Session is one
 * of them. A title Hermes resolves to anything else is a Session a messaging
 * platform took over, whose replies go out to that platform's chat.
 */
const LOCAL_SOURCES: ReadonlySet<string> = new Set([
  "acp",
  "cli",
  "tui",
  "gui",
  "desktop",
  "oneshot",
  "tool",
  "local",
])

/** Whether a Session stored under `source` is one a local surface writes. */
export function isLocalSource(source: unknown) {
  return typeof source === "string" && LOCAL_SOURCES.has(source)
}

/** The hidden message an invitation's instruction is sent as. */
export function firstTurnEnvelope(instruction: string) {
  return JSON.stringify({ v: 1, type: "aos.guest.first-turn", instruction })
}

/**
 * Whether the Session a stored row or a resume answer's `info` describes is
 * an invited one: a local surface's, as an invite opens no other, under an
 * invite's title or one its lineage began with. A messaging platform's user
 * can give a Session any title (`/title`), so the title alone proves nothing.
 * Only an invited Session has a setup: anywhere else a message that reads as
 * an envelope is one somebody sent, and its reply is shown.
 */
export function isInvitedSession(session: unknown) {
  return (
    isRecord(session) &&
    isLocalSource(session.source) &&
    (isInviteSessionKey(session.title) ||
      isInviteSessionKey(session.root_title))
  )
}

/**
 * Whether a stored row is an invitation's setup envelope, by its content:
 * the dashboard planted it as a plain user row, the gateway stores it hidden.
 */
export function isSetupEnvelopeRow(row: Record<string, unknown>) {
  return (
    row.role === "user" &&
    isFirstTurnEnvelopeText(rowText(row, parseJson(row.content)))
  )
}

/**
 * How Hermes stores a reply that did not complete: stopped, failed, cut
 * off by its provider (`agent/turn_api_call.py`, `agent/turn_recovery.py`,
 * `agent/codex_responses_adapter.py`), or still calling tools.
 */
const UNFINISHED_REASONS: ReadonlySet<unknown> = new Set([
  "interrupted",
  "error",
  "incomplete",
  "tool_calls",
])

/** A reply that completed: text of its own, shown, and not cut short. */
function completedReply(row: Record<string, unknown>) {
  return (
    typeof row.content === "string" &&
    row.content.trim() !== "" &&
    !row.display_kind &&
    !UNFINISHED_REASONS.has(row.finish_reason)
  )
}

/** A stored row's id, as a rewind names it. */
function storedRowId(row: Record<string, unknown>) {
  return Number.isSafeInteger(row.id) && (row.id as number) > 0
    ? (row.id as number)
    : undefined
}

/**
 * What an invited Session's stored rows say, oldest first:
 * - `unset`: no row at all, so its setup is sent;
 * - `set-up`: the envelope, then a setup turn that completed: its last reply
 *   is shown, has text of its own and was not cut short (or the hidden
 *   reply the dashboard planted after its plain envelope);
 * - `broken`: the envelope and a setup turn that did not complete, and
 *   nothing else, so it is taken back from the envelope (`envelopeRowId`)
 *   and sent again;
 * - `in-use`: anything else, a person's message above all, so it is never
 *   taken back and never set up again.
 * `envelope` says whether the rows hold the envelope at all. Model-only user
 * rows Hermes writes on its own count for nothing, but a compaction's summary
 * carrier marks a conversation long enough to summarise, which is in use
 * whatever tail the summary left. A user row a send other than the setup's
 * stored (its `platform_message_id`) is somebody's message, whatever it says;
 * a row with no admission, written before the gateway, is read by its text.
 */
export function invitedSessionState(rows: readonly unknown[]): {
  state: "unset" | "set-up" | "broken" | "in-use"
  envelope: boolean
  envelopeRowId?: number
} {
  const stored = rows.find(
    (row): row is Record<string, unknown> =>
      isRecord(row) && isSetupEnvelopeRow(row)
  )
  const setupAdmission = stored && stableNativeId(stored.platform_message_id)
  const sent = (row: Record<string, unknown>) => {
    const admission = stableNativeId(row.platform_message_id)
    return admission !== undefined && admission !== setupAdmission
  }
  const read = rows.filter(
    (row): row is Record<string, unknown> =>
      isRecord(row) &&
      !(
        row.role === "user" &&
        !isSetupEnvelopeRow(row) &&
        !sent(row) &&
        classifyHermesRow(row, rowText(row, parseJson(row.content))).kind ===
          "skip"
      )
  )
  const envelope = read.some(isSetupEnvelopeRow)
  if (rows.some((row) => isRecord(row) && row._compressed_summary === true))
    return { state: "in-use", envelope }
  const [first, ...rest] = read
  if (!first) return { state: "unset", envelope }
  if (!isSetupEnvelopeRow(first) || rest.some(({ role }) => role === "user"))
    return { state: "in-use", envelope }
  const planted =
    !first.display_kind &&
    rest[0]?.role === "assistant" &&
    rest[0].display_kind === "hidden"
  const last = rest.findLast(({ role }) => role === "assistant")
  if (planted || (last && completedReply(last)))
    return { state: "set-up", envelope }
  const envelopeRowId = storedRowId(first)
  return {
    state: "broken",
    envelope,
    ...(envelopeRowId === undefined ? {} : { envelopeRowId }),
  }
}

/** One Session's concealed setup turns. */
type Concealment = {
  /** The setup admissions whose frames no viewer is shown, for good. */
  admissions: Set<string>
  /** The setup this process runs now, which alone hears the frames. */
  tap?: (event: HermesNativeEvent) => void
  /**
   * The setup admissions Hermes lists as still pending: when this process
   * first saw each, and the execution it runs in.
   */
  pending: Map<string, { since: number; generation?: number }>
}

/**
 * The setup turns of invited Sessions, by Hermes' Session id: the admissions
 * whose frames no viewer is shown, and the setup running now, whether this
 * process runs it or Hermes lists it as pending.
 */
export class HermesConcealedTurns {
  readonly #sessions = new Map<string, Concealment>()
  /** The Sessions the latest resume or create answer named invited. */
  readonly #invited = new Set<string>()

  #entry(sessionId: string) {
    let entry = this.#sessions.get(sessionId)
    if (!entry) {
      entry = { admissions: new Set(), pending: new Map() }
      this.#sessions.set(sessionId, entry)
    }
    return entry
  }

  #prune(sessionId: string, entry: Concealment) {
    if (!entry.tap && entry.admissions.size === 0 && entry.pending.size === 0)
      this.#sessions.delete(sessionId)
  }

  /**
   * A setup starts on the Session: until `end`, every frame of it but its
   * `session.info` is concealed and heard by `tap` alone, since Hermes may
   * stream the setup before it names its admission. `admit` keeps that
   * admission's frames concealed for good.
   */
  begin(sessionId: string, tap: (event: HermesNativeEvent) => void) {
    const entry = this.#entry(sessionId)
    entry.tap = tap
    return {
      admit: (admissionId: string) => entry.admissions.add(admissionId),
      end: () => {
        if (entry.tap === tap) entry.tap = undefined
        this.#prune(sessionId, entry)
      },
    }
  }

  /**
   * What a resume or create answer lists as the Session's pending
   * admissions: in an `invited` Session, each whose text is an invitation's
   * envelope is a setup turn, concealed from now on, and running until
   * Hermes lists it no more or its turn completes.
   */
  listed(sessionId: string, pending: unknown, now: number, invited: boolean) {
    if (invited) this.#invited.add(sessionId)
    else this.#invited.delete(sessionId)
    const setups = new Map<string, number | undefined>()
    for (const admission of invited && Array.isArray(pending) ? pending : []) {
      if (!isRecord(admission)) continue
      const id = stableNativeId(admission.admission_id)
      if (
        id &&
        typeof admission.text === "string" &&
        isFirstTurnEnvelopeText(admission.text)
      )
        setups.set(
          id,
          Number.isSafeInteger(admission.execution_generation)
            ? (admission.execution_generation as number)
            : undefined
        )
    }
    const entry = this.#sessions.get(sessionId)
    if (!entry && setups.size === 0) return
    const known = this.#entry(sessionId)
    const running = new Map<string, { since: number; generation?: number }>()
    for (const [id, generation] of setups) {
      known.admissions.add(id)
      running.set(id, {
        since: known.pending.get(id)?.since ?? now,
        ...(generation === undefined ? {} : { generation }),
      })
    }
    known.pending = running
    this.#prune(sessionId, known)
  }

  /**
   * The stored envelopes of an `invited` Session name setup admissions,
   * concealed for good. `invited` is what the caller read of the Session's
   * title, by default what its latest resume answer said.
   */
  stored(
    sessionId: string,
    rows: readonly unknown[],
    invited = this.#invited.has(sessionId)
  ) {
    if (!invited) return
    for (const row of rows) {
      const admission =
        isRecord(row) && isSetupEnvelopeRow(row)
          ? stableNativeId(row.platform_message_id)
          : undefined
      if (admission) this.#entry(sessionId).admissions.add(admission)
    }
  }

  /** Whether a setup runs on the Session now. */
  running(sessionId: string) {
    const entry = this.#sessions.get(sessionId)
    return entry?.tap !== undefined || (entry?.pending.size ?? 0) > 0
  }

  /**
   * The execution of a setup Hermes lists as pending that this process has
   * seen run for `boundMs` or longer, which is to be stopped.
   */
  stalled(sessionId: string, now: number, boundMs: number) {
    for (const { since, generation } of this.#sessions
      .get(sessionId)
      ?.pending.values() ?? [])
      if (now - since >= boundMs) return { generation }
    return undefined
  }

  /** The Session is gone: nothing of it is replayed any more. */
  forget(sessionId: string) {
    this.#invited.delete(sessionId)
    const entry = this.#sessions.get(sessionId)
    if (entry && !entry.tap) this.#sessions.delete(sessionId)
  }

  /** Whether no viewer may see the native frame `value`. */
  conceals(value: unknown) {
    return this.#concealed(value) !== undefined
  }

  /**
   * What a viewer is shown of one live frame, which passes here once: the
   * frame, or a concealed frame's place alone, once a running setup heard it.
   * A pending setup's completion ends its run.
   */
  observe(value: unknown) {
    const event = this.#concealed(value)
    if (!event) return value
    const entry = this.#sessions.get(event.session_id)
    entry?.tap?.(event)
    if (
      entry &&
      event.type === "message.complete" &&
      event.admission_id !== undefined
    )
      entry.pending.delete(event.admission_id)
    return placeholder(event)
  }

  /** What a viewer is shown of one replayed frame. */
  shown(value: unknown) {
    const event = this.#concealed(value)
    return event ? placeholder(event) : value
  }

  #concealed(value: unknown) {
    const event = nativeEvent(value)
    const entry = event && this.#sessions.get(event.session_id)
    if (!event || !entry) return undefined
    if (
      event.admission_id !== undefined &&
      entry.admissions.has(event.admission_id)
    )
      return event
    return entry.tap && event.type !== "session.info" ? event : undefined
  }
}

function placeholder({ session_id, seq }: HermesNativeEvent) {
  return {
    type: CONCEALED_FRAME,
    session_id,
    ...(seq === undefined ? {} : { seq }),
  }
}

/** What the setup of one invited Session reaches Hermes through. */
export type GuestSetupHost = {
  concealed: HermesConcealedTurns
  /** Sends the hidden envelope, as any prompt is sent. */
  submit(text: string): Promise<HermesSubmitOutcome>
  /** Stops the execution numbered `generation`, the latest known by default. */
  interrupt(generation?: number): Promise<HermesInterrupt>
  /** Answers one of the setup's prompts. */
  respond(
    method: string,
    params: Readonly<Record<string, unknown>>
  ): Promise<unknown>
  /** Holds the Session's binding while the setup runs; `lost` hears it drop. */
  hold(lost: () => void): Promise<() => void>
  clock: Clock
  /** How long the setup turn may run, `GUEST_SETUP_MS` in production. */
  timeoutMs: number
  log?: HermesLog
}

/** How a setup turn ended, or why it is stopped while it may still run. */
type SetupEnd = "replied" | "ended" | "stalled"

/** Whether a `message.complete` says the turn completed with a reply. */
function completion(payload: Record<string, unknown>): SetupEnd {
  return (payload.outcome ?? "completed") === "completed" &&
    (payload.status ?? "complete") === "complete"
    ? "replied"
    : "ended"
}

/**
 * Sends the invitation's envelope as a hidden message to the Session Hermes
 * addresses as `sessionId` and waits for the Agent's reply, at most
 * `timeoutMs`. Every question, approval or connection card the turn raises is
 * declined at once (Hermes' own skip, and `deny`), and the turn carries on, so the Agent
 * cannot act for a guest who has not written yet. Resolves whether the Agent
 * replied; when it did not, the turn has been stopped first, if it may still
 * run.
 */
export async function runGuestSetup(
  host: GuestSetupHost,
  sessionId: string,
  instruction: string
): Promise<boolean> {
  let admission: string | undefined
  let generation: number | undefined
  /** How each admission's turn ended, as heard before Hermes named the setup's. */
  const ends = new Map<string, SetupEnd>()
  const declined = new Set<string>()
  let settle!: (end: SetupEnd) => void
  const outcome = new Promise<SetupEnd>((resolve) => (settle = resolve))
  let turnEnded!: () => void
  const ended = new Promise<void>((resolve) => (turnEnded = resolve))

  const decline = (event: HermesNativeEvent) => {
    const prompt = payloadOf(event)
    const card = event.type === "connection.request"
    const promptId = nativeId(card ? prompt.op_id : prompt.prompt_id, 256)
    if (!promptId || declined.has(promptId)) return
    declined.add(promptId)
    const approval = event.type === "approval.request"
    const answered = card
      ? host.respond("connection.respond", {
          owner: { type: "session", session_id: sessionId },
          op_id: promptId,
          result: DECLINED_CONNECTION,
        })
      : host.respond(approval ? "approval.respond" : "clarify.respond", {
          session_id: sessionId,
          execution_generation:
            prompt.execution_generation ?? event.execution_generation,
          prompt_id: promptId,
          // Hermes' own skip of a question is an empty answer.
          ...(approval ? { choice: "deny" } : { answer: "" }),
        })
    answered.catch((error: unknown) =>
      host.log?.warn(
        { reason: publicReason(error) },
        "hermes.invite.setup_decline_failed"
      )
    )
  }
  const concealment = host.concealed.begin(sessionId, (event) => {
    if (admission !== undefined && event.admission_id !== admission) return
    // Before Hermes names the setup's admission, the one streaming is it, and
    // stays concealed even if its answer never comes.
    if (admission === undefined && event.admission_id)
      concealment.admit(event.admission_id)
    if (event.execution_generation !== undefined)
      generation = event.execution_generation
    if (
      event.type === "clarify.request" ||
      event.type === "approval.request" ||
      event.type === "connection.request"
    )
      decline(event)
    else if (event.type === "message.complete" && event.admission_id) {
      const end = completion(payloadOf(event))
      if (admission === undefined) ends.set(event.admission_id, end)
      else {
        turnEnded()
        settle(end)
      }
    }
  })
  const timer = host.clock.setTimeout(() => settle("stalled"), host.timeoutMs)
  let release: (() => void) | undefined
  try {
    release = await host.hold(() => settle("stalled"))
    const sent = await host.submit(firstTurnEnvelope(instruction))
    // A refusal ran nothing; an answer that named no admission may have.
    if (sent.acknowledgement === "rejected") return false
    if (sent.acknowledgement === "accepted" && sent.admissionId) {
      admission = sent.admissionId
      concealment.admit(admission)
      const heard = ends.get(admission)
      if (heard) {
        turnEnded()
        settle(heard)
      }
    } else settle("stalled")
    const end = await outcome
    if (end === "stalled") {
      await host
        .interrupt(generation)
        .catch((error: unknown) =>
          host.log?.warn(
            { reason: publicReason(error) },
            "hermes.invite.setup_stop_failed"
          )
        )
      let grace: unknown
      await Promise.race([
        ended,
        new Promise<void>((resolve) => {
          grace = host.clock.setTimeout(resolve, SETUP_STOP_GRACE_MS)
        }),
      ])
      host.clock.clearTimeout(grace)
    }
    return end === "replied"
  } finally {
    host.clock.clearTimeout(timer)
    release?.()
    concealment.end()
  }
}
