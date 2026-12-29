import { describe, expect, it, vi } from "vitest"

import { useFakeClock } from "../../test/support/fake-clock"
import { fakePromptQueue } from "../../test/support/fake-prompt-queue"
import { captureLogs } from "../../test/support/log-capture"
import { TurnEventKind, type PromptTurnInput, type TurnEvent } from "./events"
import { providerSessionId, sessionId } from "./ids"
import { ADMISSION_DEADLINE_MS } from "./limits"
import { READY_LINK } from "./link"
import {
  ServerTurnConflictError,
  ServerTurnUncertainError,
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

/** An engine over that queue, whose `busy` start finds native work running. */
function fakeRuntime({ busy = false }: { busy?: boolean } = {}) {
  const fake = fakePromptQueue()
  const handle: ServerTurnHandle = {
    events: {
      [Symbol.asyncIterator]: () => ({
        next: () => new Promise(() => undefined),
      }),
    },
    settled: new Promise(() => undefined),
    stop: async () => {
      fake.calls.push("stop")
      return "stopping"
    },
    recoveryPosition: () => undefined,
  }
  const engine = {
    start: vi.fn<ServerTurnEngine["start"]>(async () => {
      if (busy) throw new ServerTurnConflictError()
      return handle
    }),
    recover: async () => handle,
    queue: fake.queue,
  } satisfies ServerTurnEngine
  return { engine, ...fake }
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

/** The runtime takes its next prompts only once the test lets it. */
function slowQueue({ queue: { send } }: ReturnType<typeof fakeRuntime>) {
  const taken = Promise.withResolvers<void>()
  const now = send.getMockImplementation()!
  send.mockImplementation(async (...args) => {
    await taken.promise
    return now(...args)
  })
  return {
    taking: () => vi.waitFor(() => expect(send).toHaveBeenCalled()),
    take: taken.resolve,
  }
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
    const { taking, take } = slowQueue(runtime)
    const sent = sessions.start(scope, prompt("second"), access)
    const refused = expect(sent).rejects.toMatchObject(cancelled)
    await taking()
    const stopped = sessions.stop(scope)
    await new Promise((resolve) => setImmediate(resolve))
    // Stopped first, the runtime would run it as its next turn.
    expect(runtime.calls).not.toContain("stop")
    take()
    await refused
    await stopped
    expect(runtime.calls).toContain("stop")
  })

  it("leaves one being taken to wait where the runtime takes none back", async () => {
    const runtime = fakeRuntime()
    const { send, watch } = runtime.queue
    const sessions = coordinator({
      ...runtime.engine,
      queue: { send, watch },
    })
    await sessions.start(scope, prompt("first"), access)
    const { taking, take } = slowQueue(runtime)
    const sent = sessions.start(scope, prompt("second"), access)
    await taking()
    await sessions.stop(scope)
    take()
    await vi.waitFor(() => expect(runtime.waiting.has("second")).toBe(true))
    runtime.insert("second")
    await expect(sent).resolves.toMatchObject({ messageId: "stored-second" })
  })

  it("refuses one still being prepared, which never reaches the runtime", async () => {
    const runtime = fakeRuntime()
    const sessions = coordinator(runtime.engine)
    await sessions.start(scope, prompt("first"), access)
    const prepared = Promise.withResolvers<{ prompt: string }>()
    const prepare = vi.fn(() => prepared.promise)
    const sent = sessions.start(
      scope,
      { clientId: "c1", sent: "second", prepare },
      access
    )
    const refused = expect(sent).rejects.toMatchObject(cancelled)
    await vi.waitFor(() => expect(prepare).toHaveBeenCalled())
    await sessions.stop(scope)
    prepared.resolve({ prompt: "second" })
    await refused
    expect(runtime.queue.send).not.toHaveBeenCalled()
  })
})

describe("a prompt the runtime is slow to take", () => {
  it("is taken back when its sender gives up meanwhile", async () => {
    const runtime = fakeRuntime()
    const sessions = coordinator(runtime.engine)
    await sessions.start(scope, prompt("first"), access)
    const { taking, take } = slowQueue(runtime)
    const gone = new AbortController()
    const sent = sessions.start(scope, prompt("second"), access, {
      signal: gone.signal,
      cancelled: gone.signal,
    })
    const refused = expect(sent).rejects.toMatchObject(cancelled)
    await taking()
    gone.abort()
    take()
    await refused
    expect(runtime.waiting.size).toBe(0)
  })

  it("is uncertain once the deadline passes, never refused", async () => {
    const clock = useFakeClock()
    const runtime = fakeRuntime()
    const sessions = coordinator(runtime.engine)
    await sessions.start(scope, prompt("first"), access)
    slowQueue(runtime)
    const refused = expect(
      sessions.start(scope, prompt("second"), access)
    ).rejects.toBeInstanceOf(ServerTurnUncertainError)
    await clock.advance(ADMISSION_DEADLINE_MS)
    await refused
  })
})

it("hands a prompt over only after the send being started before it", async () => {
  const runtime = fakeRuntime({ busy: true })
  const sessions = coordinator(runtime.engine)
  const started = Promise.withResolvers<void>()
  runtime.engine.start.mockImplementationOnce(async () => {
    await started.promise
    throw new ServerTurnConflictError()
  })
  const sent = ["first", "second"].map((id) =>
    sessions.start(scope, prompt(id), access)
  )
  await vi.waitFor(() => expect(runtime.engine.start).toHaveBeenCalled())
  // Long enough for the second to overtake the first, if it could.
  await new Promise((resolve) => setImmediate(resolve))
  started.resolve()
  await vi.waitFor(() => expect(runtime.waiting.size).toBe(2))
  expect([...runtime.waiting.keys()]).toEqual(["first", "second"])
  for (const id of ["first", "second"]) runtime.insert(id)
  await Promise.all(sent)
})

it("shows prompts the runtime joined as one message, with the files of each", async () => {
  const runtime = fakeRuntime()
  const events: TurnEvent[] = ["second", "third"].map((promptId, at) => ({
    kind: TurnEventKind.PromptInserted,
    promptId,
    messageId: "joined",
    text: at === 0 ? "second" : "second\n\nthird",
  }))
  const inserted = Promise.withResolvers<void>()
  runtime.engine.start.mockImplementationOnce(async () => ({
    ...(await runtime.engine.recover()),
    events: (async function* () {
      await inserted.promise
      yield* events
      await new Promise(() => undefined)
    })(),
  }))
  const sessions = coordinator(runtime.engine)
  const first = await sessions.start(scope, prompt("first"), access)
  const file = (name: string) =>
    ({ kind: "attachment", uri: `file:///${name}`, name }) as const
  const sent = ["second", "third"].map((id) =>
    sessions.start(scope, prompt(id), access, {
      echo: () => [{ kind: "text", text: id }, file(id)],
    })
  )
  await vi.waitFor(() => expect(runtime.waiting.size).toBe(2))
  inserted.resolve()
  const shown = []
  for await (const { event } of first.events)
    if (event.kind === TurnEventKind.PromptInserted)
      if (shown.push(event.content) === 2) break
  expect(shown).toEqual([
    [{ kind: "text", text: "second" }, file("second")],
    [{ kind: "text", text: "second\n\nthird" }, file("second"), file("third")],
  ])
  for (const id of ["second", "third"]) runtime.insert(id)
  await Promise.all(sent)
})
