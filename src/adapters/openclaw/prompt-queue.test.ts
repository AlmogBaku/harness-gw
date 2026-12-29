import { describe, expect, it, vi } from "vitest"

import { captureLogs } from "../../../test/support/log-capture"
import { TurnEventKind, type TurnEvent } from "../../core/events"
import {
  ServerTurnConflictError,
  ServerTurnSteerUnavailableError,
  type WaitingPrompt,
} from "../../core/runtime"
import { composeOpenClawRuntime } from "./factory"
import { fakeOpenClaw, fakeOpenClawClient } from "./test-utils/fake-openclaw"

vi.mock("@openclaw/gateway-client", async (importOriginal) =>
  (await import("./test-utils/gateway-client-mock")).gatewayClientMock(
    await importOriginal()
  )
)

const prompt = (turnId: string) => ({
  turnId,
  messageId: `minted-${turnId}`,
  prompt: `text ${turnId}`,
})
const stopped = {
  name: "ServerTurnEndedError",
  ending: "stopped",
  unstored: true,
}

/**
 * The runtime over a Gateway whose Session runs a turn with `ahead` waiting
 * behind it, and its queue, watched.
 */
async function working(ahead: readonly string[] = []) {
  const openclaw = fakeOpenClaw()
  const client = fakeOpenClawClient(openclaw)
  const { runtime, close } = composeOpenClawRuntime({
    ...client,
    baseUrl: "ws://127.0.0.1:18789",
    logger: captureLogs().logger,
  })
  await client.start()
  const { scope } = openclaw
  const { turns } = runtime
  const queue = turns.queue!
  const turn = await turns.start(scope, prompt("opener"))
  for (const id of ahead) openclaw.queue.add(id, id)
  const seen: (readonly WaitingPrompt[])[] = []
  queue.watch(scope, (waiting) => seen.push(waiting))
  await vi.waitFor(() => expect(seen).toHaveLength(1))
  return {
    openclaw,
    scope,
    turns,
    queue,
    turn,
    seen,
    close,
    send: (turnId: string) => queue.send(scope, prompt(turnId)),
    waits: (...ids: string[]) =>
      vi.waitFor(() => expect(seen.at(-1)!.map(({ id }) => id)).toEqual(ids)),
    rows: () => openclaw.stored(scope.providerSessionId).rows,
  }
}

async function drain(events: AsyncIterable<TurnEvent>) {
  const drained: TurnEvent[] = []
  for await (const event of events) drained.push(event)
  return drained
}

const inserted = (promptId: string, messageId: string) => ({
  kind: TurnEventKind.PromptInserted,
  promptId,
  messageId,
  text: `text ${promptId}`,
})

const rowId = (row: Record<string, unknown> | undefined) =>
  (row!.__openclaw as { id: string }).id

describe("OpenClaw's queue of a Session", () => {
  it("lists what a conversation has waiting, oldest first, each change once", async () => {
    const { openclaw, seen, send, waits } = await working()

    await send("a")
    await waits("a")
    openclaw.queue.add("job", "Nightly report", {
      provenance: { kind: "internal_system" },
    })
    openclaw.queue.add("setup", '{"type":"aos.guest.first-turn"}')
    openclaw.queue.add("b", "From another client")
    await waits("a", "b")

    expect(seen).toEqual([
      [],
      [{ id: "a", text: "text a", withdrawable: true, steerable: true }],
      [
        { id: "a", text: "text a", withdrawable: true, steerable: true },
        {
          id: "b",
          text: "From another client",
          withdrawable: true,
          steerable: true,
        },
      ],
    ])
  })

  it("reports first the whole list, however many pages hold it", async () => {
    const ids = Array.from({ length: 25 }, (_, index) => `p${index}`)

    const { seen } = await working(ids)

    expect(seen.map((waiting) => waiting.map(({ id }) => id))).toEqual([ids])
  })

  it("shows a prompt the running turn took in once, under its stored id", async () => {
    const { openclaw, scope, turns, send, turn, rows } = await working()
    const handed = await send("a")

    openclaw.queue.steer("a")
    const recovered = await turns.recover(scope, {
      sessionId: scope.sessionId,
      turnId: "opener",
    })
    await openclaw.turn.secondResponse()

    const id = rowId(rows()[1])
    await expect(handed.inserted).resolves.toBe(id)
    const events = await drain(turn.events)
    expect(
      events.filter(({ kind }) => kind === TurnEventKind.PromptInserted)
    ).toEqual([inserted("a", id)])
    expect(await drain(recovered.events)).not.toContainEqual(inserted("a", id))
  })

  it("opens an adopted turn with the prompt that waited for it", async () => {
    const { openclaw, scope, turns, send, turn, rows } = await working()
    const onTurn = vi.fn()
    turns.subscribeTurns!(scope, { onTurn, onError: vi.fn() })
    const handed = await send("a")
    await send("b")
    await openclaw.turn.secondResponse()
    await drain(turn.events)
    expect(onTurn).not.toHaveBeenCalled()

    openclaw.queue.begin("a").store()

    await vi.waitFor(() => expect(onTurn).toHaveBeenCalledOnce())
    const adopted = await turns.discover!(scope, "adopted-a")
    await openclaw.turn.secondResponse()
    const id = rowId(rows()[2])
    expect((await drain(adopted!.handle.events)).slice(0, 2)).toEqual([
      { kind: TurnEventKind.TurnStarted },
      inserted("a", id),
    ])
    await expect(handed.inserted).resolves.toBe(id)
  })

  it.each(["before", "after"])(
    "shows each prompt OpenClaw joined into one message, stored %s the turn is adopted, under an id of its own",
    async (stored) => {
      const { openclaw, scope, turns, send, turn, rows } = await working()
      const [a, b] = [await send("a"), await send("b")]
      await openclaw.turn.secondResponse()
      await drain(turn.events)

      const joined = openclaw.queue.begin("a", "b")
      if (stored === "before") joined.store()
      const adopted = await turns.discover!(scope, "adopted-b")
      if (stored === "after") joined.store()

      const id = rowId(rows()[2])
      await expect(a.inserted).resolves.toBe(`${id}:a`)
      await expect(b.inserted).resolves.toBe(`${id}:b`)
      await openclaw.turn.secondResponse()
      expect((await drain(adopted!.handle.events)).slice(1, 3)).toEqual([
        inserted("a", `${id}:a`),
        inserted("b", `${id}:b`),
      ])
    }
  )

  it("answers a prompt taken in while the link was down from its receipt", async () => {
    const { openclaw, send, rows, waits } = await working()
    const handed = await send("a")
    await waits("a")

    await openclaw.dropLink()
    openclaw.queue.steer("a")
    await openclaw.restoreLink()

    await expect(handed.inserted).resolves.toBe(rowId(rows()[1]))
  })

  it("refuses a start while prompts wait between two runs", async () => {
    const { openclaw, scope, turns, send, turn } = await working()
    await send("a")
    await openclaw.turn.secondResponse()
    await drain(turn.events)

    await expect(turns.start(scope, prompt("b"))).rejects.toBeInstanceOf(
      ServerTurnConflictError
    )
  })

  it("takes one prompt back, and says so of one already taken in", async () => {
    const { openclaw, scope, queue, send, waits } = await working()
    const [a, b] = [await send("a"), await send("b")]

    await expect(queue.withdraw!(scope, "a")).resolves.toBe("withdrawn")
    await expect(a.inserted).rejects.toMatchObject(stopped)
    await expect(queue.withdraw!(scope, "a")).resolves.toBe("withdrawn")
    await waits("b")

    openclaw.queue.steer("b")
    await expect(queue.withdraw!(scope, "b")).resolves.toBe("inserted")
    await expect(b.inserted).resolves.toEqual(expect.any(String))
  })

  it("takes back everything waiting, whoever sent it, and leaves the run at work", async () => {
    const { openclaw, scope, queue, send, turn, waits } = await working()
    const handed = await send("a")
    openclaw.queue.add("b", "From another client")
    await waits("a", "b")

    await queue.withdrawAll!(scope)

    await expect(handed.inserted).rejects.toMatchObject(stopped)
    await waits()
    await openclaw.turn.secondResponse()
    expect((await drain(turn.events)).at(-1)).toMatchObject({
      kind: TurnEventKind.TurnEnded,
    })
  })

  it("steers with a waiting prompt, and leaves one OpenClaw cannot steer with", async () => {
    const { openclaw, scope, queue, send, turn } = await working()
    const handed = await send("a")
    await queue.steer!(scope, "a")
    await expect(handed.inserted).resolves.toEqual(expect.any(String))

    await send("b")
    await openclaw.turn.secondResponse()
    await drain(turn.events)
    await expect(queue.steer!(scope, "b")).rejects.toBeInstanceOf(
      ServerTurnSteerUnavailableError
    )
  })

  it.each([
    [
      "its Session is deleted",
      (openclaw: ReturnType<typeof fakeOpenClaw>) => openclaw.deleteSession(),
      stopped,
    ],
    [
      "OpenClaw gives it up",
      (openclaw: ReturnType<typeof fakeOpenClaw>) =>
        openclaw.queue.interrupt("a"),
      { ...stopped, ending: "failed" },
    ],
    [
      "OpenClaw refuses the gateway's device for good",
      (openclaw: ReturnType<typeof fakeOpenClaw>) =>
        openclaw.refuseAsCaller("runtime_authentication_required"),
      { code: "HGW_SEND_UNCERTAIN" },
    ],
  ])("ends the wait for a prompt once %s", async (_, end, ending) => {
    const { openclaw, send, waits } = await working()
    const handed = await send("a")
    await waits("a")

    end(openclaw)

    await expect(handed.inserted).rejects.toMatchObject(ending)
  })
})
