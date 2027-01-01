import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { useFakeClock } from "../../../test/support/fake-clock"
import { captureLogs } from "../../../test/support/log-capture"
import {
  ReplyStatus,
  StopReason,
  TurnEventKind,
  type TurnEvent,
} from "../../core/events"
import { stubUnreachableTransports, until } from "../../core/runtime-contract"
import { composeHermesRuntime } from "./factory"
import { fakeHermes, fakeHermesGateway } from "./test-utils/fake-hermes"

/**
 * The Hermes runtime over its fake, as the contracts compose it; its Session
 * belongs to `profile`, the socket's launch profile by default.
 */
function hermesRuntime(profile?: string) {
  const hermes = fakeHermes(profile ? { profile } : {})
  const { logger } = captureLogs()
  const { runtime, close } = composeHermesRuntime({
    transport: fakeHermesGateway(hermes, logger),
    logger,
    sessionIdleMs: 300_000,
  })
  return { hermes, runtime, close }
}

describe("Hermes typed branch over its fake", () => {
  beforeEach(stubUnreachableTransports)
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it.each(["/branch", "/fork"])(
    "forks a typed %s as the fork action does, leaving the original as it was",
    async (text) => {
      const clock = useFakeClock()
      const { hermes, runtime, close } = hermesRuntime()
      const { scope } = hermes
      try {
        // A settled turn, so the Session has something to branch.
        const first = await until(
          clock,
          runtime.turns.start(scope, {
            turnId: "turn-1",
            messageId: "user-1",
            prompt: "List the files",
          })
        )
        const drained = Array.fromAsync(first.events)
        await hermes.progress()
        await hermes.finish()
        await until(clock, drained)
        await until(clock, first.settled)

        const handle = await until(
          clock,
          runtime.turns.start(scope, {
            turnId: "turn-2",
            messageId: "user-2",
            prompt: text,
          })
        )
        const events: TurnEvent[] = []
        await until(
          clock,
          (async () => {
            for await (const event of handle.events) events.push(event)
          })()
        )

        // It answers like any command that completes: an agent message naming
        // the new Session, the turn ended cleanly, and no stored prompt row.
        expect(events).toContainEqual(
          expect.objectContaining({
            kind: TurnEventKind.MessageChunk,
            text: 'Forked this Session into "Contract Session #2" (fork-1).',
          })
        )
        const ended = events.at(-1)
        expect(ended).toMatchObject({ kind: TurnEventKind.TurnEnded })
        expect(
          ended?.kind === TurnEventKind.TurnEnded ? ended.stopReason : "none"
        ).toBeOneOf([undefined, StopReason.EndTurn])
        expect(handle.stored).toBeUndefined()
        // The slash worker, whose `/branch` ends the original, never ran.
        expect(hermes.branches()).toHaveLength(1)
        expect(hermes.received()).not.toContain("slash.exec")
        expect(hermes.received()).not.toContain("command.dispatch")
        await expect(
          until(
            clock,
            runtime.getSession(scope.agentId, scope.providerSessionId)
          )
        ).resolves.toMatchObject({ id: scope.sessionId })
        const listed = await until(
          clock,
          runtime.listSessions(scope.agentId, 100, 0)
        )
        expect(listed.sessions.map(({ id }) => id)).toEqual(
          expect.arrayContaining([scope.sessionId, "fork-1"])
        )
      } finally {
        await close()
      }
    }
  )
})

describe("Hermes context usage over its fake", () => {
  beforeEach(stubUnreachableTransports)
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("reads a Session's context in each state Hermes reports it in", async () => {
    const clock = useFakeClock()
    const { hermes, runtime, close } = hermesRuntime()
    const { scope } = hermes
    const read = () =>
      until(
        clock,
        runtime.context(scope.agentId, scope.providerSessionId).then(
          // The stored row's cost rides along; the window is what is read.
          (context: Record<string, unknown>) =>
            Object.fromEntries(
              Object.entries(context).filter(([key]) => key !== "cost")
            ),
          (error: unknown) => runtime.publicError(error)?.kind
        )
      )
    const categories = {
      systemTokens: 1_682,
      toolTokens: 6_131,
      messageTokens: 9_453,
    }
    try {
      // No prompt built yet: nothing to show.
      expect(await read()).toBe("unavailable")

      const turn = await until(
        clock,
        runtime.turns.start(scope, {
          turnId: "turn-1",
          messageId: "user-1",
          prompt: "List the files",
        })
      )
      const drained = Array.fromAsync(turn.events)
      await hermes.progress()
      await hermes.finish()
      await until(clock, drained)
      // An agent resident: Hermes' own window and occupancy.
      expect(await read()).toEqual({
        usedTokens: 1_200,
        maxTokens: 200_000,
        source: "provider-usage",
        breakdown: categories,
      })

      // Released, as after a Hermes restart: the categories without a
      // window, read against what the turn measured.
      hermes.releaseAgent()
      expect(await read()).toEqual({
        usedTokens: 1_200,
        maxTokens: 200_000,
        source: "provider-usage",
        breakdown: categories,
      })

      // A compaction makes the measured occupancy stale: the estimate reads
      // against the window measured for the Session's model.
      const compress = await until(
        clock,
        runtime.turns.start(scope, {
          turnId: "turn-2",
          messageId: "user-2",
          prompt: "/compress",
        })
      )
      await until(clock, Array.fromAsync(compress.events))
      expect(await read()).toEqual({
        usedTokens: 17_266,
        maxTokens: 200_000,
        estimated: true,
        source: "local-estimate",
        breakdown: categories,
      })
    } finally {
      await close()
    }
  })
})

describe("Hermes after its process died mid-turn, over its fake", () => {
  beforeEach(stubUnreachableTransports)
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  /** A turn running when Hermes dies, and the link back once it restarted. */
  async function crashed(options: { refuse?: boolean } = {}) {
    const clock = useFakeClock()
    const { hermes, runtime, close } = hermesRuntime()
    const { scope } = hermes
    const first = await until(
      clock,
      runtime.turns.start(scope, {
        turnId: "turn-1",
        messageId: "user-1",
        prompt: "Count to a thousand",
      })
    )
    const lost = Array.fromAsync(first.events)
    await hermes.progress()
    hermes.crashMidTurn()
    if (options.refuse) hermes.refuseLostTurn()
    await clock.advance(30_000)
    await hermes.restoreLink()
    await clock.advance(30_000)
    return { clock, hermes, runtime, close, scope, lost }
  }

  // Hermes recovers the turn as `unknown` and pauses the Session behind it:
  // a send would wait forever, so the turn is acknowledged first, once.
  it("acknowledges the lost turn once, reports it ended once, and runs the next send", async () => {
    const { clock, hermes, runtime, close, scope, lost } = await crashed()
    try {
      const ended = (await until(clock, lost)).filter(
        ({ kind }) =>
          kind === TurnEventKind.TurnEnded || kind === TurnEventKind.TurnFailed
      )
      expect(ended).toEqual([
        expect.objectContaining({ kind: TurnEventKind.TurnFailed }),
      ])

      const next = await until(
        clock,
        runtime.turns.start(scope, {
          turnId: "turn-2",
          messageId: "user-2",
          prompt: "And now?",
        })
      )
      const events = Array.fromAsync(next.events)
      await hermes.progress()
      await hermes.finish()
      expect((await until(clock, events)).at(-1)).toMatchObject({
        kind: TurnEventKind.TurnEnded,
        stopReason: StopReason.EndTurn,
      })
      const methods = hermes.requests().map(({ method }) => method)
      expect(hermes.lostTurnsResolved()).toBe(1)
      expect(methods.indexOf("prompt.resolve_unknown")).toBeLessThan(
        methods.lastIndexOf("prompt.submit")
      )
    } finally {
      await close()
    }
  })

  // The turn waits on its question when Hermes dies; Hermes comes back within
  // the heal grace with no record of the prompt. The turn's reset must reach
  // whoever paused on the wait, at once, and the prompt is gone.
  it.each([
    ["comes back within the heal grace", 5_000, "HGW_RESET_REQUIRED"],
    ["stays down past the heal grace", 30_000, "HGW_CONNECTION_INTERRUPTED"],
  ])(
    "ends a turn lost with its question open once when Hermes %s, expires a later answer, and runs the next send",
    async (_case, outageMs, code) => {
      const clock = useFakeClock()
      const { hermes, runtime, close } = hermesRuntime()
      const { scope } = hermes
      try {
        const asking = await until(
          clock,
          runtime.turns.start(scope, {
            turnId: "turn-1",
            messageId: "user-1",
            prompt: "Ask me red or blue",
          })
        )
        const seen: TurnEvent[] = []
        const reading = (async () => {
          for await (const event of asking.events) seen.push(event)
        })()
        void hermes.questions.ask()
        await until(clock, Promise.resolve())
        const required = seen.find(
          (event) => event.kind === TurnEventKind.TurnRequiresAction
        )
        const [request] =
          required?.kind === TurnEventKind.TurnRequiresAction
            ? required.requests
            : []
        // The reader pauses on the wait, as the coordinator does.
        const resumed = vi.fn()
        asking.wait?.onResumed(resumed)

        hermes.crashMidTurn()
        await clock.advance(outageMs)
        await hermes.restoreLink()
        // Past a long outage the redial ladder waits longer for its next rung.
        await clock.advance(30_000)
        await until(clock, reading)

        expect(resumed).toHaveBeenCalledTimes(1)
        expect(
          seen
            .slice(seen.indexOf(required!) + 1)
            .filter(
              ({ kind }) =>
                kind === TurnEventKind.TurnEnded ||
                kind === TurnEventKind.TurnFailed
            )
        ).toEqual([
          expect.objectContaining({ kind: TurnEventKind.TurnFailed, code }),
        ])

        // An answer to the prompt Hermes no longer holds reaches no one.
        const answer = await until(
          clock,
          runtime.turns.start(scope, {
            turnId: "turn-1",
            replies: [
              {
                requestId: request!.requestId,
                status: ReplyStatus.Resolved,
                payload: { answers: [["red"]] },
              },
            ],
          })
        )
        expect(
          (await until(clock, Array.fromAsync(answer.events))).at(-1)
        ).toMatchObject({
          kind: TurnEventKind.TurnFailed,
          code: "HGW_INTERACTION_EXPIRED",
        })
        expect(hermes.responses()).toEqual([])

        const next = await until(
          clock,
          runtime.turns.start(scope, {
            turnId: "turn-2",
            messageId: "user-2",
            prompt: "And now?",
          })
        )
        const events = Array.fromAsync(next.events)
        await hermes.progress()
        await hermes.finish()
        expect((await until(clock, events)).at(-1)).toMatchObject({
          kind: TurnEventKind.TurnEnded,
          stopReason: StopReason.EndTurn,
        })
      } finally {
        await close()
      }
    }
  )

  it("answers a send as unavailable while Hermes refuses to acknowledge the lost turn", async () => {
    const { clock, hermes, runtime, close, scope } = await crashed({
      refuse: true,
    })
    try {
      const refused = await until(
        clock,
        runtime.turns
          .start(scope, {
            turnId: "turn-2",
            messageId: "user-2",
            prompt: "And now?",
          })
          .catch((error: unknown) => error)
      )
      expect(runtime.publicError(refused)?.kind).toBe("unavailable")
      expect(hermes.submissions()).toHaveLength(1)
    } finally {
      await close()
    }
  })
})

describe("Hermes-started turns over its fake", () => {
  beforeEach(stubUnreachableTransports)
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  // Hermes stamps the row of a turn it starts itself with the input it was
  // admitted under, a JSON array, while the turn's frames name its admission.
  it("shows a turn Hermes started after a background helper under the ids history gives it", async () => {
    const clock = useFakeClock()
    const { hermes, runtime, close } = hermesRuntime()
    const { scope } = hermes
    try {
      const automation = hermes.startAutomationTurn()
      const discovered = await until(
        clock,
        runtime.turns.discover!(scope, "turn-auto")
      )
      const events = Array.fromAsync(discovered!.handle.events)
      await automation.finish()
      const live = (await until(clock, events)).flatMap((event) =>
        event.kind === TurnEventKind.MessageChunk ? [event.messageId] : []
      )
      const page = await until(
        clock,
        runtime.history(scope.agentId, scope.providerSessionId, 50, 0)
      )
      const stored = page.messages.flatMap((message) =>
        message.role === "assistant" ? [message.id] : []
      )

      expect(stored).toHaveLength(1)
      expect(stored[0]).toMatch(/^hermes-admission-h[0-9a-f]{32}-1$/u)
      expect([...new Set(live)]).toEqual(stored)
    } finally {
      await close()
    }
  })
})

describe("Hermes Retry over its fake", () => {
  beforeEach(stubUnreachableTransports)
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  // Hermes keeps a sent image as the copy it committed, which its row names,
  // and takes a prompt's images only from its image cache.
  it("sends a Retry of an image turn again with the image staged anew, never the copy its row names", async () => {
    const clock = useFakeClock()
    const { hermes, runtime, close } = hermesRuntime()
    const { scope } = hermes
    try {
      const stage = await until(
        clock,
        runtime.stageAttachments(scope.agentId, scope.providerSessionId, [
          { type: "image", dataUrl: "data:image/png;base64,aGVsbG8=" },
        ])
      )
      const sent = await until(
        clock,
        runtime.turns.start(
          scope,
          { turnId: "turn-1", messageId: "user-1", prompt: "Describe it" },
          stage
        )
      )
      const drained = Array.fromAsync(sent.events)
      await hermes.finish()
      await until(clock, drained)
      const stored = await until(clock, sent.stored!)

      const retried = await until(
        clock,
        runtime.turns.start(scope, {
          turnId: "turn-2",
          messageId: "user-2",
          prompt: "",
          rewindSourceId: stored,
        })
      )
      const events = Array.fromAsync(retried.events)
      await hermes.finish()

      expect(
        (await until(clock, events)).filter(
          ({ kind }) => kind === TurnEventKind.TurnFailed
        )
      ).toEqual([])
      const [first, retry] = hermes.submissions()
      expect(retry).toMatchObject({
        text: "Describe it",
        attachments: [
          {
            path: expect.stringMatching(/\/cache\/images\/upload_2\.png$/u),
            mime: "image/png",
          },
        ],
      })
      expect(first?.attachments).not.toEqual(retry?.attachments)
    } finally {
      await close()
    }
  })
})

describe("Hermes over its fake, a Session of a profile its socket was not opened for", () => {
  beforeEach(stubUnreachableTransports)
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  // Hermes' gateway hands a call to a profile's authority by its `profile`
  // alone: one naming none reaches the socket's launch profile, which holds
  // none of another profile's Sessions, and some of its answers say nothing
  // failed (a detach that detached nothing, a list that lacks the Session).
  it("names the Session's profile on every call about it: a turn with a question, a stop, an image, a fork and the release", async () => {
    const clock = useFakeClock()
    const { hermes, runtime, close } = hermesRuntime("analyst")
    const { scope } = hermes
    const collect = (events: AsyncIterable<TurnEvent>) => {
      const seen: TurnEvent[] = []
      const done = (async () => {
        for await (const event of events) seen.push(event)
      })()
      return { seen, done }
    }
    try {
      // A turn that asks a question, answered.
      const asking = await until(
        clock,
        runtime.turns.start(scope, {
          turnId: "turn-1",
          messageId: "user-1",
          prompt: "List the files",
        })
      )
      const first = collect(asking.events)
      const answered = hermes.questions.ask()
      await until(clock, Promise.resolve())
      const required = first.seen.find(
        (event) => event.kind === TurnEventKind.TurnRequiresAction
      )
      const [request] =
        required?.kind === TurnEventKind.TurnRequiresAction
          ? required.requests
          : []
      const answer = await until(
        clock,
        runtime.turns.start(scope, {
          turnId: "turn-1",
          replies: [
            {
              requestId: request!.requestId,
              status: ReplyStatus.Resolved,
              payload: { answers: [["yes"]] },
            },
          ],
        })
      )
      const resumed = collect(answer.events)
      await until(clock, answered)
      await hermes.finish()
      await until(clock, resumed.done)

      // A turn stopped mid-stream.
      const stopping = await until(
        clock,
        runtime.turns.start(scope, {
          turnId: "turn-2",
          messageId: "user-2",
          prompt: "Count to a thousand",
        })
      )
      const second = collect(stopping.events)
      await hermes.progress()
      const interrupted = hermes.questions.interrupted()
      await until(clock, stopping.stop())
      await until(clock, interrupted)
      await hermes.questions.confirmInterrupt()
      await until(clock, second.done)

      // An image, staged and sent.
      const stage = await until(
        clock,
        runtime.stageAttachments(scope.agentId, scope.providerSessionId, [
          { type: "image", dataUrl: "data:image/png;base64,aGVsbG8=" },
        ])
      )
      const showing = await until(
        clock,
        runtime.turns.start(
          scope,
          { turnId: "turn-3", messageId: "user-3", prompt: "Describe it" },
          stage
        )
      )
      const third = collect(showing.events)
      await hermes.finish()
      await until(clock, third.done)

      // A fork, and the viewer of it Hermes attached released.
      await until(
        clock,
        runtime.forkSession!(scope.agentId, scope.providerSessionId)
      )
    } finally {
      // The Session's own viewer is released as the runtime closes.
      await close()
    }

    const named = hermes
      .requests()
      .filter(
        ({ method, params }) =>
          typeof params.session_id === "string" ||
          method === "session.active_list"
      )
    expect(named.filter(({ params }) => params.profile !== "analyst")).toEqual(
      []
    )
    expect(new Set(named.map(({ method }) => method))).toEqual(
      new Set([
        "session.resume",
        "config.set",
        "session.active_list",
        "session.events.since",
        "prompt.submit",
        "clarify.respond",
        "prompt.cancel",
        "image.attach_bytes",
        "session.mutate",
        "session.detach",
      ])
    )
  })
})
