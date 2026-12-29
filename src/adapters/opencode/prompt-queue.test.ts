import { describe, expect, it, onTestFinished, vi } from "vitest"

import { captureLogs } from "../../../test/support/log-capture"
import {
  TurnEventKind,
  type PromptTurnInput,
  type TurnEvent,
} from "../../core/events"
import {
  ServerTurnUncertainError,
  type ServerTurnHandle,
  type WaitingPrompt,
} from "../../core/runtime"
import { OpenCodeMutationUncertainError } from "./client"
import { OpenCodeTurnEngine } from "./run"
import { fakeOpenCode, fakeOpenCodeClient } from "./test-utils/fake-opencode"

const UNSTORED = { name: "ServerTurnEndedError", unstored: true }

const input = (prompt: string): PromptTurnInput => ({
  turnId: `turn-${prompt}`,
  messageId: `minted-${prompt}`,
  prompt,
})

/** One fake OpenCode, and engines over it as gateway processes attach. */
function setup() {
  const opencode = fakeOpenCode()
  const client = fakeOpenCodeClient(opencode)
  const attach = () => {
    const engine = new OpenCodeTurnEngine(client, {
      logger: captureLogs().logger,
      waitRetryMs: 1,
    })
    onTestFinished(() => engine.close())
    return engine
  }
  const { scope } = opencode
  /** Another client's prompt, which no engine sent. */
  const foreign = (text: string) =>
    client.sessions.prompt(scope.providerSessionId, {
      id: `msg_${text}`,
      prompt: { text },
    })
  /** The provider fails the running response, which ends the turn. */
  const fail = () =>
    opencode.append("session.next.step.failed", {
      assistantMessageID: "assistant-failed",
      error: { type: "unknown", message: "overloaded" },
    })
  return { opencode, client, scope, engine: attach(), attach, foreign, fail }
}

/** Every list `engine` reports, as texts. */
function lists({
  engine,
  scope,
}: Pick<ReturnType<typeof setup>, "engine" | "scope">) {
  const seen: string[][] = []
  const rows: (readonly WaitingPrompt[])[] = []
  const stop = engine.queue.watch(scope, (waiting) => {
    rows.push(waiting)
    seen.push(waiting.map(({ text }) => text))
  })
  return { seen, rows, stop }
}

async function collect(handle: ServerTurnHandle) {
  const events: TurnEvent[] = []
  for await (const event of handle.events) events.push(event)
  return events
}

/** What a turn said and took in, in order. */
const story = (events: readonly TurnEvent[]) =>
  events.flatMap((event) =>
    event.kind === TurnEventKind.MessageChunk
      ? [event.text]
      : event.kind === TurnEventKind.PromptInserted
        ? [`+${event.text}`]
        : event.kind === TurnEventKind.TurnFailed
          ? ["failed"]
          : event.kind === TurnEventKind.TurnEnded
            ? ["ended"]
            : []
  )

describe("OpenCode prompt queue", () => {
  it("hands over a prompt sent during a turn, which that turn takes in where OpenCode inserts it", async () => {
    const native = setup()
    const { opencode, scope, engine, client, foreign } = native
    const { seen, rows } = lists(native)
    const onTurn = vi.fn()
    onTestFinished(engine.subscribeTurns(scope, { onTurn, onError: vi.fn() }))
    const events = collect(await engine.start(scope, input("first")))
    opencode.step({ text: "One", read: "/tmp/a" })

    const handed = await engine.queue.send(scope, input("second"))
    await foreign("third")
    await vi.waitFor(() => expect(seen.at(-1)).toEqual(["second", "third"]))
    opencode.step({ text: "Two" })
    const messageId = await handed.inserted
    await opencode.finish()

    expect(story(await events)).toEqual([
      "One",
      "+second",
      "+third",
      "Two",
      "ended",
    ])
    expect(await events).toContainEqual({
      kind: TurnEventKind.PromptInserted,
      promptId: handed.id,
      messageId,
      text: "second",
    })
    const { data } = (await client.sessions.messages(scope.providerSessionId, {
      order: "asc",
    })) as { data: { id: string; text?: string }[] }
    expect(data.find(({ text }) => text === "second")?.id).toBe(messageId)
    // The turn's own prompt waits behind nothing, and takes no row.
    expect(seen).toEqual([[], ["second"], ["second", "third"], ["third"], []])
    expect(Object.keys(rows[1]![0]!)).toEqual(["id", "text"])
    expect(onTurn).not.toHaveBeenCalled()
  })

  it("lists what waits from the log after a gateway restart", async () => {
    const native = setup()
    const { opencode, scope, engine, attach } = native
    await engine.start(scope, input("first"))
    await engine.queue.send(scope, input("second"))
    engine.close()

    const { seen } = lists({ scope, engine: attach() })

    await vi.waitFor(() => expect(seen).toEqual([["second"]]))
    opencode.step({ text: "One" })
    await vi.waitFor(() => expect(seen).toEqual([["second"], []]))
  })

  it("adopts the turn a waiting prompt opens after a failed one, told first and without the failed turn", async () => {
    const { opencode, scope, engine, fail } = setup()
    const onTurn = vi.fn()
    onTestFinished(engine.subscribeTurns(scope, { onTurn, onError: vi.fn() }))
    const failed = collect(await engine.start(scope, input("first")))
    await engine.queue.send(scope, input("second"))
    opencode.insertWaiting()
    await engine.queue.send(scope, input("third"))
    fail()
    expect(story(await failed)).toEqual(["+second", "failed"])
    // The Session still runs, and nothing new has begun.
    await expect(engine.discover(scope, "adopted")).resolves.toBeUndefined()
    expect(onTurn).not.toHaveBeenCalled()

    opencode.insertWaiting()
    await vi.waitFor(() => expect(onTurn).toHaveBeenCalledOnce())
    const adopted = await engine.discover(scope, "adopted")
    const events = collect(adopted!.handle)
    opencode.step({ text: "Three" })
    await opencode.finish()

    expect((await events)[0]?.kind).toBe(TurnEventKind.TurnStarted)
    expect(story(await events)).toEqual(["+third", "Three", "ended"])
  })

  it("keeps a prompt waiting past a Stop, and the next turn takes it in before its own", async () => {
    const native = setup()
    const { opencode, scope, engine } = native
    const { seen } = lists(native)
    const stopped = await engine.start(scope, input("first"))
    const handed = await engine.queue.send(scope, input("second"))
    await vi.waitFor(() => expect(seen.at(-1)).toEqual(["second"]))
    await opencode.finish()
    await stopped.stop()
    await stopped.settled
    expect(seen.at(-1)).toEqual(["second"])

    const next = await engine.start(scope, input("third"))
    const events = collect(next)
    await expect(handed.inserted).resolves.toBe(handed.id)
    await expect(next.stored).resolves.toMatch(/^msg_/u)
    opencode.step({ text: "Both" })
    await opencode.finish()

    expect(story(await events)).toEqual(["+second", "Both", "ended"])
  })

  it("ends a stopped turn at the prompt OpenCode runs next, which a Stop of its own interrupts", async () => {
    const { opencode, scope, engine } = setup()
    const interrupted = vi.fn()
    const handle = await engine.start(scope, input("first"))
    const events = collect(handle)
    await engine.queue.send(scope, input("second"))
    await expect(handle.stop()).resolves.toBe("stopping")

    opencode.insertWaiting()

    expect(story(await events)).toEqual(["ended"])
    const adopted = await engine.discover(scope, "adopted")
    void opencode.turn.questions.interrupted().then(interrupted)
    await adopted!.handle.stop()
    await vi.waitFor(() => expect(interrupted).toHaveBeenCalledOnce())
  })

  it("lists a turn's own prompt once a Stop ends the turn before OpenCode inserted it", async () => {
    const native = setup()
    const { opencode, scope, engine } = native
    const { seen } = lists(native)
    await vi.waitFor(() => expect(seen).toEqual([[]]))
    opencode.holdInsertions()
    const handle = await engine.start(scope, input("first"))
    await opencode.finish()
    await handle.stop()

    await vi.waitFor(() => expect(seen).toEqual([[], ["first"]]))
    // OpenCode keeps it under this id, which its later insertion names again.
    await expect(handle.stored).resolves.toMatch(/^msg_/u)
  })

  it.each([
    {
      ending: "a revert to an earlier message drops it",
      end: ({ opencode }: ReturnType<typeof setup>) => {
        opencode.append("session.next.revert.committed", {
          messageID: "assistant-step-1",
        })
      },
      failure: UNSTORED,
    },
    {
      ending: "another client deletes the Session",
      end: ({ opencode }: ReturnType<typeof setup>) => opencode.deleteSession(),
      failure: UNSTORED,
    },
    {
      ending: "the gateway closes first",
      end: ({ engine }: ReturnType<typeof setup>) => engine.close(),
      failure: { name: "ServerTurnUncertainError" },
    },
  ])("settles a waiting prompt when $ending", async ({ end, failure }) => {
    const native = setup()
    const { opencode, scope, engine } = native
    await engine.start(scope, input("first"))
    opencode.step({ text: "One", read: "/tmp/a" })
    const { inserted } = await engine.queue.send(scope, input("second"))
    const settled = expect(inserted).rejects.toMatchObject(failure)

    end(native)

    await settled
  })

  it("tells a send whose answer was lost as uncertain, and holds nothing for it", async () => {
    const { client, scope } = setup()
    const engine = new OpenCodeTurnEngine(
      {
        ...client,
        sessions: {
          ...client.sessions,
          prompt: async () => {
            throw new OpenCodeMutationUncertainError()
          },
        },
      },
      { logger: captureLogs().logger }
    )
    onTestFinished(() => engine.close())

    await expect(
      engine.queue.send(scope, input("second"))
    ).rejects.toBeInstanceOf(ServerTurnUncertainError)
    expect(engine.retainedRecords).toBe(0)
  })
})
