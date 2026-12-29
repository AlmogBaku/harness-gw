import { isDeepStrictEqual } from "node:util"

import {
  readSessionMessageIdentity,
  type SessionMessageEnvelope,
} from "@openclaw/gateway-client"
import {
  validateChatAbortParams,
  validateChatHistoryParams,
  validateChatSteerNowParams,
  type ChatInputReceipts,
  type ChatPendingInputsPage,
} from "@openclaw/gateway-protocol"
import {
  ChatInputReceiptsSchema,
  ChatPendingInputsPageSchema,
} from "@openclaw/gateway-protocol/schema"
import { Check } from "typebox/value"

import { defaultClock } from "../../../lifecycle"
import { isFirstTurnEnvelopeText } from "../../auth/guest-runtime-projection"
import type { PromptTurnInput } from "../../core/events"
import { createLink, type Link } from "../../core/link"
import {
  ServerTurnEndedError,
  ServerTurnSteerUnavailableError,
  type HandedPrompt,
  type ServerAttachmentStage,
  type ServerPromptQueue,
  type SessionScope,
  type WaitingPrompt,
} from "../../core/runtime"
import { messageText } from "./content"
import type { OpenClawRunRequestClient, OpenClawTurnWatch } from "./run"
import { sendUncertain } from "./run-errors"
import type { OpenClawSessionSubscriptions } from "./subscriptions"

/** The rows one page of pending inputs holds, and the receipts one read asks. */
const PENDING_PAGE = 20
const MAX_RECEIPTS = 50
/** The protocol's own bound: a waiting message is listed whole. */
const MAX_TEXT_CHARS = 500_000
/** The transcript rows a read of the queue drags along, which it ignores. */
const IGNORED_HISTORY_BYTES = 65_536

type Row = ChatPendingInputsPage["items"][number]
type Receipt = ChatInputReceipts[number]

/** One read of a Session's pending inputs, the newest first. */
type PendingInputs = {
  /** Undefined once the Session is gone. */
  sessionId?: string
  rows: Row[]
  receipts: ChatInputReceipts
  /** What the queue waits for besides a run: then no steer can take it. */
  waitingFor?: string
}

type Handed = PromiseWithResolvers<string> & {
  /** OpenClaw named it once: a receipt missing after that was dismissed. */
  receipted?: true
}

type SessionQueue = {
  scope: SessionScope
  handed: Map<string, Handed>
  /** The text of each prompt seen waiting, by its run, oldest first. */
  texts: Map<string, string>
  listeners: Set<(waiting: readonly WaitingPrompt[]) => void>
  /** The last list read, once there is one. */
  reported?: readonly WaitingPrompt[]
  stale: boolean
  reading?: Promise<void>
  link: Link
}

/** A prompt as the turn that took it in shows it. */
export type InsertedPrompt = {
  promptId: string
  messageId: string
  text: string
}

export type OpenClawPromptQueueOptions = Readonly<{
  client: OpenClawRunRequestClient
  subscriptions: OpenClawSessionSubscriptions
  watch: OpenClawTurnWatch
  /** Sends the prompt under `input.turnId`; settles once OpenClaw took it. */
  submit(
    scope: SessionScope,
    input: PromptTurnInput,
    attachments?: ServerAttachmentStage,
    signal?: AbortSignal
  ): Promise<void>
}>

/**
 * A stored user row the conversation shows as somebody's prompt: not one an
 * automation wrote, one OpenClaw hides, or a guest invitation's setup.
 */
export function storedPrompt(
  message: unknown,
  envelope?: SessionMessageEnvelope
) {
  const identity = readSessionMessageIdentity(message, envelope)
  if (
    identity?.role !== "user" ||
    identity.isImported ||
    !identity.id ||
    !identity.sendId ||
    !shown(message)
  )
    return undefined
  const { __openclaw } = message as {
    __openclaw?: { steerTargetRunId?: unknown }
  }
  return {
    promptId: identity.sendId,
    messageId: identity.id,
    text: messageText(message) ?? "",
    /** The run that took the prompt in while it ran. */
    steered: __openclaw?.steerTargetRunId,
  }
}

function shown(message: unknown) {
  const row = message as { display?: unknown; provenance?: { kind?: unknown } }
  return (
    row.display !== false &&
    (row.provenance?.kind ?? "external_user") === "external_user" &&
    !isFirstTurnEnvelopeText(messageText(message) ?? "")
  )
}

/** Whether a stored row joins several waiting prompts into one message. */
export function joinsPrompts(sendId: string) {
  return sendId.startsWith("followup-collect:")
}

/**
 * OpenClaw's own queue of a Session, as `chat.history` lists it
 * (`pendingInputs`). OpenClaw steers with a prompt sent while a run works, or
 * queues it, and keeps it through a restart. This holds only the last list and
 * who waits for an answer; a receipt, asked by the prompt's own run id, says
 * how each one ended even where the events of it were missed.
 */
export class OpenClawPromptQueue implements ServerPromptQueue {
  readonly #options: OpenClawPromptQueueOptions
  readonly #sessions = new Map<string, SessionQueue>()

  constructor(options: OpenClawPromptQueueOptions) {
    this.#options = options
  }

  async send(
    scope: SessionScope,
    input: PromptTurnInput,
    attachments?: ServerAttachmentStage,
    signal?: AbortSignal
  ): Promise<HandedPrompt> {
    const id = input.turnId
    const queue = this.#session(scope)
    const held: Handed = Promise.withResolvers<string>()
    // Nobody may be left to hear how it ended.
    held.promise.catch(() => undefined)
    // Held before the send: its row can be stored before its answer.
    queue.handed.set(id, held)
    this.#remember(queue, id, input.prompt)
    try {
      await this.#options.submit(scope, input, attachments, signal)
    } catch (error) {
      queue.handed.delete(id)
      this.#release(queue)
      throw error
    }
    return { id, inserted: held.promise }
  }

  async withdraw(scope: SessionScope, id: string) {
    const params = {
      sessionKey: scope.providerSessionId,
      agentId: scope.agentId,
      runId: id,
      discardPendingInput: true,
    }
    if (!validateChatAbortParams(params))
      throw new Error("Invalid OpenClaw chat.abort request")
    const answer = await this.#options.client.request<{ aborted?: unknown }>(
      "chat.abort",
      params
    )
    if (answer?.aborted !== true) {
      // It no longer waited: taken back by someone else, or taken in.
      const { receipts } = await this.#page(scope, { inputRunIds: [id] })
      const [receipt] = receipts
      if (receipt?.state !== "pending" || !receipt.cancelled)
        return "inserted" as const
    }
    const queue = this.#sessions.get(scopeKey(scope))
    if (queue) this.#settle(queue, id, (held) => held.reject(dropped()))
    return "withdrawn" as const
  }

  /**
   * Takes back each waiting prompt by its own id: every native call that
   * clears the queue as a whole stops the running work too.
   */
  async withdrawAll(scope: SessionScope) {
    const { rows } = await this.#read(scope, [])
    const ids = new Set([
      ...waitingRows(rows).map(({ runId }) => runId),
      ...(this.#sessions.get(scopeKey(scope))?.handed.keys() ?? []),
    ])
    const outcomes = await Promise.allSettled(
      [...ids].map((id) => this.withdraw(scope, id))
    )
    // One that could not be taken back keeps none of the others waiting.
    for (const outcome of outcomes)
      if (outcome.status === "rejected") throw outcome.reason
  }

  async steer(scope: SessionScope, id: string) {
    const { sessionId } = await this.#page(scope, {})
    const params = {
      sessionKey: scope.providerSessionId,
      agentId: scope.agentId,
      sessionId,
      runId: id,
      retryQueued: true,
    }
    if (!validateChatSteerNowParams(params))
      throw new ServerTurnSteerUnavailableError()
    const answer = await this.#options.client.request<{ status?: unknown }>(
      "chat.steerNow",
      params
    )
    // OpenClaw keeps a prompt it could not steer with where it waited.
    if (answer?.status === "queued") throw new ServerTurnSteerUnavailableError()
  }

  /** Reports nothing before the first read: an empty list would be a guess. */
  watch(
    scope: SessionScope,
    listener: (waiting: readonly WaitingPrompt[]) => void
  ) {
    const queue = this.#session(scope)
    queue.listeners.add(listener)
    if (queue.reported) listener(queue.reported)
    return () => {
      if (queue.listeners.delete(listener)) this.#release(queue)
    }
  }

  /**
   * The prompts the stored row `row` joined, where the run `runId` is of
   * them. OpenClaw's collect mode stores several waiting prompts as one
   * message and runs it as the last of them; only their receipts name them.
   */
  async joined(
    scope: SessionScope,
    runId: string,
    row: InsertedPrompt
  ): Promise<InsertedPrompt[]> {
    const texts = this.#sessions.get(scopeKey(scope))?.texts
    const { receipts } = await this.#page(scope, {
      inputRunIds: asked([runId, ...(texts?.keys() ?? [])]),
    })
    const joined = receipts.filter(
      (receipt) =>
        receipt.state === "consumed" &&
        receipt.consumedByEventId === row.messageId
    )
    if (!joined.some((receipt) => receipt.runId === runId)) return []
    return joined.map((receipt) => ({
      promptId: receipt.runId,
      messageId: insertedId(receipts, receipt)!,
      text: texts?.get(receipt.runId) ?? row.text,
    }))
  }

  #session(scope: SessionScope) {
    const key = scopeKey(scope)
    const existing = this.#sessions.get(key)
    if (existing) return existing
    const queue: SessionQueue = {
      scope,
      handed: new Map(),
      texts: new Map(),
      listeners: new Set(),
      stale: false,
      link: undefined!,
    }
    this.#sessions.set(key, queue)
    queue.link = this.#follow(queue)
    return queue
  }

  /** Follows a Session only while someone watches it or waits for an answer. */
  #release(queue: SessionQueue) {
    if (queue.listeners.size > 0 || queue.handed.size > 0) return
    const key = scopeKey(queue.scope)
    if (this.#sessions.get(key) !== queue) return
    this.#sessions.delete(key)
    queue.link.dispose()
  }

  /**
   * Reads the queue again whenever OpenClaw says the Session changed, and
   * after each reconnect. A read that fails redials on backoff.
   */
  #follow(queue: SessionQueue) {
    const { subscriptions, watch } = this.#options
    const { scope } = queue
    return createLink({
      ...watch,
      dial: async (signal, lost) => {
        let up = false
        /** A subscription lost before the link is up fails the dial. */
        let dropped: { cause: unknown } | undefined
        const refresh = () => {
          this.#refresh(queue).catch(lost)
        }
        const lease = await subscriptions.acquire(
          { agentId: scope.agentId, sessionKey: scope.providerSessionId },
          (event) => {
            if (event.event !== "session.message") return
            const payload = event.payload as Record<string, unknown>
            const identity = readSessionMessageIdentity(
              payload.message,
              payload
            )
            if (identity?.role !== "user" || !identity.id) return
            if (identity.sendId && queue.handed.has(identity.sendId))
              this.#settle(queue, identity.sendId, (held) =>
                held.resolve(identity.id!)
              )
            refresh()
          },
          refresh,
          (cause) => {
            if (up) lost(cause)
            else dropped = { cause }
          }
        )
        const unlisten = subscriptions.onSessionsChanged((sessionKey) => {
          if (
            sessionKey === undefined ||
            sessionKey === lease.key ||
            sessionKey === scope.providerSessionId
          )
            refresh()
        })
        // Redialing is what tells a Gateway that is back from one that refuses
        // this device for good.
        const ignoreDrop = watch.upstream?.subscribe((state) => {
          if (state === "lost") lost(new Error("The OpenClaw link dropped"))
        })
        const release = () => {
          unlisten()
          ignoreDrop?.()
          lease
            .release()
            .catch((err: unknown) =>
              watch.logger.warn({ err }, "openclaw.queue.release_failed")
            )
        }
        try {
          signal.throwIfAborted()
          await subscriptions.sessionEvents()
          await this.#refresh(queue)
          if (dropped) throw dropped.cause
        } catch (error) {
          release()
          throw error
        }
        up = true
        return release
      },
      onError: (cause) => {
        // Of these the link does not come back by itself.
        const kind = watch.publicError(cause)?.kind
        if (kind === "gone") this.#end(queue, dropped)
        else if (kind === "runtime_authentication_required")
          this.#end(queue, sendUncertain)
      },
      clock: defaultClock,
      bindings: {
        link: "openclaw-prompt-queue",
        agentId: scope.agentId,
        sessionId: scope.sessionId,
      },
    })
  }

  /** Reads the queue after every change so far; one read serves a burst. */
  #refresh(queue: SessionQueue) {
    queue.stale = true
    return (queue.reading ??= this.#readWhileStale(queue))
  }

  async #readWhileStale(queue: SessionQueue) {
    try {
      while (queue.stale) {
        queue.stale = false
        const handed = asked(queue.handed.keys())
        const pending = await this.#read(
          queue.scope,
          asked([...handed, ...queue.texts.keys()])
        )
        this.#answer(queue, handed, pending)
        this.#report(queue, pending)
      }
    } finally {
      // Cleared as the loop ends, so a change after it starts a read anew.
      queue.reading = undefined
    }
  }

  /** Answers each handed prompt the read shows taken in, or never to be. */
  #answer(
    queue: SessionQueue,
    asked: readonly string[],
    { sessionId, rows, receipts }: PendingInputs
  ) {
    if (sessionId === undefined) return this.#end(queue, dropped)
    for (const id of asked) {
      const held = queue.handed.get(id)
      if (!held) continue
      const receipt = receipts.find(({ runId }) => runId === id)
      const state = rows.find(({ runId }) => runId === id)?.state
      const messageId = receipt && insertedId(receipts, receipt)
      if (messageId) this.#settle(queue, id, () => held.resolve(messageId))
      // OpenClaw gave it up: a restart, an overflow, a policy.
      else if (state === "interrupted")
        this.#settle(queue, id, () =>
          held.reject(
            new ServerTurnEndedError("failed", undefined, { unstored: true })
          )
        )
      else if (
        receipt?.state === "pending" ? receipt.cancelled : held.receipted
      )
        this.#settle(queue, id, () => held.reject(dropped()))
      else if (receipt) held.receipted = true
    }
  }

  #report(queue: SessionQueue, { rows, waitingFor }: PendingInputs) {
    const waiting = waitingRows(rows)
      .toReversed()
      .map(({ runId, message, steerOutcome }): WaitingPrompt => {
        const text = messageText(message) ?? ""
        this.#remember(queue, runId, text)
        return {
          id: runId,
          text,
          withdrawable: true,
          ...(waitingFor || steerOutcome?.reason === "incompatible"
            ? {}
            : { steerable: true }),
        }
      })
    if (isDeepStrictEqual(waiting, queue.reported)) return
    queue.reported = waiting
    for (const listener of queue.listeners) listener(waiting)
  }

  #remember(queue: SessionQueue, id: string, text: string) {
    if (queue.texts.has(id)) return
    queue.texts.set(id, text)
    if (queue.texts.size > MAX_RECEIPTS)
      queue.texts.delete(queue.texts.keys().next().value!)
  }

  #settle(queue: SessionQueue, id: string, settle: (held: Handed) => void) {
    const held = queue.handed.get(id)
    if (!held) return
    queue.handed.delete(id)
    settle(held)
    this.#release(queue)
  }

  #end(queue: SessionQueue, cause: () => Error) {
    for (const id of [...queue.handed.keys()])
      this.#settle(queue, id, (held) => held.reject(cause()))
  }

  /**
   * The Session's pending inputs, with the receipts of `runIds`. OpenClaw
   * keeps ended rows among them, so it reads on only until it holds every
   * waiting row, and the row of each prompt whose receipt leaves its end open.
   */
  async #read(scope: SessionScope, runIds: readonly string[]) {
    const pending: PendingInputs = { rows: [], receipts: [] }
    let before: number | undefined
    do {
      const { page, receipts, sessionId } = await this.#page(
        scope,
        before === undefined
          ? runIds.length > 0
            ? { inputRunIds: runIds }
            : {}
          : { pendingBefore: before }
      )
      if (sessionId === undefined) return { rows: [], receipts: [] }
      if (before === undefined) {
        pending.sessionId = sessionId
        pending.receipts = receipts
        if (page.waitingFor) pending.waitingFor = page.waitingFor
      }
      pending.rows.push(...page.items)
      before = complete(pending, page.queuedCount ?? 0)
        ? undefined
        : page.nextBefore
    } while (before !== undefined)
    return pending
  }

  async #page(
    scope: SessionScope,
    part: { inputRunIds?: readonly string[]; pendingBefore?: number }
  ) {
    const params = {
      sessionKey: scope.providerSessionId,
      agentId: scope.agentId,
      limit: PENDING_PAGE,
      maxChars: MAX_TEXT_CHARS,
      maxBytes: IGNORED_HISTORY_BYTES,
      ...part,
    }
    if (!validateChatHistoryParams(params))
      throw new Error("Invalid OpenClaw chat.history request")
    const answer = await this.#options.client.request<{
      sessionId?: string
      pendingInputs?: unknown
      inputReceipts?: unknown
    }>("chat.history", params)
    const page = answer.pendingInputs ?? { items: [], total: 0 }
    const receipts = answer.inputReceipts ?? []
    if (
      !Check(ChatPendingInputsPageSchema, page) ||
      !Check(ChatInputReceiptsSchema, receipts)
    )
      throw new Error("Invalid OpenClaw chat.history response")
    return { page, receipts, sessionId: answer.sessionId }
  }
}

function scopeKey(scope: SessionScope) {
  return `${scope.agentId}\u0000${scope.providerSessionId}`
}

/** The run ids one read asks the receipts of. */
function asked(runIds: Iterable<string>) {
  return [...new Set(runIds)].slice(0, MAX_RECEIPTS)
}

/** The rows of the conversation that wait behind the running work. */
function waitingRows(rows: readonly Row[]) {
  return rows.filter(
    (row): row is Row & { runId: string } =>
      row.queued === true && row.runId !== undefined && shown(row.message)
  )
}

function complete({ rows, receipts }: PendingInputs, queuedCount: number) {
  return (
    rows.filter(({ queued }) => queued).length >= queuedCount &&
    receipts.every(
      (receipt) =>
        receipt.state === "consumed" ||
        receipt.queued ||
        receipt.cancelled ||
        rows.some(({ runId }) => runId === receipt.runId)
    )
  )
}

/**
 * The message id a consumed prompt is known by: the stored row's, or one of
 * its own where the row joins it with others, since no two prompts may share
 * a message id.
 */
function insertedId(receipts: readonly Receipt[], receipt: Receipt) {
  if (receipt.state !== "consumed") return undefined
  const { runId, consumedByEventId } = receipt
  return receipts.some(
    (other) =>
      other.state === "consumed" &&
      other.runId !== runId &&
      other.consumedByEventId === consumedByEventId
  )
    ? `${consumedByEventId}:${runId}`
    : consumedByEventId
}

function dropped() {
  return new ServerTurnEndedError("stopped", undefined, { unstored: true })
}
