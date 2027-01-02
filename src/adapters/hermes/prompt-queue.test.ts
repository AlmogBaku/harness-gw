import { describe, expect, it, vi } from "vitest"

import { TurnEventKind, type TurnEvent } from "../../core/events"
import { providerSessionId, sessionId } from "../../core/ids"
import { ServerTurnConflictError, type WaitingPrompt } from "../../core/runtime"
import type { AttachmentObserver } from "./attachment-registry"
import { HermesPromptQueue, type HermesReceipt } from "./prompt-queue"
import { HermesTurnEngine, type HermesTurnScope } from "./run"
import { nativeEvent } from "./run-frames"
import type { HermesSubmitOutcome, HermesTurnNative } from "./run-native"

const scope: HermesTurnScope = {
  agentId: "research",
  providerSessionId: providerSessionId("stored-session"),
  sessionId: sessionId("stored-session"),
}
const prompt = (text: string) => ({
  turnId: `turn-${text}`,
  messageId: `minted-${text}`,
  prompt: text,
})
const cancelled = { name: "ServerTurnEndedError", ending: "stopped" }

type Row = Record<string, unknown> & { admission_id: string }

/** A `pending[]` row as Hermes lists it (`PendingAdmission`). */
function row(id: string, fields: Record<string, unknown> = {}): Row {
  return {
    admission_id: id,
    input_id: `submission-${id}`,
    text: `text ${id}`,
    status: "queued",
    outcome: null,
    execution_generation: null,
    controls: ["steer", "replace"],
    steering: false,
    automation: false,
    display_kind: null,
    ...fields,
  }
}

/** Hermes' side of the queue: its rows, its receipts, and its frames. */
function hermes() {
  const receipts = new Map<string, HermesReceipt>()
  const withdrawn: string[][] = []
  const observers = new Set<AttachmentObserver>()
  let rows: Row[] = []
  let seq = 0
  let admissions = 0
  const submit = vi.fn(async (): Promise<HermesSubmitOutcome> => ({
    acknowledgement: "accepted",
    admissionId: `a${++admissions}`,
  }))
  const native = {
    resume: async () => ({ running: true }),
    submit,
    withdraw: async (_scope: HermesTurnScope, ids: readonly string[]) => {
      withdrawn.push([...ids])
      for (const id of ids)
        receipts.set(id, { status: "terminal", outcome: "cancelled" })
      list(rows.filter(({ admission_id }) => !ids.includes(admission_id)))
    },
    steerQueued: async () => undefined,
    receipt: async (_scope: HermesTurnScope, id: string) =>
      receipts.get(id) ?? { status: "queued" },
    cursor: async () => ({ epoch: "epoch-1", latestSeq: seq }),
  }
  const queue = new HermesPromptQueue(native)
  const publish = (type: string, fields: Record<string, unknown>) => {
    const frame = { type, session_id: "stored-session", seq: ++seq, ...fields }
    queue.observe(scope, nativeEvent(frame)!)
    for (const observer of observers) observer({ kind: "event", event: frame })
  }
  function list(next: Row[]) {
    rows = next
    publish("session.info", { payload: { running: true, pending: next } })
  }
  const start = (id: string, generation: number) =>
    publish("message.start", {
      admission_id: id,
      execution_generation: generation,
      payload: {},
    })
  const seen: (readonly WaitingPrompt[])[] = []
  queue.watch(scope, (waiting) => seen.push(waiting))
  const waiting = () => seen.at(-1)!.map(({ id }) => id)
  return {
    native,
    queue,
    submit,
    receipts,
    withdrawn,
    observers,
    list,
    start,
    publish,
    seen,
    waiting,
  }
}

describe("Hermes' queue of a Session", () => {
  it("lists what a conversation has waiting, each change once", () => {
    const { queue, list, seen } = hermes()
    queue.opens("turn-opening")
    const rows = [
      row("a1"),
      row("a2", { controls: ["replace"] }),
      row("hidden", { display_kind: "hidden" }),
      row("result", { automation: true }),
      row("opening", { input_id: "turn-opening" }),
      row("running", { status: "started", execution_generation: 1 }),
    ]
    list(rows)
    list(rows)
    expect(seen).toEqual([
      [],
      [
        { id: "a1", text: "text a1", withdrawable: true, steerable: true },
        { id: "a2", text: "text a2", withdrawable: true },
      ],
    ])
  })

  it("answers every prompt of a joined turn under its own id, once its turn starts", async () => {
    const { queue, list, start, waiting } = hermes()
    const [first, second] = await Promise.all([
      queue.send(scope, prompt("one")),
      queue.send(scope, prompt("two")),
    ])
    const answered = vi.fn()
    void first.inserted.then(answered)
    list([row("a1"), row("a2")])
    // A claim Hermes may still take back starts nothing.
    list([row("a1", { status: "started", execution_generation: 4 }), row("a2")])
    await new Promise((resolve) => setImmediate(resolve))
    expect(answered).not.toHaveBeenCalled()

    start("a1", 4)
    list([
      row("a1", { status: "started", execution_generation: 4 }),
      row("a2", { status: "started", execution_generation: 4 }),
    ])
    await expect(first.inserted).resolves.toBe("hermes-admission-a1")
    await expect(second.inserted).resolves.toBe("hermes-admission-a1")
    expect(waiting()).toEqual([])
  })

  it("lists a steered prompt again once its turn ended without reading it", () => {
    const { list, start, waiting } = hermes()
    list([row("a1"), row("a2")])
    start("a1", 4)
    list([
      row("a2", {
        status: "started",
        execution_generation: 4,
        steering: true,
      }),
    ])
    expect(waiting()).toEqual([])
    list([row("a2")])
    expect(waiting()).toEqual(["a2"])
  })

  it("asks what became of a prompt it was sent once Hermes lists it no more", async () => {
    const { queue, list, receipts } = hermes()
    const ran = await queue.send(scope, prompt("one"))
    const dropped = await queue.send(scope, prompt("two"))
    list([row("a1"), row("a2")])
    receipts.set("a1", { status: "terminal", outcome: "completed" })
    receipts.set("a2", { status: "terminal", outcome: "cancelled" })
    list([])
    await expect(ran.inserted).resolves.toBe("hermes-admission-a1")
    await expect(dropped.inserted).rejects.toMatchObject(cancelled)
  })

  it("withdraws a waiting prompt, and never one the running turn took in", async () => {
    const { queue, list, start, withdrawn } = hermes()
    list([row("a1"), row("a2")])
    start("a1", 4)
    await expect(queue.withdraw(scope, "a1")).resolves.toBe("inserted")
    await expect(queue.withdraw(scope, "a2")).resolves.toBe("withdrawn")
    expect(withdrawn).toEqual([["a2"]])
  })

  it("withdraws all at once what waits, a prompt not listed yet included", async () => {
    const { queue, list, start, withdrawn } = hermes()
    list([row("a0"), row("other")])
    start("a0", 4)
    const sent = await queue.send(scope, prompt("one"))
    await queue.withdrawAll(scope)
    expect(withdrawn).toEqual([["other", "a1"]])
    await expect(sent.inserted).rejects.toMatchObject(cancelled)
  })

  it("answers a deleted Session's prompts as dropped", async () => {
    const { queue, list } = hermes()
    const sent = await queue.send(scope, prompt("one"))
    list([row("a1")])
    queue.gone(scope)
    await expect(sent.inserted).rejects.toMatchObject(cancelled)
  })

  it("refuses a built-in command as busy, which Hermes runs without a turn", async () => {
    const { queue, submit } = hermes()
    submit.mockResolvedValueOnce({
      acknowledgement: "rejected",
      reason: "busy",
    })
    await expect(queue.send(scope, prompt("/status"))).rejects.toBeInstanceOf(
      ServerTurnConflictError
    )
  })
})

describe("the turn that takes a waiting prompt in", () => {
  function live(running = true) {
    const side = hermes()
    const { queue, observers, native } = side
    const engine = new HermesTurnEngine(
      {
        ...native,
        resume: async () => ({
          running,
          ...(running ? { admission: "a1" } : {}),
        }),
        subscribe: async (_scope, observer) => {
          observers.add(observer)
          return () => observers.delete(observer)
        },
        replay: async () => ({
          epoch: "epoch-1",
          lastSeen: 2,
          events: [
            {
              type: "message.start",
              session_id: "stored-session",
              seq: 2,
              admission_id: "a1",
              execution_generation: 4,
              payload: {},
            },
          ],
        }),
        status: async () => (running ? "working" : "idle"),
        storedResponses: async () => 0,
        inspectExecution: async () => ({ running: true, status: "running" }),
        subscribePendingRequests: () => () => undefined,
        retain: async () => () => undefined,
        answering: () => false,
        processes: async () => [],
      } as Partial<HermesTurnNative> as HermesTurnNative,
      { queue }
    )
    const read = (handle: { events: AsyncIterable<TurnEvent> }) => {
      const events: TurnEvent[] = []
      void (async () => {
        for await (const event of handle.events) events.push(event)
      })()
      return events
    }
    return { ...side, engine, read }
  }

  /** The engine adopting the turn Hermes runs for `a1`. */
  async function adopted() {
    const side = live()
    side.list([row("a1")])
    side.start("a1", 4)
    const discovered = await side.engine.discover(scope, "turn-adopted")
    return { ...side, events: side.read(discovered!.handle) }
  }
  const inserted = (id: string) => ({
    kind: TurnEventKind.PromptInserted,
    promptId: id,
    messageId: `hermes-admission-${id}`,
    text: `text ${id}`,
  })

  it("opens with it, and shows each prompt joined to it once", async () => {
    const { events, list } = await adopted()
    const joined = [
      row("a1", { status: "started", execution_generation: 4 }),
      row("a2", { status: "started", execution_generation: 4 }),
      row("a3"),
      // Claimed for the turn after this one.
      row("a4", { status: "started", execution_generation: 5 }),
    ]
    list(joined)
    list(joined)
    await vi.waitFor(() =>
      expect(events).toEqual([
        { kind: TurnEventKind.TurnStarted },
        inserted("a1"),
        // Hermes stores the two as the one message its turn opened with.
        {
          ...inserted("a2"),
          messageId: "hermes-admission-a1",
          text: "text a1\n\ntext a2",
        },
      ])
    )
  })

  it("shows one it was steered with as a correction, as history will", async () => {
    const { events, list } = await adopted()
    list([
      row("a1", { status: "started", execution_generation: 4 }),
      row("a2", {
        status: "started",
        execution_generation: 4,
        steering: true,
      }),
    ])
    await vi.waitFor(() =>
      expect(events.at(-1)).toEqual({
        kind: TurnEventKind.SteerAccepted,
        requestId: "hermes-admission-a2",
        text: "text a2",
        delivery: "steered",
      })
    )
  })

  it("shows the calls made after a steer below it, and those before it above", async () => {
    const { events, list, publish } = await adopted()
    const emit = (type: string, payload: Record<string, unknown>) =>
      publish(type, { payload })
    const call = (tool_id: string) => {
      emit("tool.start", { tool_id, name: "terminal", args: {} })
      emit("tool.complete", { tool_id, name: "terminal", result: {} })
    }
    emit("message.delta", { text: "Checking" })
    // One response makes two calls, and is steered between them.
    emit("tool.generating", { name: "terminal" })
    emit("tool.generating", { name: "terminal" })
    emit("tool.start", { tool_id: "c1", name: "terminal", args: {} })
    list([
      row("a1", { status: "started", execution_generation: 4 }),
      row("a2", {
        status: "started",
        execution_generation: 4,
        steering: true,
      }),
    ])
    emit("tool.complete", { tool_id: "c1", name: "terminal", result: {} })
    call("c2")
    // The next responses are calls alone, as history joins them.
    emit("tool.generating", { name: "terminal" })
    call("c3")
    emit("tool.generating", { name: "terminal" })
    call("c4")

    const parents = () =>
      events.flatMap((event) =>
        event.kind === TurnEventKind.ToolCallStarted
          ? [[event.toolCallId, event.parentMessageId]]
          : []
      )
    await vi.waitFor(() =>
      expect(parents()).toEqual([
        ["c1", "hermes-admission-a1-1"],
        ["c2", "hermes-admission-a1-1"],
        ["c3", "hermes-admission-a1-2"],
        ["c4", "hermes-admission-a1-2"],
      ])
    )
  })

  it("shows nothing of another client's turn that its own prompt waits behind", async () => {
    const { engine, read, submit, start, list } = live(false)
    const others = [
      row("other", { status: "started", execution_generation: 3 }),
    ]
    start("other", 3)
    submit.mockImplementationOnce(async () => {
      list(others)
      start("other", 3)
      return { acknowledgement: "accepted", admissionId: "a1" }
    })
    const events = read(await engine.start(scope, prompt("one")))
    list([...others, row("a1")])
    start("a1", 4)
    await vi.waitFor(() =>
      expect(events.map(({ kind }) => kind)).toContain(
        TurnEventKind.TurnStarted
      )
    )
    await new Promise((resolve) => setImmediate(resolve))
    expect(events).not.toContainEqual(inserted("other"))
  })
})
