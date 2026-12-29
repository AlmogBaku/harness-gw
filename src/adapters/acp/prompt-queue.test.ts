import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { TurnEventKind, type TurnEvent } from "../../core/events"
import {
  ServerTurnConflictError,
  ServerTurnUncertainError,
  type ServerTurnHandle,
  type SessionScope,
} from "../../core/runtime"
import { AcpAttachmentStage } from "./attachments"
import {
  fakeAgent,
  runtimeOn,
  scopeOf,
  type FakeAgent,
} from "./test-utils/fake-agent"

const STOPPED = { ending: "stopped", unstored: true }

const input = (prompt: string) => ({
  turnId: `turn-${prompt}`,
  messageId: `sent-${prompt}`,
  prompt,
})

async function all(events: AsyncIterable<TurnEvent>) {
  const read: TurnEvent[] = []
  for await (const event of events) read.push(event)
  return read
}

/** What a turn's stream says and takes in, in order. */
const told = (events: readonly TurnEvent[]) =>
  events.flatMap((event) =>
    event.kind === TurnEventKind.MessageChunk ||
    event.kind === TurnEventKind.PromptInserted
      ? [event.text]
      : []
  )

describe("ACP prompt queue", () => {
  let agent: FakeAgent
  let runtime: ReturnType<typeof runtimeOn>
  let scope: SessionScope
  let turn: ServerTurnHandle
  /** Each report of the waiting list, as its texts. */
  let reports: string[][]

  const send = (text: string) => runtime.turns.queue.send(scope, input(text))
  const held = (...texts: string[]) =>
    expect.poll(() => agent.held()).toEqual(texts)

  // A turn runs, in a tool call that holds up every prompt sent into it.
  beforeEach(async () => {
    agent = fakeAgent()
    runtime = runtimeOn(agent)
    scope = scopeOf(agent.session())
    turn = await runtime.turns.start(scope, input("Go."))
    agent.busy()
    reports = []
    runtime.turns.queue.watch(scope, (waiting) =>
      reports.push(waiting.map(({ text }) => text))
    )
  })
  afterEach(() => runtime.close())

  it("shows each prompt once where the running turn takes it in, whatever the order, live and stored alike", async () => {
    // The turn may go on before the agent's answer to a prompt it took in.
    const answer = agent.delayAnswers()
    const first = await send("first")
    const second = await send("second")
    await held("first", "second")
    await agent.progress("Before.")
    agent.take("second")
    const secondId = await second.inserted
    await agent.progress("Between.")
    agent.take("first")
    const firstId = await first.inserted
    answer()
    await agent.finish()

    const events = await all(turn.events)
    expect(told(events)).toEqual(["Before.", "second", "Between.", "first"])
    expect(
      events.filter(({ kind }) => kind === TurnEventKind.PromptInserted)
    ).toEqual([
      {
        kind: TurnEventKind.PromptInserted,
        promptId: second.id,
        messageId: secondId,
        text: "second",
      },
      {
        kind: TurnEventKind.PromptInserted,
        promptId: first.id,
        messageId: firstId,
        text: "first",
      },
    ])
    expect(reports).toEqual([[], ["first"], ["first", "second"], ["first"], []])

    const said = async (from: typeof runtime) =>
      (await from.history(scope.agentId, scope.sessionId, 50, 0)).messages
        .filter(({ role }) => role === "user")
        .slice(-2)
        .map((message) => [message.id, "correction" in message])
    const stored = [
      [secondId, false],
      [firstId, false],
    ]
    expect(await said(runtime)).toEqual(stored)
    await runtime.close()
    runtime = runtimeOn(agent)
    expect(await said(runtime)).toEqual(stored)
  })

  it("opens a turn of the agent's own with a prompt taken in after the turn, and starts none before it", async () => {
    const waiting = await send("next")
    await held("next")
    await agent.finish()
    await turn.settled
    await expect(
      runtime.turns.start(scope, input("later"))
    ).rejects.toBeInstanceOf(ServerTurnConflictError)

    agent.take()
    const messageId = await waiting.inserted
    await expect.poll(() => agent.running()).toBe(scope.sessionId)
    const found = await runtime.turns.discover(scope, "adopted")
    await agent.progress("Answer.")
    await agent.finish()
    const events = await all(found!.handle.events)
    expect(events.slice(0, 2)).toEqual([
      { kind: TurnEventKind.TurnStarted },
      {
        kind: TurnEventKind.PromptInserted,
        promptId: waiting.id,
        messageId,
        text: "next",
      },
    ])
    expect(told(events)).toEqual(["next", "Answer."])
  })

  it("takes back one waiting prompt, or all of them, and leaves the turn running", async () => {
    const { queue } = runtime.turns
    const taken = await send("taken")
    const one = await send("one")
    const others = [await send("two"), await send("three")]
    await held("taken", "one", "two", "three")
    agent.take("taken")
    await taken.inserted
    expect(await queue.withdraw(scope, taken.id)).toBe("inserted")

    const gone = expect(one.inserted).rejects.toMatchObject(STOPPED)
    expect(await queue.withdraw(scope, one.id)).toBe("withdrawn")
    await gone
    expect(agent.held()).toEqual(["two", "three"])

    const rest = others.map(({ inserted }) =>
      expect(inserted).rejects.toMatchObject(STOPPED)
    )
    await queue.withdrawAll(scope)
    await Promise.all(rest)
    expect(agent.held()).toEqual([])
    expect(reports.at(-1)).toEqual([])
    expect(agent.running()).toBe(scope.sessionId)
  })

  it.each([
    ["a Stop", () => turn.stop(), STOPPED],
    [
      "the Session's deletion",
      () => runtime.deleteSession(scope.agentId, scope.sessionId),
      STOPPED,
    ],
    [
      "a lost connection, which leaves its fate unknown",
      async () => agent.dropLink(),
      { name: new ServerTurnUncertainError().name },
    ],
  ])("settles a waiting prompt at %s", async (_, end, outcome) => {
    const waiting = await send("waiting")
    await held("waiting")
    const settled = expect(waiting.inserted).rejects.toMatchObject(outcome)
    await end()
    await settled
    expect(reports.at(-1)).toEqual([])
  })

  it("sends a prompt after the one before it, whose files are still written", async () => {
    const files = Promise.withResolvers<[]>()
    const { queue } = runtime.turns
    const first = queue.send(
      scope,
      input("with files"),
      new AcpAttachmentStage([], [], () => files.promise)
    )
    const second = send("without")
    files.resolve([])
    for (const { inserted } of await Promise.all([first, second]))
      inserted.catch(() => {})
    await held("with files", "without")
  })
})
