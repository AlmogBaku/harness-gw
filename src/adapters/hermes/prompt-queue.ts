import { isDeepStrictEqual } from "node:util"

import { isFirstTurnEnvelopeText } from "../../auth/guest-runtime-projection"
import type { PromptTurnInput } from "../../core/events"
import {
  ServerTurnConflictError,
  ServerTurnEndedError,
  ServerTurnUncertainError,
  type HandedPrompt,
  type ServerAttachmentStage,
  type ServerPromptQueue,
  type WaitingPrompt,
} from "../../core/runtime"
import { stagedHermesImages } from "./content"
import type { HermesAttachmentScope } from "./attachment-registry"
import { hermesAdmissionMessageId, hermesPromptText } from "./history"
import { isRecord, nativeId, sessionKey } from "./native"
import { payloadOf, type HermesNativeEvent } from "./run-frames"
import { assertTurnSize, REFUSAL_FAILURES } from "./run-failures"
import type {
  HermesSubmitOutcome,
  HermesSubmitPrompt,
  HermesSubmitRejection,
} from "./run-native"
import type { HermesTurnScope } from "./run-state"

/** How many sends that open their own turn are remembered, across Sessions. */
const MAX_OWN_SUBMISSIONS = 256

/** What Hermes says became of one admission (`AdmissionReceipt`). */
export type HermesReceipt = { status: string; outcome?: string }

/** The native writes behind the queue: `run-native.ts` makes them. */
export type HermesQueueNative = {
  /** Binds the Session, so its frames reach this socket. */
  resume(scope: HermesAttachmentScope): Promise<unknown>
  submit(
    prompt: HermesSubmitPrompt,
    signal?: AbortSignal
  ): Promise<HermesSubmitOutcome>
  /** `prompt.cancel` of each admission, the queued ones first. */
  withdraw(
    scope: HermesAttachmentScope,
    admissionIds: readonly string[]
  ): Promise<void>
  /** `prompt.steer_queued`: the queued admission joins the running turn. */
  steerQueued(scope: HermesAttachmentScope, admissionId: string): Promise<void>
  /** `prompt.receipt`; undefined for a Session or admission Hermes lacks. */
  receipt(
    scope: HermesAttachmentScope,
    admissionId: string
  ): Promise<HermesReceipt | undefined>
}

/** One `pending[]` row a conversation shows (`PendingAdmission`). */
type PendingRow = {
  id: string
  text: string
  queued: boolean
  /** In transfer to the running turn, whose generation it then carries. */
  steering: boolean
  steerable: boolean
  generation?: number
}

/**
 * A prompt the running turn took in: it opened or joined it, or steered it.
 * Hermes stores those it joins as the one message of the turn's opener, so a
 * joined one has that message's id, and as its text all of it so far.
 */
export type InsertedPrompt = {
  id: string
  messageId: string
  text: string
  steered: boolean
}

type SessionQueue = {
  rows: readonly PendingRow[]
  /** The turn Hermes runs, and the prompts it took in. */
  running?: {
    generation: number
    opener?: string
    took: Map<string, InsertedPrompt>
  }
  /** Each prompt this gateway handed over that has not settled. */
  handed: Map<string, PromiseWithResolvers<string>>
  listeners: Set<(waiting: readonly WaitingPrompt[]) => void>
  reported: readonly WaitingPrompt[]
}

/**
 * Hermes' own queue of a Session, as its `session.info` and its resume list it
 * (`pending[]`). Hermes stores every prompt it is sent, runs them in its own
 * order, joins the compatible ones into one turn, and keeps them through a
 * restart: this holds only its latest word, and who waits for an answer.
 *
 * `message.start` alone proves an admission began, since a claim Hermes takes
 * back reads `started` for a moment too. It names the first prompt of a joined
 * turn; the others are listed `started` in the same generation.
 */
export class HermesPromptQueue implements ServerPromptQueue {
  readonly #native: HermesQueueNative
  readonly #sessions = new Map<string, SessionQueue>()
  readonly #own = new Set<string>()

  constructor(native: HermesQueueNative) {
    this.#native = native
  }

  /** Leaves the send that opens the turn `turnId` out of the list. */
  opens(turnId: string) {
    this.#own.add(turnId)
    if (this.#own.size > MAX_OWN_SUBMISSIONS)
      this.#own.delete(this.#own.keys().next().value!)
  }

  async send(
    scope: HermesTurnScope,
    input: PromptTurnInput,
    attachments?: ServerAttachmentStage,
    signal?: AbortSignal
  ): Promise<HandedPrompt> {
    const text = input.prompt.trim()
    assertTurnSize(text)
    // One refused as the opening of a turn waits after all.
    this.#own.delete(input.turnId)
    const prompt: HermesSubmitPrompt = {
      scope,
      text,
      turnId: input.turnId,
      waits: true,
      ...(attachments?.public.length
        ? { images: stagedHermesImages(attachments) }
        : {}),
    }
    await this.#native.resume(scope)
    let outcome = await this.#native.submit(prompt, signal)
    // The binding was refused, so nothing was stored: the same write, once.
    if (
      outcome.acknowledgement === "rejected" &&
      outcome.reason === "session-gone"
    ) {
      await this.#native.resume(scope)
      outcome = await this.#native.submit(
        outcome.refused ? { ...prompt, refused: outcome.refused } : prompt,
        signal
      )
    }
    if (outcome.acknowledgement === "rejected") throw refusal(outcome.reason)
    if (
      outcome.acknowledgement === "uncertain" ||
      outcome.admissionId === undefined
    )
      throw new ServerTurnUncertainError()
    const id = outcome.admissionId
    const queue = this.#queue(scope)
    const held = Promise.withResolvers<string>()
    // Nobody may be left to hear how it ended.
    held.promise.catch(() => undefined)
    queue.handed.set(id, held)
    this.#settleHanded(scope, queue)
    return { id, inserted: held.promise }
  }

  async withdraw(scope: HermesAttachmentScope, id: string) {
    const queue = this.#queue(scope)
    if (queue.running?.took.has(id)) return "inserted" as const
    await this.#native.withdraw(scope, [id])
    const receipt = await this.#native.receipt(scope, id)
    this.#settle(queue, id, receipt)
    return receipt?.outcome === "cancelled"
      ? ("withdrawn" as const)
      : ("inserted" as const)
  }

  async withdrawAll(scope: HermesAttachmentScope) {
    const queue = this.#queue(scope)
    const ids = new Set([
      ...waitingRows(queue).map(({ id }) => id),
      ...queue.handed.keys(),
    ])
    if (ids.size === 0) return
    await this.#native.withdraw(scope, [...ids])
    await Promise.all(
      [...queue.handed.keys()].map((id) => this.#ask(scope, queue, id))
    )
  }

  async steer(scope: HermesAttachmentScope, id: string) {
    await this.#native.steerQueued(scope, id)
  }

  watch(
    scope: HermesAttachmentScope,
    listener: (waiting: readonly WaitingPrompt[]) => void
  ) {
    const queue = this.#queue(scope)
    queue.listeners.add(listener)
    listener(queue.reported)
    return () => {
      queue.listeners.delete(listener)
    }
  }

  /** Reads one live frame of the Session, before any run is shown it. */
  observe(scope: HermesAttachmentScope, event: HermesNativeEvent) {
    if (event.type === "message.start") {
      if (event.execution_generation === undefined) return
      const queue = this.#queue(scope)
      this.#runs(queue, event.execution_generation, event.admission_id)
      this.#update(scope, queue)
    } else if (event.type === "session.info") {
      const { pending } = payloadOf(event)
      if (!Array.isArray(pending)) return
      const queue = this.#queue(scope)
      queue.rows = this.#rows(pending)
      this.#update(scope, queue)
    }
  }

  /** Reads what a resume or a create answers of the Session. */
  resumed(scope: HermesAttachmentScope, answer: Record<string, unknown>) {
    const queue = this.#queue(scope)
    const pending = Array.isArray(answer.pending) ? answer.pending : []
    queue.rows = this.#rows(pending)
    // The socket may have missed the turn's start.
    const opener = queue.rows.find((row) => !row.queued && !row.steering)
    if (answer.running === true && opener?.generation !== undefined)
      this.#runs(queue, opener.generation, opener.id)
    this.#update(scope, queue)
  }

  /** The Session is gone, and every prompt it held with it. */
  gone(scope: HermesAttachmentScope) {
    const queue = this.#sessions.get(sessionKey(scope))
    if (!queue) return
    this.#sessions.delete(sessionKey(scope))
    for (const { reject } of queue.handed.values()) reject(dropped())
  }

  /**
   * The prompts the turn of `generation` took in so far, or the running turn
   * where a run does not know its own.
   */
  insertedIn(
    scope: HermesAttachmentScope,
    generation: number | undefined
  ): readonly InsertedPrompt[] {
    const running = this.#sessions.get(sessionKey(scope))?.running
    return !running ||
      (generation !== undefined && generation !== running.generation)
      ? []
      : [...running.took.values()]
  }

  #queue(scope: HermesAttachmentScope) {
    const key = sessionKey(scope)
    let queue = this.#sessions.get(key)
    if (!queue) {
      queue = {
        rows: [],
        handed: new Map(),
        listeners: new Set(),
        reported: [],
      }
      this.#sessions.set(key, queue)
    }
    return queue
  }

  #runs(queue: SessionQueue, generation: number, opener: string | undefined) {
    if (queue.running?.generation === generation) return
    queue.running = {
      generation,
      ...(opener === undefined ? {} : { opener }),
      took: new Map(),
    }
  }

  /**
   * The rows that are the conversation's own: not the send of a turn that
   * opens here, a result Hermes admitted itself, or text no client may show.
   */
  #rows(pending: readonly unknown[]): PendingRow[] {
    return pending.flatMap((row) => {
      if (!isRecord(row)) return []
      const id = nativeId(row.admission_id, 512)
      if (
        id === undefined ||
        typeof row.text !== "string" ||
        (row.status !== "queued" && row.status !== "started") ||
        row.automation === true ||
        row.display_kind === "hidden" ||
        isFirstTurnEnvelopeText(row.text) ||
        (typeof row.input_id === "string" && this.#own.has(row.input_id))
      )
        return []
      return [
        {
          id,
          text: hermesPromptText(row.text),
          queued: row.status === "queued",
          steering: row.steering === true,
          steerable:
            Array.isArray(row.controls) && row.controls.includes("steer"),
          ...(Number.isSafeInteger(row.execution_generation)
            ? { generation: row.execution_generation as number }
            : {}),
        },
      ]
    })
  }

  /** Marks what the running turn took in, then tells who waits for either. */
  #update(scope: HermesAttachmentScope, queue: SessionQueue) {
    const { running } = queue
    if (running)
      for (const row of queue.rows)
        if (
          row.id === running.opener ||
          (!row.queued && row.generation === running.generation)
        )
          this.#took(running, row)
        // Hermes takes a steer back that its turn ended without reading.
        else if (row.queued && running.took.get(row.id)?.steered)
          running.took.delete(row.id)
    this.#settleHanded(scope, queue)
    const waiting = waitingRows(queue).map(
      ({ id, text, steerable }): WaitingPrompt => ({
        id,
        text,
        withdrawable: true,
        ...(steerable ? { steerable: true } : {}),
      })
    )
    if (isDeepStrictEqual(waiting, queue.reported)) return
    queue.reported = waiting
    for (const listener of queue.listeners) listener(waiting)
  }

  #took(running: NonNullable<SessionQueue["running"]>, row: PendingRow) {
    const { took, opener } = running
    const { id, text, steering: steered } = row
    if (took.get(id)?.steered === steered) return
    const own = { id, messageId: hermesAdmissionMessageId(id), text, steered }
    const opened = opener === undefined ? undefined : took.get(opener)
    if (steered || !opened || id === opener) {
      took.set(id, own)
      return
    }
    const joined = [...took.values()].findLast(
      ({ messageId }) => messageId === opened.messageId
    )!
    took.set(id, {
      ...own,
      messageId: opened.messageId,
      text: `${joined.text}\n\n${text}`,
    })
  }

  /** Answers each handed prompt that began, and asks after each unlisted one. */
  #settleHanded(scope: HermesAttachmentScope, queue: SessionQueue) {
    for (const [id, held] of queue.handed) {
      const taken = queue.running?.took.get(id)
      if (taken) {
        queue.handed.delete(id)
        held.resolve(taken.messageId)
      } else if (!queue.rows.some((row) => row.id === id))
        // It ran while no frame reached this socket, or someone withdrew it.
        // A failed ask leaves it to the next list.
        this.#ask(scope, queue, id).catch(() => undefined)
    }
  }

  async #ask(scope: HermesAttachmentScope, queue: SessionQueue, id: string) {
    this.#settle(queue, id, await this.#native.receipt(scope, id))
  }

  #settle(queue: SessionQueue, id: string, receipt: HermesReceipt | undefined) {
    const held = queue.handed.get(id)
    if (!held || (receipt && receipt.status !== "terminal")) return
    queue.handed.delete(id)
    if (!receipt || receipt.outcome === "cancelled") held.reject(dropped())
    else held.resolve(hermesAdmissionMessageId(id))
  }
}

/** The rows still queued behind the running turn. */
function waitingRows({ rows, running }: SessionQueue) {
  return rows.filter(({ id, queued }) => queued && !running?.took.has(id))
}

function dropped() {
  return new ServerTurnEndedError("stopped", undefined, { unstored: true })
}

/** What the sender hears of a prompt Hermes did not take. */
function refusal(reason: HermesSubmitRejection) {
  if (reason === "busy") return new ServerTurnConflictError()
  const { code } =
    reason === "session-gone" || reason === "command-with-attachments"
      ? REFUSAL_FAILURES.invalid
      : REFUSAL_FAILURES[reason]
  return new ServerTurnEndedError("failed", code, { unstored: true })
}
