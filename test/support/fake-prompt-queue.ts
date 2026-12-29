import { vi } from "vitest"

import type { PromptTurnInput } from "../../src/core/events"
import {
  ServerTurnEndedError,
  type HandedPrompt,
  type ServerPromptQueue,
  type SessionScope,
  type WaitingPrompt,
} from "../../src/core/runtime"

/** A runtime's queue that holds what it is handed until the test inserts it. */
export function fakePromptQueue() {
  const calls: string[] = []
  const waiting = new Map<string, PromiseWithResolvers<string>>()
  const listeners = new Set<(waiting: readonly WaitingPrompt[]) => void>()
  const list = (): WaitingPrompt[] =>
    [...waiting.keys()].map((id) => ({ id, text: id, withdrawable: true }))
  const report = () => {
    for (const listener of listeners) listener(list())
  }
  const take = (id: string) => {
    const held = waiting.get(id)
    waiting.delete(id)
    report()
    return held
  }
  const drop = (id: string) => {
    const held = take(id)
    held?.reject(
      new ServerTurnEndedError("stopped", undefined, { unstored: true })
    )
    return held ? ("withdrawn" as const) : ("inserted" as const)
  }
  const queue = {
    send: vi.fn(
      async (
        _scope: SessionScope,
        input: PromptTurnInput
      ): Promise<HandedPrompt> => {
        const held = Promise.withResolvers<string>()
        waiting.set(input.prompt, held)
        report()
        return { id: input.prompt, inserted: held.promise }
      }
    ),
    withdraw: async (_scope: SessionScope, id: string) => drop(id),
    withdrawAll: async () => {
      calls.push("withdraw-all")
      for (const id of [...waiting.keys()]) drop(id)
    },
    watch: (_scope, listener) => {
      listeners.add(listener)
      listener(list())
      return () => listeners.delete(listener)
    },
  } satisfies ServerPromptQueue
  /** The prompt, named by its text, entered the conversation. */
  const insert = (id: string) => take(id)!.resolve(`stored-${id}`)
  return { queue, calls, insert, waiting }
}
