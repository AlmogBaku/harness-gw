import { describe, expect, it, vi } from "vitest"

import { captureLogs } from "../../test/support/log-capture"
import type { PromptTurnInput } from "./events"
import { providerSessionId, sessionId } from "./ids"
import { READY_LINK } from "./link"
import {
  ServerTurnConflictError,
  ServerTurnEndedError,
  type HandedPrompt,
  type ServerPromptQueue,
  type ServerTurnEngine,
  type ServerTurnHandle,
  type SessionScope,
} from "./runtime"
import { SessionCoordinator } from "./session-coordinator"

const scope: SessionScope = {
  agentId: "researcher",
  providerSessionId: providerSessionId("stored-1"),
  sessionId: sessionId("stored-1"),
}
const access = { membershipId: "operator", principalId: "operator" }

function prompt(turnId: string): PromptTurnInput {
  return { turnId, messageId: `minted-${turnId}`, prompt: turnId }
}

/** A runtime that holds what it is handed until the test inserts it. */
function fakeRuntime({ busy = false }: { busy?: boolean } = {}) {
  const calls: string[] = []
  const waiting = new Map<string, PromiseWithResolvers<string>>()
  const drop = (id: string) => {
    const held = waiting.get(id)
    if (!held) return "inserted" as const
    waiting.delete(id)
    held.reject(
      new ServerTurnEndedError("stopped", undefined, { unstored: true })
    )
    return "withdrawn" as const
  }
  const handle: ServerTurnHandle = {
    events: {
      [Symbol.asyncIterator]: () => ({
        next: () => new Promise(() => undefined),
      }),
    },
    settled: new Promise(() => undefined),
    stop: async () => {
      calls.push("stop")
      return "stopping"
    },
    recoveryPosition: () => undefined,
  }
  const queue = {
    send: vi.fn(
      async (
        _scope: SessionScope,
        input: PromptTurnInput
      ): Promise<HandedPrompt> => {
        const held = Promise.withResolvers<string>()
        waiting.set(input.prompt, held)
        return { id: input.prompt, inserted: held.promise }
      }
    ),
    withdraw: async (_scope: SessionScope, id: string) => drop(id),
    withdrawAll: async () => {
      calls.push("withdraw-all")
      for (const id of [...waiting.keys()]) drop(id)
    },
    watch: () => () => undefined,
  } satisfies ServerPromptQueue
  const engine = {
    start: vi.fn<ServerTurnEngine["start"]>(async () => {
      if (busy) throw new ServerTurnConflictError()
      return handle
    }),
    recover: async () => handle,
    queue,
  } satisfies ServerTurnEngine
  const insert = (id: string) => {
    waiting.get(id)!.resolve(`stored-${id}`)
    waiting.delete(id)
  }
  return { engine, queue, calls, insert, waiting }
}

function coordinator(engine: ServerTurnEngine) {
  return new SessionCoordinator({
    engine,
    readings: {
      context: vi.fn(),
      models: vi.fn(),
      updateModel: vi.fn(),
      createSession: vi.fn(),
      publicError: () => undefined,
      link: READY_LINK,
    },
    maxActiveExecutions: 8,
    maxSubscriberEvents: 8,
    maxSubscriberBytes: 64 * 1024,
    logger: captureLogs().logger,
  })
}

const cancelled = { name: "ServerTurnEndedError", ending: "stopped" }

describe("a prompt sent while the Session works", () => {
  it("is answered with its stored id only once the runtime inserts it", async () => {
    const runtime = fakeRuntime()
    const sessions = coordinator(runtime.engine)
    await sessions.start(scope, prompt("first"), access)
    const answered = vi.fn()
    const sent = sessions
      .start(scope, prompt("second"), access)
      .then((answer) => {
        answered()
        return answer
      })
    await vi.waitFor(() => expect(runtime.waiting.has("second")).toBe(true))
    expect(answered).not.toHaveBeenCalled()
    runtime.insert("second")
    await expect(sent).resolves.toMatchObject({
      messageId: "stored-second",
      waited: true,
    })
    expect(runtime.engine.start).toHaveBeenCalledTimes(1)
  })

  it("goes to the runtime when only the runtime knows it is busy", async () => {
    const runtime = fakeRuntime({ busy: true })
    const sent = coordinator(runtime.engine).start(
      scope,
      prompt("first"),
      access
    )
    await vi.waitFor(() => expect(runtime.waiting.has("first")).toBe(true))
    runtime.insert("first")
    await expect(sent).resolves.toMatchObject({ messageId: "stored-first" })
  })

  it("is refused where the runtime takes none, and for a rewind", async () => {
    const { engine } = fakeRuntime()
    const without = coordinator({
      start: engine.start,
      recover: engine.recover,
    })
    await without.start(scope, prompt("first"), access)
    await expect(
      without.start(scope, prompt("second"), access)
    ).rejects.toBeInstanceOf(ServerTurnConflictError)
    const sessions = coordinator(engine)
    await sessions.start(scope, prompt("first"), access)
    await expect(
      sessions.start(scope, { ...prompt("edit"), rewindSourceId: "m1" }, access)
    ).rejects.toBeInstanceOf(ServerTurnConflictError)
    expect(engine.queue.send).not.toHaveBeenCalled()
  })

  it("is handed over once when its client repeats it, with one answer", async () => {
    const runtime = fakeRuntime()
    const sessions = coordinator(runtime.engine)
    await sessions.start(scope, prompt("first"), access)
    const send = () =>
      sessions.start(
        scope,
        {
          clientId: "c1",
          sent: "second",
          prepare: async () => ({ prompt: "second" }),
        },
        access
      )
    const sends = [send(), send()]
    await vi.waitFor(() => expect(runtime.waiting.has("second")).toBe(true))
    runtime.insert("second")
    const answers = await Promise.all([...sends, send()])
    expect(answers.map(({ messageId }) => messageId)).toEqual(
      Array(3).fill("stored-second")
    )
    expect(runtime.queue.send).toHaveBeenCalledTimes(1)
  })

  it("is taken back when its sender cancels the request", async () => {
    const runtime = fakeRuntime()
    const sessions = coordinator(runtime.engine)
    await sessions.start(scope, prompt("first"), access)
    const request = new AbortController()
    const sent = sessions.start(scope, prompt("second"), access, {
      signal: request.signal,
    })
    await vi.waitFor(() => expect(runtime.waiting.has("second")).toBe(true))
    request.abort()
    await expect(sent).rejects.toMatchObject(cancelled)
  })
})

describe("Stop with prompts waiting", () => {
  it("takes them all back before it stops the work, and spares a later one", async () => {
    const runtime = fakeRuntime()
    const sessions = coordinator(runtime.engine)
    await sessions.start(scope, prompt("first"), access)
    const sent = ["second", "third"].map((id) =>
      sessions.start(scope, prompt(id), access)
    )
    const refused = Promise.all(
      sent.map((send) => expect(send).rejects.toMatchObject(cancelled))
    )
    await vi.waitFor(() => expect(runtime.waiting.size).toBe(2))
    await sessions.stop(scope)
    await refused
    expect(runtime.calls).toEqual(["withdraw-all", "stop"])

    const later = sessions.start(scope, prompt("later"), access)
    await vi.waitFor(() => expect(runtime.waiting.has("later")).toBe(true))
    runtime.insert("later")
    await expect(later).resolves.toMatchObject({ messageId: "stored-later" })
  })

  it("covers a prompt the runtime was still taking", async () => {
    const runtime = fakeRuntime()
    const sessions = coordinator(runtime.engine)
    await sessions.start(scope, prompt("first"), access)
    const taken = Promise.withResolvers<void>()
    const { send } = runtime.queue
    const take = send.getMockImplementation()!
    send.mockImplementation(async (...args) => {
      await taken.promise
      return take(...args)
    })
    const sent = sessions.start(scope, prompt("second"), access)
    const refused = expect(sent).rejects.toMatchObject(cancelled)
    await vi.waitFor(() => expect(send).toHaveBeenCalled())
    await sessions.stop(scope)
    taken.resolve()
    await refused
  })
})
