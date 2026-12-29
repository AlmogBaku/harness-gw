import { isDeepStrictEqual } from "node:util"

import type { PromptTurnInput } from "../../core/events"
import {
  ServerTurnEndedError,
  ServerTurnUncertainError,
  type HandedPrompt,
  type ServerAttachmentStage,
  type ServerPromptQueue,
  type SessionScope,
  type WaitingPrompt,
} from "../../core/runtime"
import { OpenCodeClientError, type OpenCodeClient } from "./client"
import {
  openCodePrompt,
  validateOpenCodeLiveEvent,
  type ValidatedOpenCodeEvent,
} from "./events"
import { openCodeFailure } from "./failures"
import { followStream, type OpenCodeLink } from "./link"

type Listener = (waiting: readonly WaitingPrompt[]) => void

/** One Session's log, followed while anyone watches its list or waits on it. */
type Follower = {
  scope: SessionScope
  /** What waits, by id, in the order OpenCode took it; none until first read. */
  waiting?: Map<string, WaitingPrompt>
  listeners: Set<Listener>
  /** What the listeners were last told. */
  reported?: readonly WaitingPrompt[]
  /** The prompts sent from here that have neither entered nor been dropped. */
  pending: Map<string, PromiseWithResolvers<string>>
  stop(): void
  /** Ends the deletion watch, which runs while a prompt is pending. */
  stopDeletionWatch?: () => void
}

export type OpenCodePromptQueueOptions = Readonly<{
  client: Readonly<{
    sessions: Pick<OpenCodeClient["sessions"], "get" | "events">
    events: OpenCodeClient["events"]
  }>
  link: OpenCodeLink
  /** Reads the Session's whole log. */
  readLog(
    scope: SessionScope,
    signal?: AbortSignal
  ): Promise<ValidatedOpenCodeEvent[]>
  /** The id OpenCode is to store this prompt under. */
  promptId(scope: SessionScope, input: PromptTurnInput): string
  /**
   * Hands the prompt to OpenCode, resolving once it is stored there: `true`
   * when it had already entered the conversation.
   */
  submit(
    scope: SessionScope,
    input: PromptTurnInput,
    stage?: ServerAttachmentStage,
    signal?: AbortSignal
  ): Promise<boolean>
  /** Whether the prompt opens a turn, so it waits behind no other work. */
  opens(scope: SessionScope, id: string): boolean
}>

/** Whether an event stored the message `id`, rather than named it otherwise. */
function stores({ type, data }: ValidatedOpenCodeEvent, id: string) {
  return (
    type !== "session.next.prompt.admitted" &&
    !type.startsWith("session.next.revert.") &&
    (data.messageID === id || data.assistantMessageID === id)
  )
}

/**
 * The prompts a Session's whole log admits and never inserts. A committed
 * revert also drops the prompts taken after the message it goes back to.
 */
export function waitingOpenCodePrompts(log: readonly ValidatedOpenCodeEvent[]) {
  const waiting = new Map<string, { seq: number; prompt: WaitingPrompt }>()
  for (const event of log) {
    const prompt = openCodePrompt(event)
    if (prompt?.inserted) waiting.delete(prompt.id)
    else if (prompt)
      waiting.set(prompt.id, {
        seq: event.seq,
        prompt: { id: prompt.id, text: prompt.text },
      })
    if (event.type !== "session.next.revert.committed") continue
    const target = event.data.messageID as string
    const kept = log.find((stored) => stores(stored, target))
    for (const [id, { seq }] of waiting)
      if (kept && seq > kept.seq) waiting.delete(id)
  }
  return new Map([...waiting].map(([id, { prompt }]) => [id, prompt]))
}

/** A prompt OpenCode holds no more and never put in the conversation. */
function dropped() {
  return new ServerTurnEndedError("stopped", undefined, { unstored: true })
}

/**
 * OpenCode's own prompt queue. It stores every prompt at once and inserts it,
 * by default, at the running work's next step. Its Session log names both
 * moments, so the list is read from there, whoever sent the prompts and
 * whatever restarted since. OpenCode 1.19 takes no prompt back and steers with
 * none on request, so neither is offered.
 */
export class OpenCodePromptQueue implements ServerPromptQueue {
  readonly #options: OpenCodePromptQueueOptions
  readonly #followers = new Map<string, Follower>()

  constructor(options: OpenCodePromptQueueOptions) {
    this.#options = options
  }

  /** The Sessions followed; none once no one watches and nothing is pending. */
  get size() {
    return this.#followers.size
  }

  async send(
    scope: SessionScope,
    input: PromptTurnInput,
    stage?: ServerAttachmentStage,
    signal?: AbortSignal
  ): Promise<HandedPrompt> {
    const id = this.#options.promptId(scope, input)
    const follower = this.#follow(scope)
    // Pending before it is sent, so no insertion is missed.
    const insertion =
      follower.pending.get(id) ?? Promise.withResolvers<string>()
    follower.pending.set(id, insertion)
    // A caller that gave up on the send never reads it.
    insertion.promise.catch(() => undefined)
    follower.stopDeletionWatch ??= this.#watchDeletion(follower)
    try {
      if (await this.#options.submit(scope, input, stage, signal))
        this.#settle(follower, id, ({ resolve }) => resolve(id))
    } catch (error) {
      this.#settle(follower, id, ({ reject }) => reject(error))
      throw error
    }
    return { id, inserted: insertion.promise }
  }

  watch(scope: SessionScope, listener: Listener) {
    const follower = this.#follow(scope)
    // One function may watch twice, and each stops on its own.
    const heard: Listener = (waiting) => listener(waiting)
    follower.listeners.add(heard)
    if (follower.reported) heard(follower.reported)
    return () => {
      follower.listeners.delete(heard)
      this.#release(follower)
    }
  }

  /** Reports the list again where a prompt no longer opens a turn. */
  refresh(scope: SessionScope) {
    const follower = this.#followers.get(scope.providerSessionId)
    if (follower) this.#report(follower)
  }

  /** Ends every watch; what was still pending may enter unseen. */
  close() {
    for (const follower of [...this.#followers.values()])
      this.#end(follower, new ServerTurnUncertainError())
  }

  #follow(scope: SessionScope): Follower {
    const known = this.#followers.get(scope.providerSessionId)
    if (known) return known
    const follower: Follower = {
      scope,
      listeners: new Set(),
      pending: new Map(),
      stop: () => {},
    }
    this.#followers.set(scope.providerSessionId, follower)
    follower.stop = this.#watch(follower, "prompt-queue", (signal, lost) =>
      this.#dial(follower, signal, lost)
    )
    return follower
  }

  /** Keeps one watch of the Session up, ending the follower once it is gone. */
  #watch(
    follower: Follower,
    link: string,
    dial: (
      signal: AbortSignal,
      lost: (cause: unknown) => void
    ) => Promise<() => void>
  ) {
    const { agentId, sessionId } = follower.scope
    return this.#options.link.watch({
      dial,
      onError: (cause) => {
        if (openCodeFailure(cause)?.kind === "gone")
          this.#end(follower, dropped())
      },
      bindings: { link, agentId, sessionId },
    })
  }

  /** Reads the whole log, then follows it from there. */
  async #dial(
    follower: Follower,
    signal: AbortSignal,
    lost: (cause: unknown) => void
  ) {
    const { scope } = follower
    const { providerSessionId } = scope
    const log = await this.#options.readLog(scope, signal)
    let seen = log.at(-1)?.seq
    const source = await this.#options.client.sessions.events(
      providerSessionId,
      { ...(seen === undefined ? {} : { after: String(seen) }), signal }
    )
    this.#load(follower, log)
    return followStream(
      source,
      async (value) => {
        const event = validateOpenCodeLiveEvent(value, providerSessionId)
        if (seen !== undefined && event.seq <= seen) return
        seen = event.seq
        if (event.type !== "session.next.revert.committed")
          return this.#apply(follower, event)
        // Only the whole log tells which prompts a revert dropped.
        const reverted = await this.#options.readLog(scope, signal)
        seen = reverted.at(-1)?.seq
        this.#load(follower, reverted)
      },
      lost
    )
  }

  /** Takes the list, and how each pending prompt stands, from the whole log. */
  #load(follower: Follower, log: readonly ValidatedOpenCodeEvent[]) {
    const waiting = waitingOpenCodePrompts(log)
    follower.waiting = waiting
    for (const event of log) {
      const prompt = openCodePrompt(event)
      if (!prompt) continue
      const { id, inserted } = prompt
      if (inserted) this.#settle(follower, id, ({ resolve }) => resolve(id))
    }
    // What the log took and neither inserted nor holds was dropped.
    for (const event of log) {
      const id = openCodePrompt(event)?.id
      if (id !== undefined && !waiting.has(id))
        this.#settle(follower, id, ({ reject }) => reject(dropped()))
    }
    this.#report(follower)
  }

  #apply(follower: Follower, event: ValidatedOpenCodeEvent) {
    const prompt = openCodePrompt(event)
    if (!prompt) return
    const { id, text, inserted } = prompt
    if (inserted) {
      follower.waiting?.delete(id)
      this.#settle(follower, id, ({ resolve }) => resolve(id))
    } else follower.waiting?.set(id, { id, text })
    this.#report(follower)
  }

  #report(follower: Follower) {
    if (!follower.waiting) return
    const waiting = [...follower.waiting.values()].filter(
      ({ id }) => !this.#options.opens(follower.scope, id)
    )
    if (isDeepStrictEqual(waiting, follower.reported)) return
    follower.reported = waiting
    for (const listener of [...follower.listeners]) listener(waiting)
  }

  #settle(
    follower: Follower,
    id: string,
    settle: (insertion: PromiseWithResolvers<string>) => void
  ) {
    const insertion = follower.pending.get(id)
    if (!insertion) return
    follower.pending.delete(id)
    settle(insertion)
    this.#release(follower)
  }

  /**
   * A deleted Session's own stream only falls silent, so the server's push is
   * followed for the deletion, and each dial asks whether it was missed.
   */
  #watchDeletion(follower: Follower) {
    const { client } = this.#options
    const { providerSessionId } = follower.scope
    return this.#watch(
      follower,
      "prompt-queue-deletion",
      async (signal, lost) => {
        const release = followStream(
          await client.events(signal),
          ({ type, data }) => {
            if (
              type === "session.deleted" &&
              data.sessionID === providerSessionId
            )
              throw new OpenCodeClientError("not_found")
          },
          lost
        )
        try {
          await client.sessions.get(providerSessionId, signal)
        } catch (error) {
          release()
          throw error
        }
        return release
      }
    )
  }

  /** Stops what nothing needs any more. */
  #release(follower: Follower) {
    if (follower.pending.size) return
    follower.stopDeletionWatch?.()
    follower.stopDeletionWatch = undefined
    if (follower.listeners.size) return
    follower.stop()
    const { providerSessionId } = follower.scope
    if (this.#followers.get(providerSessionId) === follower)
      this.#followers.delete(providerSessionId)
  }

  /** Follows the Session no more; every pending prompt fails with `cause`. */
  #end(follower: Follower, cause: Error) {
    follower.listeners.clear()
    for (const { reject } of follower.pending.values()) reject(cause)
    follower.pending.clear()
    this.#release(follower)
  }
}
