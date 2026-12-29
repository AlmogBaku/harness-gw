import {
  RequestError,
  type ContentBlock,
} from "@agentclientprotocol/sdk/experimental/v2/unstable"

import {
  TurnEventKind,
  type PromptTurnInput,
  type TurnEventOf,
} from "../../core/events"
import {
  ServerTurnEndedError,
  ServerTurnUncertainError,
  type HandedPrompt,
  type ServerAttachmentStage,
  type ServerPromptQueue,
  type SessionScope,
  type WaitingPrompt,
} from "../../core/runtime"
import type { AgentConnection, OpenSession } from "./agent-connection"
import { promptBlocks } from "./attachments"

/** The key one Session's turn and waiting prompts are held under. */
export function sessionKey(scope: {
  agentId: string
  providerSessionId: string
}) {
  return `${scope.agentId}\u0000${scope.providerSessionId}`
}

/**
 * `blocks` marked as the prompt `promptId`. The `user_message` of a prompt
 * comes before the answer that names it, and prompts are not always taken in
 * the order they were sent, so the mark is what tells whose message it is:
 * the agent sends a prompt's blocks back as it got them.
 */
export function marked(
  [first, ...rest]: readonly ContentBlock[],
  promptId: string
): ContentBlock[] {
  return first
    ? [{ ...first, _meta: { hgw: { promptId } } } as ContentBlock, ...rest]
    : []
}

/** The id `marked` gave the prompt a user message holds, if it did. */
export function promptIdOf(update: {
  content?: ContentBlock[] | null
}): string | undefined {
  const meta = update.content?.[0]?._meta as
    | { hgw?: { promptId?: string } }
    | null
    | undefined
  return meta?.hgw?.promptId
}

type Waiting = Readonly<{
  text: string
  /** Asks the agent to take the prompt back. */
  withdrawal: AbortController
  inserted: PromiseWithResolvers<string>
}>

export type AcpPromptQueueOptions = Readonly<{
  /** The connection to one Agent's agent program. */
  connection(agentId: string): AgentConnection
  /** Hears a waiting prompt enter the conversation, at that point of it. */
  inserted(
    connection: AgentConnection,
    session: OpenSession,
    event: TurnEventOf<typeof TurnEventKind.PromptInserted>
  ): void
}>

/**
 * The prompts sent while a Session works. Each goes to the agent at once as a
 * `session/prompt`, which the agent answers when it takes the prompt in: at
 * its next tool boundary, or after the turn. The list is those not answered
 * yet, as ACP has none of its own, and it ends with the agent program.
 */
export class AcpPromptQueue implements ServerPromptQueue {
  readonly #options: AcpPromptQueueOptions
  readonly #waiting = new Map<string, Map<string, Waiting>>()
  readonly #watchers = new Map<
    string,
    Set<(waiting: readonly WaitingPrompt[]) => void>
  >()
  /** The last prompt on its way to the agent, by Session. */
  readonly #sending = new Map<string, Promise<void>>()

  constructor(options: AcpPromptQueueOptions) {
    this.#options = options
  }

  /** Whether a prompt handed over in the Session still waits. */
  holds(key: string) {
    return this.#waiting.has(key)
  }

  /**
   * Sends one prompt after those before it in its Session are sent, so none
   * overtakes one whose files are still written or whose Session still opens.
   */
  inOrder<T>(key: string, send: () => Promise<T>): Promise<T> {
    const sent = (this.#sending.get(key) ?? Promise.resolve()).then(send)
    const done = () => {
      if (this.#sending.get(key) === settled) this.#sending.delete(key)
    }
    const settled: Promise<void> = sent.then(done, done)
    this.#sending.set(key, settled)
    return sent
  }

  send(
    scope: SessionScope,
    input: PromptTurnInput,
    stage?: ServerAttachmentStage,
    signal?: AbortSignal
  ): Promise<HandedPrompt> {
    const key = sessionKey(scope)
    return this.inOrder(key, async () => {
      const blocks = await promptBlocks(input.prompt, stage, signal)
      const connection = this.#options.connection(scope.agentId)
      const session = await connection.open(scope.providerSessionId, signal)
      signal?.throwIfAborted()
      const id = crypto.randomUUID()
      const held: Waiting = {
        text: input.prompt,
        withdrawal: new AbortController(),
        inserted: Promise.withResolvers(),
      }
      const waiting = this.#waiting.get(key) ?? new Map<string, Waiting>()
      this.#waiting.set(key, waiting.set(id, held))
      this.#report(key)
      connection
        .prompt(session.sessionId, marked(blocks, id), held.withdrawal.signal)
        .then(
          // Its `user_message` said so already, where the agent kept the mark.
          (messageId) => this.insert(connection, session, id, messageId),
          (error: unknown) => {
            if (this.#take(key, id)) held.inserted.reject(neverInserted(error))
          }
        )
      return { id, inserted: held.inserted.promise }
    })
  }

  /** The agent took the prompt `id` in as the message `messageId`. */
  insert(
    connection: AgentConnection,
    session: OpenSession,
    id: string,
    messageId: string
  ) {
    const held = this.#take(
      sessionKey({
        agentId: connection.agentId,
        providerSessionId: session.sessionId,
      }),
      id
    )
    if (!held) return
    this.#options.inserted(connection, session, {
      kind: TurnEventKind.PromptInserted,
      promptId: id,
      messageId,
      text: held.text,
    })
    held.inserted.resolve(messageId)
  }

  /** The agent answers a prompt it had already taken in with its message. */
  async withdraw(
    scope: SessionScope,
    id: string
  ): Promise<"withdrawn" | "inserted"> {
    const held = this.#waiting.get(sessionKey(scope))?.get(id)
    if (!held) return "inserted"
    held.withdrawal.abort()
    try {
      await held.inserted.promise
      return "inserted"
    } catch (error) {
      if (error instanceof ServerTurnEndedError) return "withdrawn"
      throw error
    }
  }

  async withdrawAll(scope: SessionScope) {
    const waiting = this.#waiting.get(sessionKey(scope))
    await Promise.all(
      [...(waiting?.keys() ?? [])].map((id) => this.withdraw(scope, id))
    )
  }

  watch(
    scope: SessionScope,
    listener: (waiting: readonly WaitingPrompt[]) => void
  ) {
    const key = sessionKey(scope)
    const watchers = this.#watchers.get(key) ?? new Set()
    this.#watchers.set(key, watchers.add(listener))
    listener(this.#list(key))
    return () => {
      watchers.delete(listener)
      if (!watchers.size && this.#watchers.get(key) === watchers)
        this.#watchers.delete(key)
    }
  }

  #list(key: string): WaitingPrompt[] {
    return [...(this.#waiting.get(key) ?? [])].map(([id, { text }]) => ({
      id,
      text,
      withdrawable: true,
    }))
  }

  #report(key: string) {
    for (const listener of [...(this.#watchers.get(key) ?? [])])
      listener(this.#list(key))
  }

  #take(key: string, id: string) {
    const waiting = this.#waiting.get(key)
    const held = waiting?.get(id)
    if (!waiting || !held) return undefined
    waiting.delete(id)
    if (!waiting.size) this.#waiting.delete(key)
    this.#report(key)
    return held
  }
}

/** What a prompt that never got its message id rejects with. */
function neverInserted(error: unknown) {
  // A lost connection leaves unsaid whether the agent took it in.
  const ended =
    error instanceof RequestError
      ? new ServerTurnEndedError(
          error.code === RequestError.requestCancelled().code
            ? "stopped"
            : "failed",
          undefined,
          { unstored: true }
        )
      : new ServerTurnUncertainError()
  ended.cause = error
  return ended
}
