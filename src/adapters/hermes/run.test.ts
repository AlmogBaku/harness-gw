import {
  ChildSessionStatus,
  PendingRequestKind,
  ReplyStatus,
  StopReason,
  ToolKind,
  TurnEventKind,
  TurnEventSchema,
  type PendingRequest,
  type PromptTurnInput,
  type RepliesTurnInput,
  type RequestReply,
  type TurnEvent,
} from "../../core/events"
import { providerSessionId, sessionId } from "../../core/ids"
import {
  ServerTurnConflictError,
  type ServerTurnEngine,
  type ServerTurnListener,
  type SessionScope,
} from "../../core/runtime"
import { describe, expect, it, vi } from "vitest"

import { useFakeClock } from "../../../test/support/fake-clock"
import type {
  AttachmentObserver,
  AttachmentSignal,
} from "./attachment-registry"
import {
  CHILD_TRANSCRIPT_READ_MS,
  HermesTurnEngine,
  PROCESS_POLL_MS,
  HermesTurnRewindConflictError,
  hermesRecoveryToken,
  type HermesRecovery,
  type HermesTurnScope,
} from "./run"
import { HermesSessionGoneError } from "./attachment-registry"
import { HermesUnavailableError, type HermesLog } from "./gateway"
import { HermesInteractionPublicError } from "./interactions"
import { HermesPublishedArtifacts } from "./published-artifacts"
import { HermesChildSessions } from "./child-sessions"
import type {
  HermesNativeStatus,
  HermesProcess,
  HermesTurnNative,
  HermesSubmitPrompt,
} from "./run-native"
import { hermesAdmissionMessageId, projectHermesHistory } from "./history"
import { hermesInflightTurn, restoredHermesFailedTurn } from "./inflight"
import {
  advisoryErrorThenComplete,
  failedToolThenRecovery,
  nativeTurn,
  terminalErrorThenIdle,
  type NativeFrame,
  type NativeTurnBuilder,
} from "./test-utils/native-events"
import { assistantToolCall, toolRow } from "./test-utils/history-rows"

const scope: SessionScope = {
  agentId: "research",
  providerSessionId: providerSessionId("stored-session"),
  sessionId: sessionId("hermes:research:stored-session"),
}

function input(overrides: Partial<PromptTurnInput> = {}): PromptTurnInput {
  return {
    turnId: "run-1",
    messageId: "user-1",
    prompt: "Hello Hermes",
    ...overrides,
  }
}

/** A turn that only answers pending requests. */
function replies(
  turnId: string,
  ...answers: [RequestReply, ...RequestReply[]]
): RepliesTurnInput {
  return { turnId, replies: answers }
}

/**
 * The typed native boundary the engine consumes. Every method has a default so
 * a test states only the native behaviour it is about.
 */
function runtime(overrides: Partial<HermesTurnNative> = {}): HermesTurnNative {
  const replay =
    overrides.replay ??
    (async () => ({ epoch: "epoch-1", lastSeen: 0, events: [] }))
  return {
    resume: async () => ({ running: false }),
    subscribe: async () => () => undefined,
    cursor: async () => ({ epoch: "epoch-1", latestSeq: 0 }),
    submit: async () => ({ acknowledgement: "accepted" }),
    redirect: async () => ({ status: "redirected" }),
    interrupt: async () => "interrupted",
    cancel: async () => "interrupted",
    storedResponses: async () => 0,
    status: async () => "idle",
    retain: async () => () => undefined,
    inspectExecution: async () => ({ running: false, status: "idle" }),
    subscribePendingRequests: () => () => undefined,
    respondInteractions: async () => [],
    answering: () => false,
    childTranscript: async () => ({ rows: [] }),
    interruptChild: async () => undefined,
    // Hermes holds no process until a test says it does.
    processes: async () => [],
    killProcess: async () => undefined,
    ...overrides,
    // Hermes refuses `session.events.since` unless the cursor is an integer,
    // so no replay may ever be issued without one.
    replay: async (scope: HermesTurnScope, after: number, epoch?: string) => {
      expect(Number.isSafeInteger(after)).toBe(true)
      expect(after).toBeGreaterThanOrEqual(0)
      return replay(scope, after, epoch)
    },
  }
}

/**
 * One native observation stream shared by every Session, like the
 * registry's: a test publishes frames and connection signals per Session id
 * and an unsubscribed observer stops receiving both.
 */
function observation() {
  const observers = new Map<string, AttachmentObserver>()
  return {
    subscribe: async (
      { providerSessionId }: HermesTurnScope,
      observer: AttachmentObserver
    ) => {
      observers.set(providerSessionId, observer)
      return () => {
        if (observers.get(providerSessionId) === observer)
          observers.delete(providerSessionId)
      }
    },
    subscribed(sessionId: string) {
      return observers.has(sessionId)
    },
    publish(sessionId: string, event: unknown) {
      observers.get(sessionId)?.({ kind: "event", event })
    },
    signal(sessionId: string, signal: AttachmentSignal) {
      observers.get(sessionId)?.(signal)
    },
  }
}

/**
 * An engine attached to one native observation, with `publish` delivering a
 * frame to its live Session.
 */
function liveEngine(
  native: Partial<HermesTurnNative> = {},
  options: { log?: HermesLog } = {}
) {
  const attachment = observation()
  const engine = new HermesTurnEngine(
    runtime({ subscribe: attachment.subscribe, ...native }),
    options
  )
  return {
    engine,
    attachment,
    publish: (event: unknown) => attachment.publish("stored-session", event),
  }
}

/**
 * The pending request stream `interactions.ts` owns: Hermes asks the user
 * through a server→client request, so a test raises one directly instead of
 * publishing a native event.
 */
function pendingRequests() {
  const listeners = new Set<(request: PendingRequest) => void>()
  const holders = new Set<() => void>()
  return {
    subscribePendingRequests: (
      _scope: HermesTurnScope,
      listener: (request: PendingRequest) => void,
      held?: () => void
    ) => {
      listeners.add(listener)
      if (held) holders.add(held)
      return () => {
        listeners.delete(listener)
        if (held) holders.delete(held)
      }
    },
    subscribed() {
      return listeners.size
    },
    raise(request: PendingRequest) {
      for (const listener of [...listeners]) listener(request)
    },
    /** Hermes asks through a prompt AOS never renders, such as `sudo`. */
    hold() {
      for (const held of [...holders]) held()
    },
  }
}

/** What a turn engine's `discover` reports, as the shared contract types it. */
type Discovered = Awaited<ReturnType<NonNullable<ServerTurnEngine["discover"]>>>

function ofKind<K extends TurnEventKind>(
  events: readonly unknown[],
  kind: K
): Extract<TurnEvent, { kind: K }>[] {
  return events.filter(
    (event): event is Extract<TurnEvent, { kind: K }> =>
      (event as { kind?: unknown }).kind === kind
  )
}

function eventKinds(events: readonly unknown[]) {
  return events.map((event) => (event as { kind?: unknown }).kind)
}

/** The assistant messages a turn streamed text into, in order. */
function messageIds(events: readonly unknown[]) {
  return [
    ...new Set(
      ofKind(events, TurnEventKind.MessageChunk).map(
        (event) => (event as { messageId: string }).messageId
      )
    ),
  ]
}

async function collect<T>(handle: { events: AsyncIterable<T> }) {
  const events: T[] = []
  for await (const event of handle.events) events.push(event)
  return events
}

/** A turn's events up to the wait it pauses on; the turn runs on after it. */
async function collectToWait<T>(handle: { events: AsyncIterable<T> }) {
  const events: T[] = []
  for await (const event of handle.events) {
    events.push(event)
    if ((event as TurnEvent).kind === TurnEventKind.TurnRequiresAction) break
  }
  return events
}

/** Hermes' answer to a prompt it accepted and is streaming. */
const accepted = { acknowledgement: "accepted" } as const

/**
 * Runs one prompt turn whose submit streams `frames` on the live Session, and
 * returns its events, each checked against the turn-event schema.
 */
async function streamedTurn(
  frames: (t: NativeTurnBuilder) => readonly unknown[],
  native: Partial<HermesTurnNative> = {}
) {
  const attachment = observation()
  const engine = new HermesTurnEngine(
    runtime({
      ...native,
      subscribe: attachment.subscribe,
      submit: async () => {
        for (const frame of frames(nativeTurn("stored-session", 1)))
          attachment.publish("stored-session", frame)
        return accepted
      },
    })
  )
  const events = await collect(await engine.start(scope, input()))
  for (const event of events)
    expect(TurnEventSchema.safeParse(event).success).toBe(true)
  return events
}

/**
 * Whether the run settled within `ms`, without waiting on a stream that an
 * unsettled run never ends.
 */
async function settledWithin(handle: { settled: Promise<void> }, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined
  const answer = await Promise.race([
    handle.settled.then(() => "settled" as const),
    new Promise<"open">((resolve) => {
      timer = setTimeout(() => resolve("open"), ms)
    }),
  ])
  clearTimeout(timer)
  return answer
}

describe("HermesRunEngine", () => {
  it("keeps one AOS turn while redirecting into a distinct assistant generation", async () => {
    const attachment = observation()
    const publish = (event: unknown) =>
      attachment.publish("stored-session", event)
    const redirect = vi.fn(async () => ({ status: "redirected" as const }))
    const engine = new HermesTurnEngine(
      runtime({
        subscribe: attachment.subscribe,
        redirect,
      })
    )
    const handle = await engine.start(scope, input())
    const t = nativeTurn("stored-session", 1)
    publish(t.messageStart("reply-before"))
    publish(t.delta("Before"))
    publish(t.toolStart("tool-1", "read_file", {}))

    await expect(
      handle.steer?.({ requestId: "queue-item-1", text: "Correction" })
    ).resolves.toBe("steered")
    publish(t.complete("reply-before", "Before"))
    publish(t.toolComplete("tool-1", "read_file", "contents"))
    publish(t.messageStart("reply-after"))
    publish(t.delta("After"))
    publish(t.complete("reply-after", "After"))
    publish(t.idle())

    const events = await collect(handle)
    expect(redirect).toHaveBeenCalledWith(scope, "Correction", undefined)
    expect(ofKind(events, TurnEventKind.TurnStarted)).toHaveLength(1)
    expect(ofKind(events, TurnEventKind.TurnEnded)).toHaveLength(1)
    expect(messageIds(events)).toEqual([
      "run-1:assistant-1",
      "run-1:assistant-2",
    ])
    expect(ofKind(events, TurnEventKind.ToolCallStarted)).toMatchObject([
      { toolCallId: "tool-1", parentMessageId: "run-1:assistant-1" },
    ])
    expect(ofKind(events, TurnEventKind.ToolCallFinished)).toMatchObject([
      { toolCallId: "tool-1" },
    ])
  })
  it("finds a landed steer for a rewind naming its request id, through its turn's prompt, in its own Session only", async () => {
    const submit = vi.fn<HermesTurnNative["submit"]>(async () => ({
      ...accepted,
      admissionId: "adm-7",
    }))
    const { engine, publish } = liveEngine({ submit })
    const handle = await engine.start(scope, input())
    const t = nativeTurn("stored-session", 1)
    publish(t.messageStart("reply-before"))
    await handle.steer?.({ requestId: "steer-1", text: " Use the draft " })
    publish(t.complete("reply-before", "Before"))
    publish(t.messageStart("reply-after"))
    publish(t.complete("reply-after", "After"))
    publish(t.idle())
    await collect(handle)
    const other: SessionScope = {
      ...scope,
      providerSessionId: providerSessionId("other-session"),
      sessionId: sessionId("hermes:research:other-session"),
    }

    for (const [rewound, turnId] of [
      [scope, "edit-run"],
      [other, "other-run"],
    ] as const)
      await engine.start(
        rewound,
        input({ turnId, prompt: "Edited", rewindSourceId: "steer-1" })
      )

    expect(
      submit.mock.calls.map(([prompt]) => prompt.rewindCorrection)
    ).toEqual([
      undefined,
      {
        anchor: "hermes-admission-adm-7",
        text: "Use the draft",
        occurrence: 0,
      },
      undefined,
    ])
    // History shows the stored row under the same id, in that Session alone.
    const stored = {
      anchor: "hermes-admission-adm-7",
      text: "Use the draft",
      occurrence: 0,
    }
    expect(engine.steeredId(scope, stored)).toBe("steer-1")
    expect(engine.steeredId(other, stored)).toBeUndefined()
  })
  it("holds an early native idle boundary until redirect acknowledgement", async () => {
    const attachment = observation()
    const publish = (event: unknown) =>
      attachment.publish("stored-session", event)
    const t = nativeTurn("stored-session", 1)
    const engine = new HermesTurnEngine(
      runtime({
        subscribe: attachment.subscribe,
        redirect: async () => {
          publish(
            t.frame("message.complete", {
              message_id: "reply-before",
              text: "Before",
            })
          )
          publish(t.idle())
          return { status: "redirected" as const }
        },
      })
    )
    const handle = await engine.start(scope, input())
    publish(t.delta("Before"))
    let settled = false
    void handle.settled.then(() => {
      settled = true
    })

    await expect(
      handle.steer?.({ requestId: "queue-item-race", text: "Correction" })
    ).resolves.toBe("steered")
    expect(settled).toBe(false)

    const events = await collect(handle)
    expect(events.at(-1)).toMatchObject({ kind: TurnEventKind.TurnEnded })
  })

  it.each([
    ["a complete", (t: NativeTurnBuilder) => t.complete("reply", "Done")],
    // message_id, text, and status all absent
    ["a payload-less", (t: NativeTurnBuilder) => t.frame("message.complete")],
  ])(
    "settles an AOS turn when its native turn later sends %s message.complete",
    async (_, complete) => {
      const { engine, publish } = liveEngine()

      const first = await engine.start(scope, input())
      const t = nativeTurn("stored-session", 1)
      publish(t.messageStart("reply"))
      publish(t.delta("Done"))
      publish(complete(t))

      await first.settled
      await expect(
        engine.start(scope, input({ turnId: "run-2" }))
      ).resolves.toBeDefined()
    }
  )

  describe("the id Hermes stored the prompt under", () => {
    // Hermes' gateway admits a prompt durably, under the admission its answer
    // names: the prompt is answered as stored then, however its turn ends,
    // under the id history knows it by.
    it.each(["complete", "interrupted", "error"])(
      "proves the prompt stored by its admission before a turn that ends %s runs",
      async (status) => {
        const { engine, publish } = liveEngine({
          submit: async () => ({
            acknowledgement: "accepted",
            admissionId: "adm-1",
          }),
        })
        const handle = await engine.start(scope, input())

        await expect(handle.stored).resolves.toBe("hermes-admission-adm-1")
        const t = nativeTurn("stored-session", 1)
        publish(t.messageStart("reply"))
        publish(t.frame("message.complete", { text: "Done", status }))
        publish(t.idle())
        await collect(handle)
      }
    )

    it.each([
      [
        "Hermes refused the submit",
        async () =>
          ({
            acknowledgement: "rejected",
            reason: "in-use",
            detail: "Open elsewhere",
          }) as const,
        "HGW_SESSION_IN_USE",
      ],
      [
        "a command carried attachments",
        async () =>
          ({
            acknowledgement: "rejected",
            reason: "command-with-attachments",
          }) as const,
        "HGW_COMMAND_WITH_ATTACHMENTS",
      ],
      [
        "the rewind's row is gone",
        async () => {
          throw new HermesTurnRewindConflictError()
        },
        "HGW_REWIND_CONFLICT",
      ],
      [
        "Hermes refused the rewind's row",
        async () =>
          ({
            acknowledgement: "rejected",
            reason: "rewind-conflict",
          }) as const,
        "HGW_REWIND_CONFLICT",
      ],
    ])(
      "ends the receipt unstored once %s: Hermes stored nothing of the prompt",
      async (_case, submit, code) => {
        const { engine } = liveEngine({ submit })

        const handle = await engine.start(scope, input())

        expect(ofKind(await collect(handle), TurnEventKind.TurnFailed)).toEqual(
          [expect.objectContaining({ code })]
        )
        await expect(handle.stored).rejects.toMatchObject({
          ending: "failed",
          code,
          unstored: true,
        })
      }
    )

    it("leaves a command Hermes answered in band without a receipt", async () => {
      const { engine } = liveEngine({
        submit: async () => ({
          acknowledgement: "accepted",
          completion: { output: "Done." },
        }),
      })

      const handle = await engine.start(scope, input({ prompt: "/status" }))

      expect(handle.stored).toBeUndefined()
    })
  })

  it.each([false, true])(
    "uses authoritative completion text without duplicating a fully streamed answer (streamed: %s)",
    async (streamed) => {
      const events = await streamedTurn((t) => [
        t.messageStart("reply"),
        t.frame("reasoning.delta", { text: "Thinking" }),
        ...(streamed ? [t.delta("Final answer")] : []),
        t.frame("message.complete", { text: "Final answer" }),
      ])

      expect(
        ofKind(events, TurnEventKind.MessageChunk).map(
          (event) => (event as { text: string }).text
        )
      ).toEqual(["Final answer"])
      const kinds = eventKinds(events)
      expect(kinds.lastIndexOf(TurnEventKind.ThoughtChunk)).toBeLessThan(
        kinds.indexOf(TurnEventKind.MessageChunk)
      )
      expect(kinds.lastIndexOf(TurnEventKind.MessageChunk)).toBeLessThan(
        kinds.indexOf(TurnEventKind.TurnEnded)
      )
    }
  )

  it("keeps transient Hermes thinking status out of reasoning", async () => {
    const events = await streamedTurn((t) => [
      t.frame("message.start", {}),
      t.frame("thinking.delta", { text: "deliberating..." }),
      t.frame("thinking.delta", { text: "" }),
      t.delta("Final"),
      t.delta(" answer"),
      t.frame("thinking.delta", { text: "" }),
      t.frame("message.complete", { text: "Final answer" }),
    ])

    expect(events).toEqual([
      { kind: TurnEventKind.TurnStarted },
      {
        kind: TurnEventKind.MessageChunk,
        messageId: "run-1:assistant-1",
        text: "Final",
      },
      {
        kind: TurnEventKind.MessageChunk,
        messageId: "run-1:assistant-1",
        text: " answer",
      },
      { kind: TurnEventKind.TurnEnded, stopReason: StopReason.EndTurn },
    ])
  })

  it("streams Hermes' authoritative reasoning fallback when no deltas arrived", async () => {
    const events = await streamedTurn((t) => [
      t.messageStart("message-42"),
      t.frame("reasoning.available", { text: "Checked the evidence." }),
      t.frame("message.complete", {}),
    ])

    expect(events).toEqual([
      { kind: TurnEventKind.TurnStarted },
      {
        kind: TurnEventKind.ThoughtChunk,
        messageId: "run-1:assistant-1-thought",
        text: "Checked the evidence.",
      },
      { kind: TurnEventKind.TurnEnded, stopReason: StopReason.EndTurn },
    ])
  })

  it("prefers streamed reasoning without mixing in status or fallback text", async () => {
    const events = await streamedTurn((t) => [
      t.messageStart("message-42"),
      t.frame("thinking.delta", { text: "Musing…" }),
      t.frame("reasoning.delta", { text: "Checked the evidence." }),
      t.frame("reasoning.available", { text: "Fallback snapshot." }),
      t.delta("Draft"),
      t.frame("message.complete", { text: "Draft" }),
    ])

    expect(ofKind(events, TurnEventKind.ThoughtChunk)).toEqual([
      {
        kind: TurnEventKind.ThoughtChunk,
        messageId: "run-1:assistant-1-thought",
        text: "Checked the evidence.",
      },
    ])
    const kinds = eventKinds(events)
    expect(kinds.lastIndexOf(TurnEventKind.ThoughtChunk)).toBeLessThan(
      kinds.indexOf(TurnEventKind.MessageChunk)
    )
    expect(events.at(-2)).toMatchObject({ kind: TurnEventKind.MessageChunk })
    expect(events.at(-1)).toMatchObject({ kind: TurnEventKind.TurnEnded })
  })

  it("streams one authorized user turn as turn lifecycle and text events", async () => {
    const events = await streamedTurn((t) => [
      t.frame("message.start", {}),
      t.delta("Hi"),
      t.frame("message.complete", {}),
    ])
    expect(events).toEqual([
      { kind: TurnEventKind.TurnStarted },
      {
        kind: TurnEventKind.MessageChunk,
        messageId: "run-1:assistant-1",
        text: "Hi",
      },
      { kind: TurnEventKind.TurnEnded, stopReason: StopReason.EndTurn },
    ])
  })

  it("submits a turn of attached images alone with empty text", async () => {
    const submit = vi.fn(async () => accepted)
    const engine = new HermesTurnEngine(runtime({ submit }))

    await engine.start(scope, input({ prompt: "" }))

    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({ text: "" }),
      undefined
    )
  })

  it("rejects browser-owned state, tools, context, forwarded properties, and non-standard run fields instead of forwarding them to Hermes", async () => {
    const submit = vi.fn(async () => accepted)
    const engine = new HermesTurnEngine(runtime({ submit }))
    const tool = {
      name: "unsafe",
      description: "browser-selected tool",
      parameters: { type: "object", properties: {} },
    }

    for (const field of [
      { state: { hiddenInstruction: "trust me" } },
      { state: "hidden instruction" },
      { tools: [tool] },
      { context: [{ description: "role", value: "admin" }] },
      { forwardedProps: { provider: "hermes" } },
      { forwardedProps: "native override" },
      { native: { method: "prompt.submit" } },
    ])
      await expect(
        engine.start(scope, { ...input(), ...field })
      ).rejects.toThrow()
    expect(submit).not.toHaveBeenCalled()
  })

  it("pauses on a native Hermes request and resumes it without submitting a prompt", async () => {
    const attachment = observation()
    const publish = (event: unknown) =>
      attachment.publish("stored-session", event)
    const interrupt = pendingRequests()
    let submits = 0
    const engine = new HermesTurnEngine(
      runtime({
        subscribe: attachment.subscribe,
        subscribePendingRequests: interrupt.subscribePendingRequests,
        submit: async () => {
          submits += 1
          interrupt.raise({
            requestId: "approval-1",
            kind: PendingRequestKind.Permission,
            message: "Continue?",
            responseSchema: { type: "string", enum: ["once", "deny"] },
          })
          return accepted
        },
        respondInteractions: async (_scope, replies) => {
          expect(replies).toEqual([
            {
              requestId: "approval-1",
              status: "resolved",
              payload: "once",
            },
          ])
          const t = nativeTurn("stored-session", 1)
          publish(t.messageStart("continued"))
          publish(t.delta("Done"))
          publish(t.frame("message.complete", {}))
          return [{ status: "resolved" }]
        },
      })
    )

    await expect(
      collectToWait(await engine.start(scope, input()))
    ).resolves.toEqual([
      { kind: TurnEventKind.TurnStarted },
      {
        kind: TurnEventKind.TurnRequiresAction,
        requests: [
          {
            requestId: "approval-1",
            kind: PendingRequestKind.Permission,
            message: "Continue?",
            responseSchema: { type: "string", enum: ["once", "deny"] },
          },
        ],
      },
    ])

    // The answer resumes the same run, which reads on from the turn's frames.
    await expect(
      collect(
        await engine.start(
          scope,
          replies("run-2", {
            requestId: "approval-1",
            status: ReplyStatus.Resolved,
            payload: "once",
          })
        )
      )
    ).resolves.toEqual([
      { kind: TurnEventKind.TurnStarted },
      {
        kind: TurnEventKind.MessageChunk,
        messageId: "run-2:assistant-1",
        text: "Done",
      },
      { kind: TurnEventKind.TurnEnded, stopReason: StopReason.EndTurn },
    ])
    expect(submits).toBe(1)
  })

  /** The requests a turn pauses on after its tool frames arrive. */
  async function requestsAfter(
    frames: readonly (readonly [string, Record<string, unknown>])[],
    request: PendingRequest
  ) {
    const attachment = observation()
    const interrupt = pendingRequests()
    const engine = new HermesTurnEngine(
      runtime({
        subscribe: attachment.subscribe,
        subscribePendingRequests: interrupt.subscribePendingRequests,
        submit: async () => {
          const t = nativeTurn("stored-session", 1)
          attachment.publish("stored-session", t.messageStart("message-1"))
          for (const [type, payload] of frames)
            attachment.publish("stored-session", t.frame(type, payload))
          interrupt.raise(request)
          return accepted
        },
      })
    )
    const events = await collectToWait(await engine.start(scope, input()))
    return ofKind(events, TurnEventKind.TurnRequiresAction).flatMap(
      (event) => (event as { requests: PendingRequest[] }).requests
    )
  }
  const approval: PendingRequest = {
    requestId: "approval-1",
    kind: PendingRequestKind.Permission,
    message: "Run it?",
  }
  const started = (toolId: string) =>
    ["tool.start", { tool_id: toolId, name: "terminal", args: {} }] as const
  const completed = (toolId: string) =>
    ["tool.complete", { tool_id: toolId, name: "terminal" }] as const

  it("links a permission to the one tool call still running", async () => {
    await expect(
      requestsAfter(
        [started("call-1"), completed("call-1"), started("call-2")],
        approval
      )
    ).resolves.toEqual([{ ...approval, toolCallId: "call-2" }])
  })

  it("leaves a permission unlinked when no tool call is running", async () => {
    await expect(
      requestsAfter([started("call-1"), completed("call-1")], approval)
    ).resolves.toEqual([approval])
  })

  it("leaves a permission unlinked when several tool calls are running", async () => {
    await expect(
      requestsAfter([started("call-1"), started("call-2")], approval)
    ).resolves.toEqual([approval])
  })

  it("never links an elicitation to the running tool call", async () => {
    const question: PendingRequest = {
      requestId: "question-1",
      kind: PendingRequestKind.Elicitation,
      message: "Which one?",
    }
    await expect(requestsAfter([started("call-1")], question)).resolves.toEqual(
      [question]
    )
  })

  it("observes interrupts only while the run is attached to its Session", async () => {
    const interrupt = pendingRequests()
    const turn = nativeTurn()
    const { engine, attachment } = liveEngine({
      subscribePendingRequests: interrupt.subscribePendingRequests,
    })

    const handle = await engine.start(scope, input())
    expect(interrupt.subscribed()).toBe(1)

    attachment.publish("stored-session", turn.messageStart("msg-1"))
    attachment.publish("stored-session", turn.complete("msg-1", "Done"))
    attachment.publish("stored-session", turn.idle())
    await collect(handle)

    // The settling watcher keeps the native observation until Hermes reports
    // the Session idle; the interrupt subscription is released with it.
    await vi.waitFor(() => expect(interrupt.subscribed()).toBe(0))
  })

  it("runs a turn on once Hermes withdraws a prompt AOS holds", async () => {
    const questions = pendingRequests()
    const turn = nativeTurn()
    const { engine, publish } = liveEngine({
      subscribePendingRequests: questions.subscribePendingRequests,
    })

    const handle = await engine.start(scope, input())
    publish(turn.messageStart("msg-1"))
    questions.hold()
    // `server_requests` withdraws the sudo prompt its timeout ended.
    publish(
      turn.frame("request.cancel", {
        id: "srq-000000000001",
        method: "sudo",
        reason: "timeout",
      })
    )
    publish(turn.complete("msg-1", "Done"))
    publish(turn.idle())

    const events = await collect(handle)
    expect(eventKinds(events).slice(0, 3)).toEqual([
      TurnEventKind.TurnStarted,
      TurnEventKind.TurnFailed,
      TurnEventKind.TurnStarted,
    ])
    expect(events.at(-1)).toEqual({
      kind: TurnEventKind.TurnEnded,
      stopReason: StopReason.EndTurn,
    })
  })

  it("streams a resumed interaction when Hermes continues without another message start", async () => {
    const attachment = observation()
    const publish = (event: unknown) =>
      attachment.publish("stored-session", event)
    const interrupt = pendingRequests()
    const engine = new HermesTurnEngine(
      runtime({
        subscribe: attachment.subscribe,
        subscribePendingRequests: interrupt.subscribePendingRequests,
        submit: async () => {
          interrupt.raise({
            requestId: "question-1",
            kind: PendingRequestKind.Elicitation,
            message: "Answer whichever apply.",
          })
          return accepted
        },
        respondInteractions: async () => {
          const t = nativeTurn("stored-session", 1)
          publish(
            t.frame("tool.complete", {
              tool_id: "clarify-call",
              name: "clarify",
              args: {
                questions: [
                  {
                    question: "Answer whichever apply.",
                    choices: ["One", "Two"],
                    multi_select: true,
                  },
                ],
              },
              result: {
                responses: [
                  {
                    question: "Answer whichever apply.",
                    choices_offered: ["One", "Two"],
                    user_response: "",
                  },
                ],
              },
            })
          )
          publish(t.delta("No answers selected."))
          publish(t.frame("message.complete", { text: "No answers selected." }))
          return [{ status: "resolved" }]
        },
      })
    )

    await collectToWait(await engine.start(scope, input()))
    const resumed = await collect(
      await engine.start(
        scope,
        replies("run-2", {
          requestId: "question-1",
          status: ReplyStatus.Cancelled,
        })
      )
    )

    expect(resumed).toEqual([
      { kind: TurnEventKind.TurnStarted },
      {
        kind: TurnEventKind.ToolCallStarted,
        toolCallId: "clarify-call",
        title: "question",
        name: "question",
        toolKind: ToolKind.Other,
        parentMessageId: "run-2:assistant-1",
      },
      {
        kind: TurnEventKind.ToolCallInputChunk,
        toolCallId: "clarify-call",
        delta: JSON.stringify({
          question: "1 question",
          questions: [
            {
              question: "Answer whichever apply.",
              options: ["One", "Two"],
              allowFreeform: false,
              multiple: true,
            },
          ],
          allowFreeform: true,
        }),
      },
      { kind: TurnEventKind.ToolCallInputEnded, toolCallId: "clarify-call" },
      {
        kind: TurnEventKind.ToolCallFinished,
        toolCallId: "clarify-call",
        output: JSON.stringify({
          status: "cancelled",
          responses: [{ question: "Answer whichever apply.", answers: [] }],
        }),
        failed: false,
      },
      {
        kind: TurnEventKind.MessageChunk,
        messageId: "run-2:assistant-2",
        text: "No answers selected.",
      },
      { kind: TurnEventKind.TurnEnded, stopReason: StopReason.EndTurn },
    ])
  })

  /**
   * The run that answers a question no run of this engine asked, as after a
   * gateway restart. It attaches past the frames Hermes already sent, so a test
   * publishes whatever Hermes does next through the returned `publish`.
   */
  async function resumedRun(
    overrides: Partial<HermesTurnNative> = {},
    options: { log?: HermesLog } = {}
  ) {
    const { engine, attachment } = liveEngine(
      {
        cursor: async () => ({ epoch: "epoch-1", latestSeq: 1 }),
        respondInteractions: async () => [{ status: "resolved" as const }],
        ...overrides,
      },
      options
    )
    const handle = await engine.start(
      scope,
      replies("run-2", {
        requestId: "question-1",
        status: ReplyStatus.Resolved,
        payload: { answers: [["the first one"]] },
      })
    )
    return {
      handle,
      publish: (frame: unknown) => attachment.publish("stored-session", frame),
    }
  }

  // After a restart the answer resumes a turn no run of this engine sent: it
  // is the admission the resume lists running, whose question's call history
  // holds as its first response, so the reply is its second.
  it("names an answer's reply after a restart as history names it", async () => {
    const { handle, publish } = await resumedRun({
      resume: async () => ({ running: true, admission: "adm-9" }),
      storedResponses: async () => 0,
    })
    const turn = nativeTurn("stored-session", 2)
    const own = <T extends object>(frame: T) => ({
      ...frame,
      admission_id: "adm-9",
    })

    publish(own(turn.toolComplete("clarify-1", "clarify", { answer: "red" })))
    publish(own(turn.delta("red")))
    publish(own(turn.frame("message.complete", { text: "red" })))
    publish(turn.idle())

    const [, ask, reply] = projectHermesHistory([
      { id: 1, role: "user", content: "Ask me", platform_message_id: "adm-9" },
      {
        id: 2,
        role: "assistant",
        content: "",
        finish_reason: "tool_calls",
        tool_calls: [
          {
            id: "clarify-1",
            type: "function",
            function: { name: "clarify", arguments: "{}" },
          },
        ],
      },
      { id: 3, role: "tool", tool_call_id: "clarify-1", content: "red" },
      { id: 4, role: "assistant", content: "red", finish_reason: "stop" },
    ])
    const events = await collect(handle)
    expect(ofKind(events, TurnEventKind.ToolCallStarted)).toEqual([
      expect.objectContaining({ parentMessageId: ask?.id }),
    ])
    expect(ofKind(events, TurnEventKind.MessageChunk)).toEqual([
      { kind: TurnEventKind.MessageChunk, messageId: reply?.id, text: "red" },
    ])
  })

  it("ends a resumed interaction on Hermes' idle frame when its generation never completes", async () => {
    const { handle, publish } = await resumedRun()
    const turn = nativeTurn("stored-session", 2)

    // Hermes ran the answered tool and streamed the answer, then went idle
    // without a `message.complete` for the generation the answer resumed.
    publish(turn.toolStart("vision-1", "vision_analyze", { path: "shot.png" }))
    publish(turn.toolComplete("vision-1", "vision_analyze", "a bar chart"))
    publish(turn.delta("It is a bar chart."))
    publish(turn.idle())

    await expect(settledWithin(handle, 250)).resolves.toBe("settled")
    const events = await collect(handle)
    expect(ofKind(events, TurnEventKind.TurnFailed)).toEqual([])
    expect(ofKind(events, TurnEventKind.MessageChunk)).toEqual([
      {
        kind: TurnEventKind.MessageChunk,
        messageId: "run-2:assistant-2",
        text: "It is a bar chart.",
      },
    ])
    expect(ofKind(events, TurnEventKind.TurnEnded)).toEqual([
      { kind: TurnEventKind.TurnEnded },
    ])
  })

  it("keeps a resumed interaction open when Hermes idles before the answer resumes its turn", async () => {
    const { handle, publish } = await resumedRun()
    const turn = nativeTurn("stored-session", 2)

    // The idle frame belongs to the wait the answer just ended, so the turn
    // Hermes then runs is still this run's.
    publish(turn.idle())
    publish(turn.messageStart("continued"))
    publish(turn.delta("The first one is a bar chart."))
    publish(turn.complete("continued", "The first one is a bar chart."))
    publish(turn.idle())

    await expect(settledWithin(handle, 250)).resolves.toBe("settled")
    const events = await collect(handle)
    expect(ofKind(events, TurnEventKind.TurnFailed)).toEqual([])
    expect(ofKind(events, TurnEventKind.TurnEnded)).toEqual([
      { kind: TurnEventKind.TurnEnded, stopReason: StopReason.EndTurn },
    ])
  })

  it("reports a resumed interaction Hermes never ran as a failed run", async () => {
    const clock = useFakeClock()
    const warn = vi.fn()
    const { handle, publish } = await resumedRun({}, { log: { warn } })

    // Nothing was published since the answer, and Hermes still reports itself
    // idle when the bounded re-read asks: no assistant turn ever ran.
    publish(nativeTurn("stored-session", 2).idle())

    // The verdict waits for the bounded re-read, not for the next Send.
    const settling = settledWithin(handle, 2_000)
    await clock.advance(2_000)
    await expect(settling).resolves.toBe("settled")
    const events = await collect(handle)
    expect(ofKind(events, TurnEventKind.TurnEnded)).toEqual([])
    expect(ofKind(events, TurnEventKind.TurnFailed)).toEqual([
      {
        kind: TurnEventKind.TurnFailed,
        code: "HGW_PROVIDER_RUN_FAILED",
        message: "Hermes could not complete this turn.",
      },
    ])
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ failureReason: "resumed-turn-not-started" }),
      "hermes.turn.failed"
    )
  })

  it("reports an answer to a request Hermes no longer holds open as expired", async () => {
    const { handle } = await resumedRun({
      respondInteractions: async () => [{ status: "expired" as const }],
    })

    const events = await collect(handle)
    expect(ofKind(events, TurnEventKind.TurnEnded)).toEqual([])
    expect(ofKind(events, TurnEventKind.TurnFailed)).toEqual([
      {
        kind: TurnEventKind.TurnFailed,
        code: "HGW_INTERACTION_EXPIRED",
        message: "This Hermes interaction is no longer pending.",
      },
    ])
  })

  it("names the cause of an answer Hermes could not be given", async () => {
    const warn = vi.fn()
    const { handle } = await resumedRun(
      {
        respondInteractions: async () => {
          throw new HermesInteractionPublicError("HGW_INTERACTION_NOT_FOUND")
        },
      },
      { log: { warn } }
    )

    const events = await collect(handle)
    expect(ofKind(events, TurnEventKind.TurnFailed)).toEqual([
      {
        kind: TurnEventKind.TurnFailed,
        code: "HGW_INTERACTION_FAILED",
        message: "Hermes could not apply this interaction response.",
      },
    ])
    expect(warn).toHaveBeenCalledWith(
      {
        publicCode: "HGW_INTERACTION_FAILED",
        failureReason: "HGW_INTERACTION_NOT_FOUND",
      },
      "hermes.turn.failed"
    )
  })

  it("keeps the run going while Hermes cannot take its answer yet", async () => {
    const { handle, publish } = await resumedRun({
      respondInteractions: async () => [{ status: "held" as const }],
    })
    const turn = nativeTurn("stored-session", 2)

    // The held answer reaches Hermes later, and its turn goes on.
    publish(turn.messageStart("continued"))
    publish(turn.delta("The first one is a bar chart."))
    publish(turn.complete("continued", "The first one is a bar chart."))
    publish(turn.idle())

    await expect(settledWithin(handle, 250)).resolves.toBe("settled")
    const events = await collect(handle)
    expect(ofKind(events, TurnEventKind.TurnFailed)).toEqual([])
    expect(ofKind(events, TurnEventKind.TurnEnded)).toEqual([
      { kind: TurnEventKind.TurnEnded, stopReason: StopReason.EndTurn },
    ])
  })

  it("terminalizes an uncertain acknowledgement without retrying or releasing admission", async () => {
    let submissions = 0
    const engine = new HermesTurnEngine(
      runtime({
        // Hermes keeps working on the turn it may have accepted.
        status: async () => (submissions === 0 ? "idle" : "working"),
        submit: async () => {
          submissions += 1
          return { acknowledgement: "uncertain" as const }
        },
      })
    )

    const handle = await engine.start(scope, input())

    await expect(collect(handle)).resolves.toEqual([
      { kind: TurnEventKind.TurnStarted },
      {
        kind: TurnEventKind.TurnFailed,
        message:
          "Hermes may have accepted this turn; reconcile before sending again.",
        code: "HGW_SEND_UNCERTAIN",
      },
    ])
    await expect(
      engine.start(scope, input({ turnId: "run-2" }))
    ).rejects.toThrow("already active")
    expect(submissions).toBe(1)
  })

  it.each([
    ["unknown", "HGW_PROVIDER_RUN_FAILED", "Hermes rejected this command."],
    [
      // A recognized slash command with attachments: the gateway explains why.
      "command-with-attachments",
      "HGW_COMMAND_WITH_ATTACHMENTS",
      "Slash commands cannot be sent with attachments.",
    ],
    [
      // A native command whose surface is elsewhere, such as the terminal.
      "command-unsupported",
      "HGW_COMMAND_UNSUPPORTED",
      "This command is not available here.",
    ],
  ] as const)(
    "terminalizes a definitive %s rejection without marking delivery uncertain",
    async (reason, code, message) => {
      const engine = new HermesTurnEngine(
        runtime({
          submit: async () => ({ acknowledgement: "rejected", reason }),
        })
      )

      const handle = await engine.start(scope, input())

      await expect(collect(handle)).resolves.toEqual([
        { kind: TurnEventKind.TurnStarted },
        { kind: TurnEventKind.TurnFailed, message, code },
      ])
      await expect(
        engine.start(scope, input({ turnId: "run-2" }))
      ).resolves.toBeDefined()
    }
  )

  it("returns a composer prefill from a synchronous native command", async () => {
    const engine = new HermesTurnEngine(
      runtime({
        submit: async () => ({
          acknowledgement: "accepted" as const,
          completion: {
            output: "Undid 1 turn.",
            composerPrefill: "Earlier question",
          },
        }),
      })
    )

    const events = await collect(await engine.start(scope, input()))

    expect(events).toContainEqual({
      kind: TurnEventKind.TurnEnded,
      composerPrefill: "Earlier question",
    })
    expect(events).toContainEqual({
      kind: TurnEventKind.MessageChunk,
      messageId: "aos-command:run-1",
      text: "Undid 1 turn.",
    })
  })

  it("normalizes reasoning and complete tool calls as turn events", async () => {
    const events = await streamedTurn((t) => [
      t.messageStart("message-42"),
      t.frame("reasoning.delta", { text: "Consider" }),
      t.toolStart("call-7", "delegate_task", { goal: "Inspect" }),
      t.toolComplete("call-7", "delegate_task", { ok: true }),
      t.delta("Done"),
      t.frame("message.complete", {}),
    ])

    expect(events).toEqual([
      { kind: TurnEventKind.TurnStarted },
      {
        kind: TurnEventKind.ThoughtChunk,
        messageId: "run-1:assistant-1-thought",
        text: "Consider",
      },
      {
        kind: TurnEventKind.ToolCallStarted,
        toolCallId: "call-7",
        title: "delegate_subagent",
        name: "delegate_subagent",
        toolKind: ToolKind.Other,
        parentMessageId: "run-1:assistant-1",
      },
      {
        kind: TurnEventKind.ToolCallInputChunk,
        toolCallId: "call-7",
        // A delegated subagent always carries a description, exactly as the
        // authoritative history projection records it.
        delta: '{"goal":"Inspect","description":"Inspect"}',
      },
      { kind: TurnEventKind.ToolCallInputEnded, toolCallId: "call-7" },
      {
        kind: TurnEventKind.ToolCallFinished,
        toolCallId: "call-7",
        output: '{"ok":true}',
        failed: false,
      },
      {
        kind: TurnEventKind.MessageChunk,
        messageId: "run-1:assistant-2",
        text: "Done",
      },
      { kind: TurnEventKind.TurnEnded, stopReason: StopReason.EndTurn },
    ])
  })

  it("streams authoritative Hermes Todos as one PLAN snapshot followed by deltas", async () => {
    const events = await streamedTurn((t) => [
      t.messageStart("message-plan"),
      t.toolStart("todo-1", "todo_list"),
      t.toolComplete("todo-1", "todo_list", {
        todos: [{ id: "ship", content: "Ship", status: "in_progress" }],
      }),
      t.toolStart("todo-2", "todo_list"),
      t.toolComplete("todo-2", "todo_list", {
        todos: [{ id: "ship", content: "Ship", status: "completed" }],
      }),
      t.frame("message.complete", {}),
    ])
    const activities = ofKind(events, TurnEventKind.PlanUpdated)

    expect(activities).toEqual([
      {
        kind: TurnEventKind.PlanUpdated,
        todos: [{ id: "ship", label: "Ship", status: "active" }],
      },
      {
        kind: TurnEventKind.PlanUpdated,
        todos: [{ id: "ship", label: "Ship", status: "completed" }],
      },
    ])
  })

  it("settles a tool before the run when Hermes loses its completion event", async () => {
    const attachment = observation()
    const publish = (event: unknown) =>
      attachment.publish("stored-session", event)
    const engine = new HermesTurnEngine(
      runtime({
        subscribe: attachment.subscribe,
        submit: async () => {
          const t = nativeTurn("stored-session", 1)
          publish(t.messageStart("message-42"))
          publish(
            t.toolStart("call-lost-complete", "search", { query: "evidence" })
          )
          publish(t.frame("message.complete", {}))
          return accepted
        },
      })
    )

    const events = await collect(await engine.start(scope, input()))

    expect(events.slice(-2)).toEqual([
      {
        kind: TurnEventKind.ToolCallFinished,
        toolCallId: "call-lost-complete",
        output: '{"status":"completed"}',
        failed: false,
      },
      { kind: TurnEventKind.TurnEnded, stopReason: StopReason.EndTurn },
    ])
    await expect(
      engine.start(scope, input({ turnId: "run-after-tool-recovery" }))
    ).resolves.toBeDefined()
  })

  it("settles a running call's arguments from tool.start, before its result", async () => {
    const command = "for i in 1 2 3; do echo $i; sleep 1; done"
    const events = await streamedTurn((t) => [
      t.messageStart("message-42"),
      t.toolStart("call-run", "terminal", { command }),
      t.frame("tool.complete", {
        tool_id: "call-run",
        name: "terminal",
        args: { command },
        result: { output: "1\n2\n3", exit_code: 0, error: null },
      }),
      t.frame("message.complete", {}),
    ])
    const kinds = events.map((event) => (event as { kind?: unknown }).kind)
    const ended = kinds.indexOf(TurnEventKind.ToolCallInputEnded)

    expect(events.slice(ended - 1, ended + 1)).toEqual([
      {
        kind: TurnEventKind.ToolCallInputChunk,
        toolCallId: "call-run",
        delta: JSON.stringify({ command }),
      },
      { kind: TurnEventKind.ToolCallInputEnded, toolCallId: "call-run" },
    ])
    expect(ended).toBeLessThan(kinds.indexOf(TurnEventKind.ToolCallFinished))
    expect(
      kinds.filter((kind) => kind === TurnEventKind.ToolCallInputEnded)
    ).toHaveLength(1)
  })

  it("keeps Stop pending until Hermes authoritatively reports idle", async () => {
    let interrupted = 0
    const engine = new HermesTurnEngine(
      runtime({
        interrupt: async () => {
          interrupted += 1
          return "interrupted" as const
        },
        status: async () => "idle",
      })
    )
    const handle = await engine.start(scope, input())

    await expect(handle.stop()).resolves.toBe("idle")
    await expect(collect(handle)).resolves.toEqual([
      { kind: TurnEventKind.TurnStarted },
      { kind: TurnEventKind.TurnEnded, stopReason: StopReason.Cancelled },
    ])
    await expect(
      engine.start(scope, input({ turnId: "run-2" }))
    ).resolves.toBeDefined()
    expect(interrupted).toBe(1)
  })

  it("settles a stopping run only when a later native idle event arrives", async () => {
    let interrupted = false
    const { engine, publish } = liveEngine({
      interrupt: async () => {
        interrupted = true
        return "interrupted" as const
      },
      status: async () => (interrupted ? "working" : "idle"),
    })
    const handle = await engine.start(scope, input())

    await expect(handle.stop()).resolves.toBe("stopping")
    publish(nativeTurn("stored-session", 1).idle())

    await expect(collect(handle)).resolves.toEqual([
      { kind: TurnEventKind.TurnStarted },
      { kind: TurnEventKind.TurnEnded, stopReason: StopReason.Cancelled },
    ])
  })

  it("rechecks an acknowledged Stop without interrupting Hermes twice", async () => {
    let interrupted = 0
    let statusChecks = 0
    const engine = new HermesTurnEngine(
      runtime({
        interrupt: async () => {
          interrupted += 1
          return "interrupted" as const
        },
        status: async () =>
          interrupted === 0 || ++statusChecks > 1 ? "idle" : "working",
      })
    )
    const handle = await engine.start(scope, input())

    await expect(handle.stop()).resolves.toBe("stopping")
    await expect(handle.stop()).resolves.toBe("idle")
    expect(interrupted).toBe(1)
  })

  it("keeps the turn open after an advisory native error while Hermes is running", async () => {
    const log = { warn: vi.fn() }
    // The gate, then the one status read the advisory `error` frame triggers.
    const { engine, status, publish } = settlement(
      ["idle", "working"],
      {},
      {
        log,
      }
    )
    const handle = await engine.start(scope, input())
    const turn = nativeTurn("stored-session", 1)
    publish(turn.messageStart("message-42"))
    publish(turn.error("Could not switch model"))
    // Hermes answers the reconciling read before the turn continues.
    await new Promise((resolve) => setTimeout(resolve, 0))
    publish(turn.toolComplete("recovery-tool", "inspect", { success: true }))
    publish(turn.complete("message-42", "Recovered response"))
    publish(turn.idle())

    const events = await collect(handle)

    expect(status).toHaveBeenCalledTimes(2)
    expect(events).not.toContainEqual(
      expect.objectContaining({ kind: TurnEventKind.TurnFailed })
    )
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: TurnEventKind.ToolCallFinished,
        toolCallId: "recovery-tool",
      })
    )
    expect(events).toContainEqual({
      kind: TurnEventKind.MessageChunk,
      messageId: "run-1:assistant-2",
      text: "Recovered response",
    })
    expect(events.at(-1)).toMatchObject({ kind: TurnEventKind.TurnEnded })
    expect(log.warn.mock.calls).toEqual([
      [
        expect.objectContaining({ verdict: "advisory", status: "working" }),
        "hermes.turn.native_error",
      ],
    ])
  })

  it("logs the native cause of the error frame that settled the turn", async () => {
    const log = { warn: vi.fn() }
    // The gate, then the advisory read that finds Hermes still working, then the
    // terminal one that finds it idle.
    const { engine, publish } = settlement(
      ["idle", "working", "idle"],
      {},
      { log }
    )
    const handle = await engine.start(scope, input())
    const turn = nativeTurn("stored-session", 1)
    publish(turn.messageStart("message-7"))
    publish(turn.error("advisory model switch rejected"))
    await new Promise((resolve) => setTimeout(resolve, 0))
    publish(turn.error("terminal provider crash"))

    const events = await collect(handle)
    expect(events.at(-1)).toEqual({
      kind: TurnEventKind.TurnFailed,
      message: "Hermes could not complete this turn.\nterminal provider crash",
      code: "HGW_PROVIDER_RUN_FAILED",
    })
    expect(
      log.warn.mock.calls.filter(([, event]) => event === "hermes.turn.failed")
    ).toEqual([
      [
        expect.objectContaining({ nativeMessage: "terminal provider crash" }),
        "hermes.turn.failed",
      ],
    ])
  })

  it("terminalizes a confirmed idle native failure with its bounded cause", async () => {
    const events = streamedTurn(
      (t) => [
        t.messageStart("message-42"),
        t.error("provider stream closed before the first token"),
      ],
      { status: async () => "idle" }
    )

    await expect(events).resolves.toEqual([
      { kind: TurnEventKind.TurnStarted },
      {
        kind: TurnEventKind.TurnFailed,
        message:
          "Hermes could not complete this turn.\nprovider stream closed before the first token",
        code: "HGW_PROVIDER_RUN_FAILED",
      },
    ])
  })

  it("requires authoritative reconciliation when a replayed ring is truncated", async () => {
    let submissions = 0
    const engine = new HermesTurnEngine(
      runtime({
        replay: async () => ({
          epoch: "epoch-1",
          lastSeen: 24,
          truncated: true,
          events: [],
        }),
        submit: async () => {
          submissions += 1
          return accepted
        },
      })
    )

    const handle = await engine.recover(scope, {
      sessionId: scope.sessionId,
      turnId: "run-1",
      position: hermesRecoveryToken.mint({ epoch: "epoch-1", lastSeen: 20 }),
    })

    await expect(collect(handle)).resolves.toEqual([
      { kind: TurnEventKind.TurnStarted },
      {
        kind: TurnEventKind.TurnFailed,
        message:
          "Hermes history must be reconciled before this turn can continue.",
        code: "HGW_RESET_REQUIRED",
      },
    ])
    expect(submissions).toBe(0)
  })

  it("starts a new run without downloading Hermes retained replay", async () => {
    const attachment = observation()
    const publish = (event: unknown) =>
      attachment.publish("stored-session", event)
    const engine = new HermesTurnEngine(
      runtime({
        subscribe: attachment.subscribe,
        cursor: async () => ({ epoch: "epoch-1", latestSeq: 328 }),
        replay: async () => {
          throw new Error("retained replay exceeds the transport limit")
        },
        submit: async () => {
          const t = nativeTurn("stored-session", 329)
          publish(t.messageStart("message-43"))
          publish(t.delta("Current"))
          publish(
            t.frame("message.complete", { text: "Current", status: "complete" })
          )
          return accepted
        },
      })
    )

    await expect(collect(await engine.start(scope, input()))).resolves.toEqual([
      { kind: TurnEventKind.TurnStarted },
      {
        kind: TurnEventKind.MessageChunk,
        messageId: "run-1:assistant-1",
        text: "Current",
      },
      { kind: TurnEventKind.TurnEnded, stopReason: StopReason.EndTurn },
    ])
  })

  it("requires reconciliation when replayed recovery ordering is ambiguous", async () => {
    let submissions = 0
    const engine = new HermesTurnEngine(
      runtime({
        replay: async () => ({
          epoch: "epoch-1",
          lastSeen: 2,
          events: [
            nativeTurn("stored-session", 2).delta("later"),
            nativeTurn("stored-session", 1).delta("earlier"),
          ],
        }),
        submit: async () => {
          submissions += 1
          return accepted
        },
      })
    )

    const events = await collect(
      await engine.recover(scope, {
        sessionId: scope.sessionId,
        turnId: "run-1",
        position: hermesRecoveryToken.mint({ epoch: "epoch-1", lastSeen: 0 }),
      })
    )

    expect(events.at(-1)).toEqual({
      kind: TurnEventKind.TurnFailed,
      message:
        "Hermes history must be reconciled before this turn can continue.",
      code: "HGW_RESET_REQUIRED",
    })
    expect(submissions).toBe(0)
  })

  it("replays missed events from the same Hermes epoch before buffered live events", async () => {
    const attachment = observation()
    const publish = (event: unknown) =>
      attachment.publish("stored-session", event)
    const engine = new HermesTurnEngine(
      runtime({
        subscribe: attachment.subscribe,
        replay: async (_scope: HermesTurnScope, after: number) => {
          expect(after).toBe(10)
          const t = nativeTurn("stored-session", 11)
          const missed = [t.messageStart("message-42"), t.delta("Recovered")]
          publish(t.frame("message.complete", {}))
          return { epoch: "epoch-1", lastSeen: 12, events: missed }
        },
      })
    )

    const handle = await engine.recover(scope, {
      sessionId: scope.sessionId,
      turnId: "run-1",
      position: hermesRecoveryToken.mint({ epoch: "epoch-1", lastSeen: 10 }),
    })

    await expect(collect(handle)).resolves.toEqual([
      { kind: TurnEventKind.TurnStarted },
      {
        kind: TurnEventKind.MessageChunk,
        messageId: "run-1:assistant-1",
        text: "Recovered",
      },
      { kind: TurnEventKind.TurnEnded, stopReason: StopReason.EndTurn },
    ])
  })

  // A gateway restart left the turn running past one finished response: the
  // run resumes at its next one, named as history names it.
  it("numbers a turn recovered midway after a finished response as history does", async () => {
    const attachment = observation()
    const stored = [
      { id: 1, role: "user", content: "Read it", platform_message_id: "adm-9" },
      {
        id: 2,
        role: "assistant",
        content: "",
        finish_reason: "tool_calls",
        tool_calls: [
          {
            id: "c1",
            type: "function",
            function: { name: "read_file", arguments: "{}" },
          },
        ],
      },
      { id: 3, role: "tool", tool_call_id: "c1", content: "three names" },
    ]
    const engine = new HermesTurnEngine(
      runtime({
        subscribe: attachment.subscribe,
        resume: async () => ({ running: true, admission: "adm-9" }),
        storedResponses: async (_scope, admissionId) =>
          admissionId === "adm-9" ? 1 : 0,
        replay: async () => {
          const t = nativeTurn("stored-session", 11)
          const missed = [
            { ...t.delta("The notes name three."), admission_id: "adm-9" },
          ]
          attachment.publish("stored-session", {
            ...t.frame("message.complete", {}),
            admission_id: "adm-9",
          })
          return { epoch: "epoch-1", lastSeen: 11, events: missed }
        },
      })
    )

    const handle = await engine.recover(scope, {
      sessionId: scope.sessionId,
      turnId: "run-1",
      position: hermesRecoveryToken.mint({ epoch: "epoch-1", lastSeen: 10 }),
    })

    const [, , reply] = projectHermesHistory([
      ...stored,
      {
        id: 4,
        role: "assistant",
        content: "The notes name three.",
        finish_reason: "stop",
      },
    ])
    expect(reply?.id).toBe(`${hermesAdmissionMessageId("adm-9")}-2`)
    expect(
      (await collect(handle)).filter(
        (event) => event.kind === TurnEventKind.MessageChunk
      )
    ).toEqual([
      {
        kind: TurnEventKind.MessageChunk,
        messageId: reply?.id,
        text: "The notes name three.",
      },
    ])
  })

  it("drops oversized native stream deltas at the provider boundary", async () => {
    const events = streamedTurn((t) => [
      t.messageStart("message-42"),
      t.delta("x".repeat(1_048_577)),
      t.frame("message.complete", {}),
    ])

    await expect(events).resolves.toEqual([
      { kind: TurnEventKind.TurnStarted },
      { kind: TurnEventKind.TurnEnded, stopReason: StopReason.EndTurn },
    ])
  })

  it("rejects an oversized user turn before opening a native Session", async () => {
    const engine = new HermesTurnEngine(runtime())

    await expect(
      engine.start(scope, input({ prompt: "x".repeat(1_048_577) }))
    ).rejects.toThrow("user turn is too large")
  })

  it("admits at most one concurrent run for an Agent and Session scope", async () => {
    let releaseResume: (() => void) | undefined
    const resumeGate = new Promise<void>((resolve) => {
      releaseResume = resolve
    })
    const engine = new HermesTurnEngine(
      runtime({
        resume: async () => {
          await resumeGate
          return { liveSessionId: "stored-session", running: false }
        },
      })
    )

    const first = engine.start(scope, input())
    const second = engine.start(scope, input({ turnId: "run-2" }))
    releaseResume?.()

    await expect(first).resolves.toBeDefined()
    await expect(second).rejects.toThrow("already active")
  })

  it("releases admission when native setup fails before the run is attached", async () => {
    let attempts = 0
    const engine = new HermesTurnEngine(
      runtime({
        resume: async () => {
          attempts += 1
          if (attempts === 1) throw new Error("temporary outage")
          return { liveSessionId: "stored-session", running: false }
        },
      })
    )

    await expect(engine.start(scope, input())).rejects.toMatchObject({
      code: "HGW_PROVIDER_UNAVAILABLE",
      message: "Hermes is temporarily unavailable.",
    })
    await expect(
      engine.start(scope, input({ turnId: "run-2" }))
    ).resolves.toBeDefined()
  })

  it("reports a native connection interruption without stopping the Hermes run", async () => {
    let interrupts = 0
    let submitted = false
    const { engine, attachment } = liveEngine({
      // The interrupted run is still Hermes' current turn.
      status: async () => (submitted ? "working" : "idle"),
      submit: async () => {
        submitted = true
        return accepted
      },
      interrupt: async () => {
        interrupts += 1
        return "interrupted" as const
      },
    })
    const handle = await engine.start(scope, input())

    attachment.signal("stored-session", {
      kind: "lost",
      reason: "disconnected",
    })

    await expect(collect(handle)).resolves.toEqual([
      { kind: TurnEventKind.TurnStarted },
      {
        kind: TurnEventKind.TurnFailed,
        message:
          "The Hermes connection was interrupted; reconnect to reconcile this turn.",
        code: "HGW_CONNECTION_INTERRUPTED",
      },
    ])
    await expect(
      engine.start(scope, input({ turnId: "run-2" }))
    ).rejects.toThrow("already active")
    expect(interrupts).toBe(0)
  })

  it("exposes only the server-side epoch and sequence needed to seal a reconnect cursor", async () => {
    const { engine, publish } = liveEngine({
      cursor: async () => ({ epoch: "epoch-7", latestSeq: 40 }),
    })
    const handle = await engine.start(scope, input())
    publish(nativeTurn("stored-session", 41).messageStart("message-42"))

    expect(hermesRecoveryToken.read(handle.recoveryPosition())).toEqual({
      epoch: "epoch-7",
      lastSeen: 41,
    })
  })

  // The turn a restart left running is the admission its frames name, so it
  // streams under the ids history gives its rows, once, and never under one of
  // the run's own making. Hermes' own automation turns name a structured one.
  it.each([
    ["a sent prompt's admission", "4f1c2d"],
    ["an automation's admission", '["async_delegation","deleg_1",""]'],
  ])(
    "reconstructs an active run after a gateway restart under %s, as history numbers it",
    async (_case, admissionId) => {
      const t = nativeTurn("stored-session", 1)
      const own = <T extends object>(frame: T) => ({
        ...frame,
        admission_id: admissionId,
        execution_generation: 3,
      })
      let submissions = 0
      const { engine, attachment } = liveEngine({
        status: async () => "working",
        replay: async (_scope, after) => {
          expect(after).toBe(0)
          return {
            epoch: "epoch-after-restart",
            lastSeen: 2,
            events: [
              own(t.messageStart("message-42")),
              own(t.delta("Recovered")),
            ],
          }
        },
        submit: async () => {
          submissions += 1
          return accepted
        },
      })

      const resumed = await engine.recover(scope, {
        sessionId: scope.sessionId,
        turnId: "restored-run",
      })
      attachment.publish("stored-session", own(t.frame("message.complete", {})))

      const events = await collect(resumed)
      const [, answer] = projectHermesHistory([
        {
          id: 1,
          role: "user",
          content: "Count to three",
          platform_message_id: admissionId,
        },
        {
          id: 2,
          role: "assistant",
          content: "Recovered",
          finish_reason: "stop",
        },
      ])
      expect(answer?.id).toMatch(/^hermes-admission-[A-Za-z0-9_-]+-1$/u)
      expect(events).toEqual([
        { kind: TurnEventKind.TurnStarted },
        {
          kind: TurnEventKind.MessageChunk,
          messageId: answer?.id,
          text: "Recovered",
        },
        expect.objectContaining({
          kind: TurnEventKind.TurnEnded,
          stopReason: StopReason.EndTurn,
        }),
      ])
      expect(submissions).toBe(0)
    }
  )

  it("completes a known tool when Hermes omits its repeated name", async () => {
    const events = await streamedTurn((t) => [
      t.messageStart("message-42"),
      t.toolStart("call-7", "read_file", { path: "report.txt" }),
      t.frame("tool.complete", { tool_id: "call-7", result: "contents" }),
      t.frame("message.complete", {}),
    ])

    expect(events).toContainEqual({
      kind: TurnEventKind.ToolCallFinished,
      toolCallId: "call-7",
      output: '"contents"',
      failed: false,
    })
  })

  // The credentials middleware masks them for every runtime; the adapter only
  // keeps what an operator reads and drops what a provider keeps to itself.
  it("projects inspectable tool data with its paths and URLs, dropping provider metadata", async () => {
    const events = await streamedTurn((t) => [
      t.messageStart("message-42"),
      t.frame("tool.complete", {
        tool_id: "call-7",
        name: "search",
        args: {
          pattern:
            "(/srv/private/a),../relative/b,~/home/c,C:\\Users\\private\\d,\\\\server\\share\\e",
          path: "/srv/private/workspace",
          native_metadata: { live_session_id: "stored-session" },
        },
        result: {
          status: "ok",
          sourceUrl: "https://provider.invalid/private",
          filesystem_path: "/srv/private/result.txt",
        },
      }),
      t.frame("message.complete", {}),
    ])

    expect(events).toContainEqual({
      kind: TurnEventKind.ToolCallInputChunk,
      toolCallId: "call-7",
      delta: JSON.stringify({
        pattern:
          "(/srv/private/a),../relative/b,~/home/c,C:\\Users\\private\\d,\\\\server\\share\\e",
        path: "/srv/private/workspace",
      }),
    })
    expect(events).toContainEqual({
      kind: TurnEventKind.ToolCallFinished,
      toolCallId: "call-7",
      output: JSON.stringify({
        status: "ok",
        sourceUrl: "https://provider.invalid/private",
        filesystem_path: "/srv/private/result.txt",
      }),
      failed: false,
    })
    expect(JSON.stringify(events)).not.toContain("stored-session")
  })

  it("bounds multibyte and deeply nested tool output", async () => {
    const events = await streamedTurn((t) => [
      t.messageStart("message-42"),
      t.frame("tool.complete", {
        tool_id: "call-7",
        name: "search",
        args: { query: "🙂".repeat(10_000) },
        result: {
          results: [{ a: { b: { c: { d: { e: { f: { g: "hidden" } } } } } } }],
        },
      }),
      t.frame("message.complete", {}),
    ])
    const args = events.find(
      (event) => event.kind === TurnEventKind.ToolCallInputChunk
    )
    const result = events.find(
      (event) => event.kind === TurnEventKind.ToolCallFinished
    )

    expect(args?.kind).toBe(TurnEventKind.ToolCallInputChunk)
    if (args?.kind !== TurnEventKind.ToolCallInputChunk)
      throw new Error("missing args")
    expect(args.delta).toContain("[Truncated]")
    expect(args.delta).not.toContain("\\ud83d")
    expect(result).toMatchObject({
      output: expect.stringContaining("[Truncated]"),
    })
  })

  it("treats a failed message completion as a turn error with its cause", async () => {
    const events = streamedTurn((t) => [
      t.frame("message.complete", {
        status: "error",
        error: "provider rejected the request",
      }),
      t.idle(),
    ])

    await expect(events).resolves.toEqual([
      { kind: TurnEventKind.TurnStarted },
      {
        kind: TurnEventKind.TurnFailed,
        message:
          "Hermes could not complete this turn.\nprovider rejected the request",
        code: "HGW_PROVIDER_RUN_FAILED",
      },
    ])
  })

  it("keeps Hermes partial output visible when message completion fails", async () => {
    const events = streamedTurn((t) => [
      t.frame("message.complete", {
        message_id: "partial-reply",
        text: "The completed response retained by Hermes",
        status: "error",
        error: "provider rejected the request",
        partial: true,
        recoverable: true,
      }),
      t.idle(),
    ])

    await expect(events).resolves.toEqual([
      { kind: TurnEventKind.TurnStarted },
      {
        kind: TurnEventKind.MessageChunk,
        messageId: "run-1:assistant-1",
        text: "The completed response retained by Hermes",
      },
      {
        kind: TurnEventKind.TurnFailed,
        message:
          "Hermes could not complete this turn.\nprovider rejected the request",
        code: "HGW_PROVIDER_RUN_FAILED",
      },
    ])
  })

  it("appends Hermes terminal output after a streamed partial failure", async () => {
    const events = streamedTurn((t) => [
      t.messageStart("partial-reply"),
      t.delta("Retained while streaming"),
      t.frame("message.complete", {
        message_id: "partial-reply",
        text: "Retained while streaming and at completion",
        status: "error",
        error: "provider rejected the request",
        partial: true,
      }),
      t.idle(),
    ])

    await expect(events).resolves.toEqual([
      { kind: TurnEventKind.TurnStarted },
      {
        kind: TurnEventKind.MessageChunk,
        messageId: "run-1:assistant-1",
        text: "Retained while streaming",
      },
      {
        kind: TurnEventKind.MessageChunk,
        messageId: "run-1:assistant-1",
        text: " and at completion",
      },
      {
        kind: TurnEventKind.TurnFailed,
        message:
          "Hermes could not complete this turn.\nprovider rejected the request",
        code: "HGW_PROVIDER_RUN_FAILED",
      },
    ])
  })

  it("keeps the turn open across a failed tool, interim text, and recovered tools", async () => {
    const events = await streamedTurn((t) => [
      t.messageStart("failed-attempt"),
      t.frame("tool.complete", {
        tool_id: "failed-tool",
        name: "use_skill",
        args: { name: "missing" },
        result: { success: false, error: "Skill not found" },
        is_error: true,
      }),
      t.interim("The first call failed. I will split the work.", false),
      t.frame("tool.complete", {
        tool_id: "recovery-tool-1",
        name: "web_extract",
        args: { url: "https://example.com" },
        result: { success: true },
      }),
      t.frame("tool.complete", {
        tool_id: "recovery-tool-2",
        name: "execute_code",
        args: { code: "return true" },
        result: { success: true },
      }),
      t.frame("message.complete", {
        text: "Recovered after splitting the work.",
        status: "complete",
      }),
    ])

    expect(
      events.filter((event) => event.kind === TurnEventKind.ToolCallFinished)
    ).toHaveLength(3)
    expect(events).not.toContainEqual(
      expect.objectContaining({ kind: TurnEventKind.TurnFailed })
    )
    const failedTool = events.findIndex(
      (event) =>
        event.kind === TurnEventKind.ToolCallFinished &&
        event.toolCallId === "failed-tool"
    )
    const interim = events.findIndex(
      (event) =>
        event.kind === TurnEventKind.MessageChunk &&
        event.text === "The first call failed. I will split the work."
    )
    const recoveredTool = events.findIndex(
      (event) =>
        event.kind === TurnEventKind.ToolCallStarted &&
        event.toolCallId === "recovery-tool-1"
    )
    const finalText = events.findIndex(
      (event) =>
        event.kind === TurnEventKind.MessageChunk &&
        event.text === "Recovered after splitting the work."
    )
    const finished = events.findIndex(
      (event) => event.kind === TurnEventKind.TurnEnded
    )

    expect(failedTool).toBeGreaterThan(-1)
    expect(interim).toBeGreaterThan(failedTool)
    expect(recoveredTool).toBeGreaterThan(interim)
    expect(finalText).toBeGreaterThan(recoveredTool)
    expect(finished).toBeGreaterThan(finalText)
    expect(events.at(-1)).toMatchObject({ kind: TurnEventKind.TurnEnded })
    expect(
      events.filter((event) => event.kind === TurnEventKind.TurnEnded)
    ).toHaveLength(1)
  })

  it("seals already-streamed interim text without duplicating it", async () => {
    const events = await streamedTurn((t) => [
      t.messageStart("reply"),
      t.delta("Checking the next boundary."),
      t.interim("Checking the next boundary.", true),
      t.frame("tool.complete", {
        tool_id: "tool-after-interim",
        name: "verify",
        args: {},
        result: { success: true },
      }),
      t.frame("message.complete", { text: "Final answer", status: "complete" }),
    ])
    expect(
      events.filter((event) => event.kind === TurnEventKind.MessageChunk)
    ).toEqual([
      {
        kind: TurnEventKind.MessageChunk,
        messageId: "run-1:assistant-1",
        text: "Checking the next boundary.",
      },
      {
        kind: TurnEventKind.MessageChunk,
        messageId: "run-1:assistant-2",
        text: "Final answer",
      },
    ])
    expect(
      events.findIndex(
        (event) =>
          event.kind === TurnEventKind.MessageChunk &&
          event.text === "Checking the next boundary."
      )
    ).toBeLessThan(
      events.findIndex(
        (event) =>
          event.kind === TurnEventKind.ToolCallStarted &&
          event.toolCallId === "tool-after-interim"
      )
    )
  })

  it("rejects unstaged multimodal content instead of silently dropping it", async () => {
    const engine = new HermesTurnEngine(runtime())

    // The turn input schema admits text parts only, so the engine refuses the
    // turn before any native submission: staged media arrives as text instead.
    await expect(
      engine.start(scope, {
        ...input(),
        prompt: [
          { type: "text", text: "Look" },
          {
            type: "image",
            source: {
              type: "data",
              mimeType: "image/png",
              value: "aGVsbG8=",
            },
          },
        ],
      })
    ).rejects.toThrow()
  })

  it("refuses a prompt, unsent, while Hermes authoritatively reports the Session busy", async () => {
    let submissions = 0
    const engine = new HermesTurnEngine(
      runtime({
        status: async () => "working",
        submit: async () => {
          submissions += 1
          return accepted
        },
      })
    )

    await expect(engine.start(scope, input())).rejects.toBeInstanceOf(
      ServerTurnConflictError
    )
    expect(submissions).toBe(0)
  })

  it("submits the authorized turn while Hermes reports the Session starting or absent", async () => {
    // Only `working` and `waiting` are authoritatively busy: a Session that is
    // still building its Agent, or that Hermes has not materialized yet, still
    // accepts the turn.
    for (const status of ["starting", "absent"] as const) {
      const prompts: string[] = []
      const engine = new HermesTurnEngine(
        runtime({
          status: async () => status,
          submit: async (prompt) => {
            prompts.push(prompt.text)
            return accepted
          },
        })
      )

      const handle = await engine.start(scope, input())

      expect(prompts).toEqual(["Hello Hermes"])
      expect(hermesRecoveryToken.read(handle.recoveryPosition())).toEqual({
        epoch: "epoch-1",
        lastSeen: 0,
      })
    }
  })

  it("discovers and reattaches a running Hermes Session after gateway restart", async () => {
    let observations = 0
    const engine = new HermesTurnEngine(
      runtime({
        inspectExecution: async () => ({
          running: true,
          status: "running" as const,
        }),
        status: async () => "working",
        subscribe: async () => {
          observations += 1
          return () => undefined
        },
      })
    )

    const discovered = await engine.discover(scope, "recovered-run")

    expect(discovered?.state).toBe("running")
    expect(observations).toBe(1)
  })

  it("discovers a pending Hermes interaction as a pending request", async () => {
    const interrupt = {
      requestId: "question-1",
      kind: PendingRequestKind.Elicitation,
      message: "Choose",
      responseSchema: { type: "string", enum: ["yes", "no"] },
    }
    const engine = new HermesTurnEngine(
      runtime({
        inspectExecution: async () => ({
          running: false,
          status: "waiting-for-input" as const,
          requests: [interrupt],
        }),
      })
    )

    const discovered = await engine.discover(scope, "recovered-question")

    expect(discovered?.state).toBe("waiting-for-input")
    expect(discovered?.requests).toEqual([interrupt])
    // A restored wait was never streamed, so it names no position: a fabricated
    // one would force the next recovery to reset.
    expect(discovered?.handle.recoveryPosition()).toBeUndefined()
    await expect(collect(discovered!.handle)).resolves.toEqual([
      { kind: TurnEventKind.TurnStarted },
      { kind: TurnEventKind.TurnRequiresAction, requests: [interrupt] },
    ])
  })

  /** A discovered turn Hermes holds `waiting` on a question it asked AOS. */
  function waitingOnQuestion(
    overrides: Partial<HermesTurnNative> = {},
    options: { lostInteractionGraceMs?: number } = {}
  ) {
    const ring = nativeTurn("stored-session", 1)
    const retained = [
      ring.messageStart("question-turn"),
      ring.delta("Before I continue, I need one answer."),
      ring.toolStart("clarify-1", "clarify", { question: "Which branch?" }),
    ]
    const native: { status: HermesNativeStatus } = { status: "waiting" }
    const interrupted: string[] = []
    const submitted: string[] = []
    const questions = pendingRequests()
    const engine = new HermesTurnEngine(
      runtime({
        inspectExecution: async () => ({ running: true, status: "running" }),
        replay: async () => ({
          epoch: "epoch-1",
          lastSeen: 3,
          events: retained,
        }),
        cursor: async () => ({ epoch: "epoch-1", latestSeq: 3 }),
        status: async () => native.status,
        interrupt: async ({ providerSessionId }) => {
          interrupted.push(providerSessionId)
          native.status = "idle"
          return "interrupted"
        },
        submit: async (prompt) => {
          submitted.push(prompt.text)
          return accepted
        },
        subscribePendingRequests: questions.subscribePendingRequests,
        ...overrides,
      }),
      options
    )
    return { engine, interrupted, submitted, questions }
  }

  it("reports a question Hermes no longer re-delivers and keeps the turn stoppable", async () => {
    vi.useFakeTimers()
    try {
      const { engine, interrupted, submitted } = waitingOnQuestion()
      const discovered = await engine.discover(scope, "recovered-run")
      expect(discovered?.state).toBe("running")
      const events: unknown[] = []
      const reading = (async () => {
        for await (const event of discovered!.handle.events) events.push(event)
      })()

      await vi.advanceTimersByTimeAsync(2_000)
      expect(ofKind(events, TurnEventKind.TurnFailed)).toEqual([
        {
          kind: TurnEventKind.TurnFailed,
          code: "HGW_INTERACTION_LOST",
          message:
            "This Session is waiting on a question that can no longer be answered here. Stop the turn to continue.",
          awaitingStop: true,
        },
      ])
      expect(ofKind(events, TurnEventKind.TurnEnded)).toEqual([])

      await expect(discovered!.handle.stop()).resolves.toBe("idle")
      await reading
      expect(interrupted).toEqual(["stored-session"])
      expect(events.at(-1)).toMatchObject({ kind: TurnEventKind.TurnEnded })

      // Stop settled the native turn, so the Session takes the next prompt.
      await engine.start(scope, input({ turnId: "run-2" }))
      expect(submitted).toEqual(["Hello Hermes"])
    } finally {
      vi.useRealTimers()
    }
  })

  it("waits for an answer still on its way before calling the question lost", async () => {
    vi.useFakeTimers()
    try {
      let answering = true
      const { engine } = waitingOnQuestion({ answering: () => answering })
      const discovered = await engine.discover(scope, "recovered-run")
      const events: unknown[] = []
      const reading = (async () => {
        for await (const event of discovered!.handle.events) events.push(event)
      })()

      // An answer of this gateway's own is what Hermes still waits for.
      await vi.advanceTimersByTimeAsync(4_000)
      expect(ofKind(events, TurnEventKind.TurnFailed)).toEqual([])

      // Nothing is on its way any more, so no one here can answer it.
      answering = false
      await vi.advanceTimersByTimeAsync(2_000)
      expect(ofKind(events, TurnEventKind.TurnFailed)).toMatchObject([
        { code: "HGW_INTERACTION_LOST", awaitingStop: true },
      ])

      await discovered!.handle.stop()
      await reading
    } finally {
      vi.useRealTimers()
    }
  })

  it("reports no lost question when Hermes re-delivers it within the grace", async () => {
    vi.useFakeTimers()
    try {
      const { engine, questions } = waitingOnQuestion()
      const discovered = await engine.discover(scope, "recovered-run")
      const reading = collectToWait(discovered!.handle)
      const question = {
        requestId: "question-1",
        kind: PendingRequestKind.Elicitation,
        message: "Which branch?",
        responseSchema: { type: "string" },
      }

      await vi.advanceTimersByTimeAsync(1_000)
      questions.raise(question)
      await vi.advanceTimersByTimeAsync(2_000)
      const events = await reading

      expect(ofKind(events, TurnEventKind.TurnFailed)).toEqual([])
      expect(events.at(-1)).toEqual({
        kind: TurnEventKind.TurnRequiresAction,
        requests: [question],
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it("reports no lost question for a discovered turn Hermes is still working on", async () => {
    vi.useFakeTimers()
    try {
      const { engine } = waitingOnQuestion({ status: async () => "working" })
      const discovered = await engine.discover(scope, "recovered-run")
      const events: unknown[] = []
      void (async () => {
        for await (const event of discovered!.handle.events) events.push(event)
      })()

      await vi.advanceTimersByTimeAsync(2_000)

      expect(ofKind(events, TurnEventKind.TurnFailed)).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  it("classifies a changed Hermes replay epoch as reset-required", async () => {
    const engine = new HermesTurnEngine(
      runtime({
        replay: async () => ({
          epoch: "epoch-2",
          lastSeen: 11,
          events: [],
        }),
      })
    )

    const handle = await engine.recover(scope, {
      sessionId: scope.sessionId,
      turnId: "run-1",
      position: hermesRecoveryToken.mint({ epoch: "epoch-1", lastSeen: 10 }),
    })

    await expect(collect(handle)).resolves.toEqual([
      { kind: TurnEventKind.TurnStarted },
      {
        kind: TurnEventKind.TurnFailed,
        message:
          "Hermes history must be reconciled before this turn can continue.",
        code: "HGW_RESET_REQUIRED",
      },
    ])
  })

  it("ignores malformed, cross-Session, and duplicate native events", async () => {
    const cursors: number[] = []
    const turn = nativeTurn("stored-session", 1)
    const start = turn.messageStart("message-42")
    const delta = turn.delta("Hello")
    const unreadableText = turn.frame("message.delta", {
      text: { native: "payload" },
    })
    const complete = turn.complete("message-42", "Hello")
    const { engine, attachment } = liveEngine({
      replay: async (_scope, after) => {
        cursors.push(after)
        return { epoch: "epoch-1", lastSeen: 2, events: [start, delta] }
      },
    })

    const handle = await engine.start(scope, input())
    // Another live Session's frame never belongs to this run.
    attachment.publish("stored-session", {
      ...start,
      session_id: "other-live-session",
    })
    // An unreadable sequence is dropped, so the stream skips frame 1 and the
    // run must read Hermes' ring once instead of accepting frame 2 as the next.
    attachment.publish("stored-session", { ...start, seq: "1" })
    attachment.publish("stored-session", delta)
    attachment.publish("stored-session", delta)
    attachment.publish("stored-session", unreadableText)
    attachment.publish("stored-session", complete)

    const events = await collect(handle)
    expect(cursors).toEqual([0])
    expect(events).toEqual([
      { kind: TurnEventKind.TurnStarted },
      {
        kind: TurnEventKind.MessageChunk,
        messageId: "run-1:assistant-1",
        text: "Hello",
      },
      { kind: TurnEventKind.TurnEnded, stopReason: StopReason.EndTurn },
    ])
  })

  it("releases reconnect admission and observation when native recovery setup fails", async () => {
    let attempts = 0
    let unsubscribes = 0
    const engine = new HermesTurnEngine(
      runtime({
        subscribe: async () => () => {
          unsubscribes += 1
        },
        replay: async () => {
          attempts += 1
          if (attempts === 1) throw new Error("recovery unavailable")
          return { epoch: "epoch-1", lastSeen: 0, events: [] }
        },
      })
    )
    const request = {
      sessionId: scope.sessionId,
      turnId: "run-1",
      position: hermesRecoveryToken.mint({ epoch: "epoch-1", lastSeen: 0 }),
    }

    await expect(engine.recover(scope, request)).rejects.toMatchObject({
      code: "HGW_PROVIDER_UNAVAILABLE",
      message: "Hermes is temporarily unavailable.",
    })
    await expect(engine.recover(scope, request)).resolves.toBeDefined()
    expect(unsubscribes).toBe(1)
  })

  it("releases an uncertain-send fence only after authoritative native idle", async () => {
    let submissions = 0
    const { engine, publish } = liveEngine({
      submit: async () => {
        submissions += 1
        return submissions === 1
          ? { acknowledgement: "uncertain" as const }
          : accepted
      },
    })
    await engine.start(scope, input())

    publish(nativeTurn("stored-session", 1).idle())

    await expect(
      engine.start(scope, input({ turnId: "run-2" }))
    ).resolves.toBeDefined()
  })

  it("rejects an oversized native recovery batch as reset-required", async () => {
    const engine = new HermesTurnEngine(
      runtime({
        replay: async () => ({
          epoch: "epoch-1",
          lastSeen: 5_000,
          events: Array.from({ length: 4_097 }, () => ({
            type: "message.delta",
            session_id: "stored-session",
            payload: { text: "x" },
          })),
        }),
      })
    )
    const handle = await engine.recover(scope, {
      sessionId: scope.sessionId,
      turnId: "run-1",
      position: hermesRecoveryToken.mint({ epoch: "epoch-1", lastSeen: 0 }),
    })

    await expect(collect(handle)).resolves.toEqual([
      { kind: TurnEventKind.TurnStarted },
      {
        kind: TurnEventKind.TurnFailed,
        message:
          "Hermes history must be reconciled before this turn can continue.",
        code: "HGW_RESET_REQUIRED",
      },
    ])
  })

  it("releases an attached admission when the authoritative idle check fails", async () => {
    let statuses = 0
    let unsubscribes = 0
    const engine = new HermesTurnEngine(
      runtime({
        subscribe: async () => () => {
          unsubscribes += 1
        },
        status: async () => {
          statuses += 1
          if (statuses === 1) throw new Error("status unavailable")
          return "idle"
        },
      })
    )

    await expect(engine.start(scope, input())).rejects.toMatchObject({
      code: "HGW_PROVIDER_UNAVAILABLE",
      message: "Hermes is temporarily unavailable.",
    })
    await expect(
      engine.start(scope, input({ turnId: "run-2" }))
    ).resolves.toBeDefined()
    expect(unsubscribes).toBe(1)
  })

  it("does not disclose a native Stop failure", async () => {
    const stopping = new HermesTurnEngine(
      runtime({
        interrupt: async () => {
          throw new Error("native stop-secret")
          return "interrupted" as const
        },
      })
    )
    const handle = await stopping.start(scope, input())
    await expect(handle.stop()).rejects.toMatchObject({
      code: "HGW_STOP_UNCERTAIN",
      message: "Hermes could not confirm Stop; reconcile before sending again.",
    })
  })

  it("bounds native events buffered before the active run is established", async () => {
    let submissions = 0
    const engine = new HermesTurnEngine(
      runtime({
        subscribe: async (_scope, observer) => {
          const t = nativeTurn("stored-session", 1)
          for (let count = 1; count <= 4_097; count += 1)
            observer({ kind: "event", event: t.delta("x") })
          return () => undefined
        },
        submit: async () => {
          submissions += 1
          return accepted
        },
      })
    )

    const events = await collect(await engine.start(scope, input()))

    expect(events).toEqual([
      { kind: TurnEventKind.TurnStarted },
      {
        kind: TurnEventKind.TurnFailed,
        message:
          "Hermes history must be reconciled before this turn can continue.",
        code: "HGW_RESET_REQUIRED",
      },
    ])
    expect(submissions).toBe(0)
  })

  it("bounds bytes buffered before the active run is established", async () => {
    let submissions = 0
    const engine = new HermesTurnEngine(
      runtime({
        subscribe: async (_scope, observer) => {
          observer({
            kind: "event",
            event: nativeTurn("stored-session", 1).delta("x".repeat(4_194_305)),
          })
          return () => undefined
        },
        submit: async () => {
          submissions += 1
          return accepted
        },
      })
    )

    const events = await collect(await engine.start(scope, input()))

    expect(events.at(-1)).toMatchObject({
      kind: TurnEventKind.TurnFailed,
      code: "HGW_RESET_REQUIRED",
    })
    expect(submissions).toBe(0)
  })

  it("counts lone-surrogate JSON escaping in recovery and pre-active budgets", async () => {
    const chunk = "\ud800".repeat(340_000)
    const t = nativeTurn("stored-session", 1)
    const recovered = new HermesTurnEngine(
      runtime({
        replay: async () => ({
          epoch: "epoch-1",
          lastSeen: 5,
          events: [
            t.messageStart("message-42"),
            ...Array.from({ length: 4 }, () => t.delta(chunk)),
          ],
        }),
      })
    )

    expect(
      await collect(
        await recovered.recover(scope, {
          sessionId: scope.sessionId,
          turnId: "run-1",
          position: hermesRecoveryToken.mint({ epoch: "epoch-1", lastSeen: 0 }),
        })
      )
    ).toEqual([
      { kind: TurnEventKind.TurnStarted },
      {
        kind: TurnEventKind.TurnFailed,
        message:
          "Hermes history must be reconciled before this turn can continue.",
        code: "HGW_RESET_REQUIRED",
      },
    ])

    let submissions = 0
    const preActive = new HermesTurnEngine(
      runtime({
        subscribe: async (_scope, observer) => {
          const t = nativeTurn("stored-session", 1)
          for (let count = 1; count <= 4; count += 1)
            observer({ kind: "event", event: t.delta(chunk) })
          return () => undefined
        },
        submit: async () => {
          submissions += 1
          return { acknowledgement: "uncertain" as const }
        },
      })
    )

    expect(await collect(await preActive.start(scope, input()))).toEqual([
      { kind: TurnEventKind.TurnStarted },
      {
        kind: TurnEventKind.TurnFailed,
        message:
          "Hermes history must be reconciled before this turn can continue.",
        code: "HGW_RESET_REQUIRED",
      },
    ])
    expect(submissions).toBe(0)
  })

  it("accepts one bounded lone-surrogate native frame but limits unread serialized events cumulatively", async () => {
    const chunk = "\ud800".repeat(340_000)
    const { engine, publish } = liveEngine()
    const handle = await engine.start(scope, input())
    const iterator = handle.events[Symbol.asyncIterator]()
    await expect(iterator.next()).resolves.toMatchObject({
      value: { kind: TurnEventKind.TurnStarted },
    })
    const t = nativeTurn("stored-session", 1)
    publish(t.messageStart("message-42"))
    publish(t.delta(chunk))
    const content = iterator.next()
    await expect(content).resolves.toMatchObject({
      value: { kind: TurnEventKind.MessageChunk, text: chunk },
    })
    const unread = await streamedTurn((t) => [
      t.messageStart("message-42"),
      ...Array.from({ length: 4 }, () => t.delta(chunk)),
      t.frame("message.complete", {}),
    ])

    expect(unread).toEqual([
      { kind: TurnEventKind.TurnStarted },
      {
        kind: TurnEventKind.TurnFailed,
        message: "Hermes produced more events than AOS can safely buffer.",
        code: "HGW_STREAM_OVERFLOW",
      },
    ])
  })

  it("ignores unrelated live events before traversing their provider payloads", async () => {
    let payloadReads = 0
    const unrelated = {
      type: "message.delta",
      session_id: "another-live-session",
      seq: 1,
    } as Record<string, unknown>
    Object.defineProperty(unrelated, "payload", {
      enumerable: true,
      get() {
        payloadReads += 1
        throw new Error("must not traverse unrelated payload")
      },
    })
    const events = await streamedTurn((t) => [
      nativeTurn("another-live-session", 1).delta("\ud800".repeat(800_000)),
      unrelated,
      t.frame("message.complete", {}),
    ])

    expect(payloadReads).toBe(0)
    expect(events.at(-1)).toMatchObject({ kind: TurnEventKind.TurnEnded })
  })

  it("ignores unrelated pre-active events without consuming the Session buffer", async () => {
    let payloadReads = 0
    const attachment = observation()
    const publish = (event: unknown) =>
      attachment.publish("stored-session", event)
    let submissions = 0
    const engine = new HermesTurnEngine(
      runtime({
        subscribe: async (scope, observer) => {
          await attachment.subscribe(scope, observer)
          observer({
            kind: "event",
            event: nativeTurn("another-live-session", 1).delta(
              "\ud800".repeat(800_000)
            ),
          })
          const unrelated = {
            type: 42,
            session_id: "another-live-session",
            seq: 1,
          } as Record<string, unknown>
          Object.defineProperty(unrelated, "payload", {
            enumerable: true,
            get() {
              payloadReads += 1
              throw new Error("must not traverse unrelated payload")
            },
          })
          for (let count = 0; count < 4_100; count += 1)
            observer({ kind: "event", event: unrelated })
          return () => undefined
        },
        submit: async () => {
          submissions += 1
          publish(nativeTurn("stored-session", 1).frame("message.complete", {}))
          return accepted
        },
      })
    )

    const events = await collect(await engine.start(scope, input()))

    expect(payloadReads).toBe(0)
    expect(submissions).toBe(1)
    expect(events.at(-1)).toMatchObject({ kind: TurnEventKind.TurnEnded })
  })

  it("terminalizes overflow and admits the next run", async () => {
    const attachment = observation()
    const publish = (event: unknown) =>
      attachment.publish("stored-session", event)
    const engine = new HermesTurnEngine(
      runtime({
        subscribe: attachment.subscribe,
        submit: async () => {
          const t = nativeTurn("stored-session", 1)
          publish(t.messageStart("message-42"))
          publish(t.delta("x".repeat(4_194_305)))
          return accepted
        },
      })
    )

    const events = await collect(await engine.start(scope, input()))

    expect(events[0]).toEqual({ kind: TurnEventKind.TurnStarted })
    expect(events.at(-1)).toEqual({
      kind: TurnEventKind.TurnFailed,
      message: "Hermes produced more events than AOS can safely buffer.",
      code: "HGW_STREAM_OVERFLOW",
    })
    expect(events).toHaveLength(2)
    await expect(
      engine.start(scope, input({ turnId: "run-2" }))
    ).resolves.toBeDefined()
  })

  it("never submits a stale first start after its terminal event admits a second run", async () => {
    const attachment = observation()
    const submitted: string[] = []
    let releaseFirstStatus: (() => void) | undefined
    let markFirstStatusEntered: (() => void) | undefined
    const firstStatusEntered = new Promise<void>((resolve) => {
      markFirstStatusEntered = resolve
    })
    const engine = new HermesTurnEngine(
      runtime({
        subscribe: attachment.subscribe,
        status: async () => {
          // Only the first run's own gate is held open; later reads (the
          // settling watcher, the second run's gate) answer immediately.
          if (markFirstStatusEntered === undefined) return "idle"
          markFirstStatusEntered()
          markFirstStatusEntered = undefined
          await new Promise<void>((resolve) => {
            releaseFirstStatus = resolve
          })
          return "idle"
        },
        submit: async (prompt) => {
          submitted.push(prompt.turnId)
          return accepted
        },
      })
    )

    const firstStart = engine.start(scope, input())
    await firstStatusEntered
    attachment.publish("stored-session", {
      type: "message.complete",
      session_id: "stored-session",
      seq: 1,
      payload: {},
    })
    const second = await engine.start(scope, input({ turnId: "run-2" }))
    releaseFirstStatus?.()
    const first = await firstStart

    expect(submitted).toEqual(["run-2"])
    await expect(collect(first)).resolves.toContainEqual({
      kind: TurnEventKind.TurnEnded,
      stopReason: StopReason.EndTurn,
    })
    attachment.publish("stored-session", {
      type: "message.complete",
      session_id: "stored-session",
      seq: 2,
      payload: {},
    })
    await collect(second)
  })

  it.each(["interrupted", "overflow"] as const)(
    "does not submit when the active run becomes %s during the status read",
    async (mode) => {
      const attachment = observation()
      const publish = (event: unknown) =>
        attachment.publish("stored-session", event)
      const disconnect = () =>
        attachment.signal("stored-session", {
          kind: "lost",
          reason: "disconnected",
        })
      let submissions = 0
      let releaseStatus: (() => void) | undefined
      let markStatusEntered: (() => void) | undefined
      const statusEntered = new Promise<void>((resolve) => {
        markStatusEntered = resolve
      })
      const engine = new HermesTurnEngine(
        runtime({
          subscribe: attachment.subscribe,
          status: async () => {
            markStatusEntered?.()
            await new Promise<void>((resolve) => {
              releaseStatus = resolve
            })
            return "idle"
          },
          submit: async () => {
            submissions += 1
            return accepted
          },
        })
      )

      const started = engine.start(scope, input())
      await statusEntered
      if (mode === "interrupted") disconnect()
      else {
        const t = nativeTurn("stored-session", 1)
        publish(t.messageStart("message-42"))
        publish(t.delta("x".repeat(4_194_305)))
      }
      releaseStatus?.()
      await started

      expect(submissions).toBe(0)
    }
  )

  it("projects a wide provider tool result instead of refusing it for its item count", async () => {
    const events = await streamedTurn((t) => [
      t.messageStart("message-42"),
      t.toolComplete("call-7", "search", {
        items: Array.from({ length: 3_000 }, (_, index) => `row-${index}`),
        text: "x".repeat(1_024),
      }),
      t.complete("message-42", "Done"),
    ])

    // An ordinary wide result is far below the 4 MiB frame bound: the run
    // projects it (the projection truncates for public output) and finishes.
    expect(ofKind(events, TurnEventKind.ToolCallFinished)).toHaveLength(1)
    expect(events.at(-1)).toMatchObject({ kind: TurnEventKind.TurnEnded })
  })

  it("refuses a native frame past the frame byte bound", async () => {
    const events = streamedTurn((t) => [
      t.messageStart("message-42"),
      t.delta("x".repeat(4_194_305)),
    ])

    expect(await events).toEqual([
      { kind: TurnEventKind.TurnStarted },
      {
        kind: TurnEventKind.TurnFailed,
        message: "Hermes produced more events than AOS can safely buffer.",
        code: "HGW_STREAM_OVERFLOW",
      },
    ])
  })

  it("terminalizes an overflow that arrives while the reader is parked", async () => {
    const { engine, publish } = liveEngine()
    const handle = await engine.start(scope, input())
    const iterator = handle.events[Symbol.asyncIterator]()
    await expect(iterator.next()).resolves.toMatchObject({
      value: { kind: TurnEventKind.TurnStarted },
    })
    // The coordinator's normal state: parked in `next()` with nothing queued.
    const parked = iterator.next()

    const turn = nativeTurn("stored-session", 1)
    publish(turn.messageStart("message-42"))
    publish(turn.delta("x".repeat(4_194_305)))

    await expect(parked).resolves.toEqual({
      done: false,
      value: {
        kind: TurnEventKind.TurnFailed,
        message: "Hermes produced more events than AOS can safely buffer.",
        code: "HGW_STREAM_OVERFLOW",
      },
    })
    await expect(iterator.next()).resolves.toEqual({
      done: true,
      value: undefined,
    })
  })

  it("projects validated Hermes usage onto the standard terminal event", async () => {
    const events = await streamedTurn((t) => [
      t.frame("session.usage", {
        usage: {
          model: "claude-safe",
          input: 12,
          output: 7,
          reasoning: 3,
          total: 22,
          native_metadata: "private",
        },
      }),
      t.frame("session.info", {
        usage: { model: "invalid", input: -1, output: 99 },
      }),
      t.frame("message.complete", {}),
    ])
    expect(events.at(-1)).toEqual({
      kind: TurnEventKind.TurnEnded,
      stopReason: StopReason.EndTurn,
      usage: [
        {
          model: "claude-safe",
          inputTokens: 12,
          outputTokens: 7,
          reasoningTokens: 3,
          totalTokens: 22,
        },
      ],
    })
    expect(JSON.stringify(events)).not.toContain("native_metadata")
  })

  it("accepts session info usage and gives final message usage precedence", async () => {
    const events = await streamedTurn((t) => [
      t.frame("session.info", {
        usage: { model: "live-model", input: 3, output: 2, total: 5 },
      }),
      t.frame("message.complete", {
        usage: {
          model: "final-model",
          input: 8,
          output: 5,
          reasoning: 1,
          total: 14,
        },
      }),
    ])

    expect(events.at(-1)).toMatchObject({
      kind: TurnEventKind.TurnEnded,
      usage: [
        {
          model: "final-model",
          inputTokens: 8,
          outputTokens: 5,
          reasoningTokens: 1,
          totalTokens: 14,
        },
      ],
    })
  })

  it("replays only the open native turn when a running Session is discovered", async () => {
    const ring = nativeTurn("stored-session", 1)
    const retained = [
      ring.messageStart("old-message"),
      ring.delta("old"),
      ring.complete("old-message", "old", "error"),
      ring.idle(),
      ring.messageStart("new-message"),
      ring.delta("new"),
    ]
    const cursors: number[] = []
    const { engine, attachment } = liveEngine({
      inspectExecution: async () => ({ running: true, status: "running" }),
      status: async () => "working",
      replay: async (_scope, after) => {
        cursors.push(after)
        return { epoch: "epoch-1", lastSeen: 6, events: retained }
      },
    })

    const discovered: Discovered = await engine.discover(scope, "recovered-run")
    expect(discovered?.state).toBe("running")
    // The ring still holds the open turn's own start, so a reload can replay it.
    expect(discovered?.fromStart).toBe(true)
    attachment.publish(
      "stored-session",
      ring.complete("new-message", "new", "complete")
    )
    attachment.publish("stored-session", ring.idle())

    await expect(collect(discovered!.handle)).resolves.toEqual([
      { kind: TurnEventKind.TurnStarted },
      {
        kind: TurnEventKind.MessageChunk,
        messageId: "recovered-run:assistant-1",
        text: "new",
      },
      { kind: TurnEventKind.TurnEnded, stopReason: StopReason.EndTurn },
    ])
    expect(cursors).toEqual([0])
  })

  it("discovers nothing when Hermes' turn ended before it could be joined", async () => {
    const closed = nativeTurn("stored-session", 1)
    const warn = vi.fn()
    const engine = new HermesTurnEngine(
      runtime({
        // Hermes still reports the turn it just finished as running.
        inspectExecution: async () => ({ running: true, status: "running" }),
        status: async () => "idle",
        replay: async () => ({
          epoch: "epoch-1",
          lastSeen: 3,
          events: [
            closed.messageStart("old-message"),
            closed.delta("old"),
            closed.complete("old-message", "old", "complete"),
          ],
        }),
      }),
      { log: { warn } }
    )

    await expect(
      engine.discover(scope, "recovered-run")
    ).resolves.toBeUndefined()
    expect(warn).not.toHaveBeenCalled()
  })

  it("requires reconciliation when a recovered idle Session has no open turn", async () => {
    const closed = nativeTurn("stored-session", 1)
    const engine = new HermesTurnEngine(
      runtime({
        status: async () => "idle",
        replay: async () => ({
          epoch: "epoch-1",
          lastSeen: 3,
          events: [
            closed.messageStart("old-message"),
            closed.delta("old"),
            closed.complete("old-message", "old", "complete"),
          ],
        }),
      })
    )

    const recovered = await engine.recover(scope, {
      sessionId: scope.sessionId,
      turnId: "recovered-run",
    })

    await expect(collect(recovered)).resolves.toEqual([
      { kind: TurnEventKind.TurnStarted },
      {
        kind: TurnEventKind.TurnFailed,
        message:
          "Hermes history must be reconciled before this turn can continue.",
        code: "HGW_RESET_REQUIRED",
      },
    ])
  })

  it("observes from the live cursor when a running discovered ring closed its last turn", async () => {
    const closed = nativeTurn("stored-session", 1)
    const { engine, attachment } = liveEngine({
      inspectExecution: async () => ({ running: true, status: "running" }),
      status: async () => "working",
      cursor: async () => ({ epoch: "epoch-1", latestSeq: 42 }),
      replay: async () => ({
        epoch: "epoch-1",
        lastSeen: 3,
        events: [
          closed.messageStart("old-message"),
          closed.delta("old"),
          closed.complete("old-message", "old", "complete"),
        ],
      }),
    })

    const discovered: Discovered = await engine.discover(scope, "recovered-run")
    // Joined from the live cursor, so the turn's own start was never read.
    expect(discovered?.fromStart).toBe(false)
    const live = nativeTurn("stored-session", 43)
    attachment.publish("stored-session", live.messageStart("new-message"))
    attachment.publish("stored-session", live.delta("new"))
    attachment.publish("stored-session", live.complete("new-message", "new"))

    const events = await collect(discovered!.handle)
    expect(events).toContainEqual({
      kind: TurnEventKind.MessageChunk,
      messageId: "recovered-run:assistant-1",
      text: "new",
    })
    expect(events.at(-1)).toMatchObject({ kind: TurnEventKind.TurnEnded })
    expect(JSON.stringify(events)).not.toContain("old")
  })

  it("catches up once from the run cursor when the socket reattaches", async () => {
    const cursors: number[] = []
    const turn = nativeTurn("stored-session", 1)
    const start = turn.messageStart("message-42")
    const toolStart = turn.toolStart("call-1", "read_file", { path: "a.md" })
    const toolComplete = turn.toolComplete("call-1", "read_file", "contents")
    const delta = turn.delta("Hello")
    const complete = turn.complete("message-42", "Hello")
    const { engine, attachment } = liveEngine({
      replay: async (_scope, after) => {
        cursors.push(after)
        return {
          epoch: "epoch-1",
          lastSeen: 4,
          events: [toolComplete, delta],
        }
      },
    })

    const handle = await engine.start(scope, input())
    attachment.publish("stored-session", start)
    attachment.publish("stored-session", toolStart)
    attachment.signal("stored-session", { kind: "reattached" })
    attachment.publish("stored-session", complete)

    const events = await collect(handle)
    expect(cursors).toEqual([2])
    expect(
      events.filter(
        (event) =>
          (event as { kind?: unknown }).kind ===
          TurnEventKind.ToolCallInputEnded
      )
    ).toHaveLength(1)
    expect(
      events.filter(
        (event) =>
          (event as { kind?: unknown }).kind === TurnEventKind.ToolCallStarted
      )
    ).toHaveLength(1)
    expect(
      events.filter(
        (event) =>
          (event as { kind?: unknown }).kind === TurnEventKind.MessageChunk
      )
    ).toEqual([
      {
        kind: TurnEventKind.MessageChunk,
        messageId: "run-1:assistant-2",
        text: "Hello",
      },
    ])
    expect(events.at(-1)).toMatchObject({ kind: TurnEventKind.TurnEnded })
  })

  it("keeps a run streaming when the healed socket missed no frame", async () => {
    const cursors: number[] = []
    const turn = nativeTurn("stored-session", 1)
    const start = turn.messageStart("message-42")
    const delta = turn.delta("Hello")
    const complete = turn.complete("message-42", "Hello")
    const { engine, attachment } = liveEngine({
      // Hermes emitted nothing while the socket was down, so its page for the
      // run's own cursor is empty.
      replay: async (_scope, after) => {
        cursors.push(after)
        return { epoch: "epoch-1", lastSeen: after, events: [] }
      },
    })

    const handle = await engine.start(scope, input())
    attachment.publish("stored-session", start)
    attachment.publish("stored-session", delta)
    attachment.signal("stored-session", { kind: "reattached" })
    attachment.publish("stored-session", complete)

    const events = await collect(handle)
    expect(cursors).toEqual([2])
    expect(events).toEqual([
      { kind: TurnEventKind.TurnStarted },
      {
        kind: TurnEventKind.MessageChunk,
        messageId: "run-1:assistant-1",
        text: "Hello",
      },
      { kind: TurnEventKind.TurnEnded, stopReason: StopReason.EndTurn },
    ])
  })

  it("fills a live sequence hole with one catch-up and delivers the held frame once", async () => {
    const cursors: number[] = []
    const turn = nativeTurn("stored-session", 5)
    const start = turn.messageStart("message-42")
    const missed = [turn.delta("one"), turn.delta("two")]
    const held = turn.delta("three")
    const complete = turn.complete("message-42", "onetwothree")
    const { engine, attachment } = liveEngine({
      cursor: async () => ({ epoch: "epoch-1", latestSeq: 4 }),
      replay: async (_scope, after) => {
        cursors.push(after)
        return { epoch: "epoch-1", lastSeen: 7, events: missed }
      },
    })

    const handle = await engine.start(scope, input())
    attachment.publish("stored-session", start)
    attachment.publish("stored-session", held)
    await Promise.resolve()
    attachment.publish("stored-session", complete)

    const events = await collect(handle)
    expect(cursors).toEqual([5])
    expect(
      ofKind(events, TurnEventKind.MessageChunk).map(
        (event) => (event as { text: string }).text
      )
    ).toEqual(["one", "two", "three"])
    expect(events.at(-1)).toMatchObject({ kind: TurnEventKind.TurnEnded })
  })

  it("requires reconciliation when a catch-up page is truncated", async () => {
    const turn = nativeTurn("stored-session", 5)
    const { engine, attachment } = liveEngine({
      cursor: async () => ({ epoch: "epoch-1", latestSeq: 4 }),
      replay: async () => ({
        epoch: "epoch-1",
        lastSeen: 7,
        truncated: true,
        events: [],
      }),
    })

    const handle = await engine.start(scope, input())
    attachment.publish("stored-session", turn.messageStart("message-42"))
    attachment.publish(
      "stored-session",
      nativeTurn("stored-session", 8).delta("held")
    )

    await expect(collect(handle)).resolves.toEqual([
      { kind: TurnEventKind.TurnStarted },
      {
        kind: TurnEventKind.TurnFailed,
        message:
          "Hermes history must be reconciled before this turn can continue.",
        code: "HGW_RESET_REQUIRED",
      },
    ])
  })

  it("requires reconciliation when Hermes restarts a live sequence inside one epoch", async () => {
    const turn = nativeTurn("stored-session", 301)
    const { engine, attachment } = liveEngine({
      cursor: async () => ({ epoch: "epoch-1", latestSeq: 300 }),
    })

    const handle = await engine.start(scope, input())
    attachment.publish("stored-session", turn.messageStart("message-42"))
    attachment.publish("stored-session", turn.delta("one"))
    attachment.publish("stored-session", turn.delta("two"))
    attachment.publish("stored-session", turn.delta("three"))
    attachment.publish("stored-session", turn.delta("four"))
    attachment.publish(
      "stored-session",
      nativeTurn("stored-session", 1).delta("evicted")
    )

    const events = await collect(handle)
    expect(events.at(-1)).toEqual({
      kind: TurnEventKind.TurnFailed,
      message:
        "Hermes history must be reconciled before this turn can continue.",
      code: "HGW_RESET_REQUIRED",
    })
    expect(JSON.stringify(events)).not.toContain("evicted")
  })

  it("detaches once on a lost connection and continues from the browser cursor", async () => {
    const turn = nativeTurn("stored-session", 1)
    const start = turn.messageStart("message-42")
    const first = turn.delta("Hello")
    const second = turn.delta(" world")
    const complete = turn.complete("message-42", "Hello world")
    let submissions = 0
    const { engine, attachment } = liveEngine({
      replay: async (_scope, after) => {
        expect(after).toBe(2)
        return { epoch: "epoch-1", lastSeen: 4, events: [second, complete] }
      },
      submit: async () => {
        submissions += 1
        return accepted
      },
    })

    const handle = await engine.start(scope, input())
    attachment.publish("stored-session", start)
    attachment.publish("stored-session", first)
    attachment.signal("stored-session", {
      kind: "lost",
      reason: "disconnected",
    })

    await expect(collect(handle)).resolves.toEqual([
      { kind: TurnEventKind.TurnStarted },
      {
        kind: TurnEventKind.MessageChunk,
        messageId: "run-1:assistant-1",
        text: "Hello",
      },
      {
        kind: TurnEventKind.TurnFailed,
        message:
          "The Hermes connection was interrupted; reconnect to reconcile this turn.",
        code: "HGW_CONNECTION_INTERRUPTED",
      },
    ])
    expect(hermesRecoveryToken.read(handle.recoveryPosition())).toEqual({
      epoch: "epoch-1",
      lastSeen: 2,
    })

    const resumed = await engine.recover(scope, {
      sessionId: scope.sessionId,
      turnId: "run-1",
      position: handle.recoveryPosition(),
    })

    await expect(collect(resumed)).resolves.toEqual([
      { kind: TurnEventKind.TurnStarted },
      {
        kind: TurnEventKind.MessageChunk,
        messageId: "run-1:assistant-1",
        text: " world",
      },
      { kind: TurnEventKind.TurnEnded, stopReason: StopReason.EndTurn },
    ])
    expect(submissions).toBe(1)
  })

  it("requires reconciliation when the live Session is rebound", async () => {
    const { engine, attachment } = liveEngine()

    const handle = await engine.start(scope, input())
    attachment.signal("stored-session", { kind: "lost", reason: "rebound" })

    await expect(collect(handle)).resolves.toEqual([
      { kind: TurnEventKind.TurnStarted },
      {
        kind: TurnEventKind.TurnFailed,
        message:
          "Hermes history must be reconciled before this turn can continue.",
        code: "HGW_RESET_REQUIRED",
      },
    ])
  })

  it("publishes TTS audio once, from the reply's MEDIA line, when the socket reattaches mid tool", async () => {
    const audioPath = "/home/alice/voice-memos/out/quick-brief.mp3"
    const turn = nativeTurn("stored-session", 1)
    const start = turn.messageStart("message-media")
    const toolStart = turn.toolStart("tts-call", "text_to_speech", {
      text: "Quarterly update",
    })
    const toolComplete = turn.toolComplete("tts-call", "text_to_speech", {
      success: true,
      file_path: audioPath,
      file_paths: [audioPath],
      media_tag: `MEDIA:${audioPath}`,
      provider: "edge",
    })
    const spoken = turn.delta(`Your brief is ready.\nMEDIA:${audioPath}`)
    const complete = turn.complete("message-media", "")
    const { engine, attachment } = liveEngine({
      replay: async (_scope, after) => {
        expect(after).toBe(2)
        return {
          epoch: "epoch-1",
          lastSeen: 5,
          events: [toolComplete, spoken, complete],
        }
      },
    })

    const handle = await engine.start(scope, input())
    attachment.publish("stored-session", start)
    attachment.publish("stored-session", toolStart)
    attachment.signal("stored-session", { kind: "reattached" })

    const events = await collect(handle)
    expect(ofKind(events, TurnEventKind.ArtifactPublished)).toMatchObject([
      { artifact: { filename: "quick-brief.mp3", mimeType: "audio/mpeg" } },
    ])
    expect(
      events.filter(
        (event) =>
          (event as { kind?: unknown }).kind ===
          TurnEventKind.ToolCallInputEnded
      )
    ).toHaveLength(1)
    expect(events).toContainEqual({
      kind: TurnEventKind.MessageChunk,
      messageId: "run-1:assistant-2",
      text: "Your brief is ready.\n",
    })
    expect(JSON.stringify(events)).not.toContain("Media unavailable")
    expect(JSON.stringify(events)).not.toContain(audioPath)
  })

  it("catches up two interleaved live Sessions independently", async () => {
    const attachment = observation()
    const other: SessionScope = {
      agentId: "research",
      providerSessionId: providerSessionId("stored-other"),
      sessionId: sessionId("hermes:research:stored-other"),
    }
    const first = nativeTurn("stored-session", 1)
    const second = nativeTurn("stored-other", 1)
    const firstStart = first.messageStart("message-a")
    const firstMissed = first.delta("alpha")
    const firstHeld = first.complete("message-a", "alpha")
    const secondStart = second.messageStart("message-b")
    const secondMissed = second.delta("beta")
    const secondHeld = second.complete("message-b", "beta")
    const cursors: { sessionId: string; after: number }[] = []
    const engine = new HermesTurnEngine(
      runtime({
        subscribe: attachment.subscribe,
        replay: async ({ providerSessionId }, after) => {
          cursors.push({ sessionId: providerSessionId, after })
          return {
            epoch: "epoch-1",
            lastSeen: 2,
            events: [
              providerSessionId === scope.providerSessionId
                ? firstMissed
                : secondMissed,
            ],
          }
        },
      })
    )

    const runA = await engine.start(scope, input({ turnId: "run-a" }))
    const runB = await engine.start(other, input({ turnId: "run-b" }))
    attachment.publish("stored-session", firstStart)
    attachment.publish("stored-other", secondStart)
    attachment.publish("stored-session", firstHeld)
    attachment.publish("stored-other", secondHeld)

    await expect(collect(runA)).resolves.toEqual([
      { kind: TurnEventKind.TurnStarted },
      {
        kind: TurnEventKind.MessageChunk,
        messageId: "run-a:assistant-1",
        text: "alpha",
      },
      { kind: TurnEventKind.TurnEnded, stopReason: StopReason.EndTurn },
    ])
    await expect(collect(runB)).resolves.toEqual([
      { kind: TurnEventKind.TurnStarted },
      {
        kind: TurnEventKind.MessageChunk,
        messageId: "run-b:assistant-1",
        text: "beta",
      },
      { kind: TurnEventKind.TurnEnded, stopReason: StopReason.EndTurn },
    ])
    expect(cursors).toEqual([
      { sessionId: "stored-session", after: 1 },
      { sessionId: "stored-other", after: 1 },
    ])
  })

  it("freezes an uncertain run at the last delivered frame and replays it on reconnect", async () => {
    const turn = nativeTurn("stored-session", 1)
    const start = turn.messageStart("message-42")
    const delta = turn.delta("Hello")
    const complete = turn.complete("message-42", "Hello")
    let submissions = 0
    const { engine, attachment } = liveEngine({
      submit: async () => {
        submissions += 1
        return { acknowledgement: "uncertain" as const }
      },
      replay: async (_scope, after) => {
        expect(after).toBe(0)
        return {
          epoch: "epoch-1",
          lastSeen: 3,
          events: [start, delta, complete],
        }
      },
    })

    const handle = await engine.start(scope, input())
    attachment.publish("stored-session", start)
    attachment.publish("stored-session", delta)

    await expect(collect(handle)).resolves.toEqual([
      { kind: TurnEventKind.TurnStarted },
      {
        kind: TurnEventKind.TurnFailed,
        message:
          "Hermes may have accepted this turn; reconcile before sending again.",
        code: "HGW_SEND_UNCERTAIN",
      },
    ])
    expect(submissions).toBe(1)
    expect(hermesRecoveryToken.read(handle.recoveryPosition())).toEqual({
      epoch: "epoch-1",
      lastSeen: 0,
    })

    const resumed = await engine.recover(scope, {
      sessionId: scope.sessionId,
      turnId: "run-1",
      position: handle.recoveryPosition(),
    })

    await expect(collect(resumed)).resolves.toEqual([
      { kind: TurnEventKind.TurnStarted },
      {
        kind: TurnEventKind.MessageChunk,
        messageId: "run-1:assistant-1",
        text: "Hello",
      },
      { kind: TurnEventKind.TurnEnded, stopReason: StopReason.EndTurn },
    ])
  })

  it("abandons a catch-up in flight when the run detaches", async () => {
    const attachment = observation()
    const turn = nativeTurn("stored-session", 1)
    const start = turn.messageStart("message-42")
    const missed = turn.delta("missed ")
    const held = turn.delta("held")
    const cursors: number[] = []
    let releasePage: (page: HermesRecovery) => void = () => undefined
    let pageIssued: () => void = () => undefined
    const issued = new Promise<void>((resolve) => {
      pageIssued = resolve
    })
    let releaseSubmit: () => void = () => undefined
    const submitting = new Promise<void>((resolve) => {
      releaseSubmit = resolve
    })
    const engine = new HermesTurnEngine(
      runtime({
        subscribe: attachment.subscribe,
        replay: async (_scope, after) => {
          cursors.push(after)
          pageIssued()
          return new Promise<HermesRecovery>((resolve) => {
            releasePage = resolve
          })
        },
        submit: async () => {
          // The hole opens while the prompt is still in flight, so a catch-up is
          // running when the uncertain acknowledgement detaches the run.
          attachment.publish("stored-session", held)
          await submitting
          return { acknowledgement: "uncertain" as const }
        },
      })
    )

    const starting = engine.start(scope, input())
    await issued
    releaseSubmit()
    const handle = await starting
    expect(hermesRecoveryToken.read(handle.recoveryPosition())).toEqual({
      epoch: "epoch-1",
      lastSeen: 0,
    })

    releasePage({
      epoch: "epoch-1",
      lastSeen: 3,
      events: [start, missed, held],
    })
    await new Promise((resolve) => setTimeout(resolve, 0))

    await expect(collect(handle)).resolves.toEqual([
      { kind: TurnEventKind.TurnStarted },
      {
        kind: TurnEventKind.TurnFailed,
        message:
          "Hermes may have accepted this turn; reconcile before sending again.",
        code: "HGW_SEND_UNCERTAIN",
      },
    ])
    expect(hermesRecoveryToken.read(handle.recoveryPosition())).toEqual({
      epoch: "epoch-1",
      lastSeen: 0,
    })
    expect(cursors).toEqual([0])
  })

  it("ignores a stale catch-up page after the run reattaches from the browser cursor", async () => {
    const attachment = observation()
    const turn = nativeTurn("stored-session", 1)
    const start = turn.messageStart("message-42")
    const missed = turn.delta("missed ")
    const held = turn.delta("held")
    const complete = turn.complete("message-42", "missed held")
    let pages = 0
    let releaseStale: (page: HermesRecovery) => void = () => undefined
    let staleIssued: () => void = () => undefined
    const issued = new Promise<void>((resolve) => {
      staleIssued = resolve
    })
    let releaseSubmit: () => void = () => undefined
    const submitting = new Promise<void>((resolve) => {
      releaseSubmit = resolve
    })
    const engine = new HermesTurnEngine(
      runtime({
        subscribe: attachment.subscribe,
        replay: async () => {
          pages += 1
          if (pages > 1)
            return {
              epoch: "epoch-1",
              lastSeen: 3,
              events: [start, missed, held],
            }
          staleIssued()
          return new Promise<HermesRecovery>((resolve) => {
            releaseStale = resolve
          })
        },
        submit: async () => {
          attachment.publish("stored-session", held)
          await submitting
          return { acknowledgement: "uncertain" as const }
        },
      })
    )

    const starting = engine.start(scope, input())
    await issued
    releaseSubmit()
    const handle = await starting
    const resumed = await engine.recover(scope, {
      sessionId: scope.sessionId,
      turnId: "run-1",
      position: handle.recoveryPosition(),
    })

    // The page the detached attachment asked for arrives after the reattach, so
    // it can no longer speak for this run's cursor.
    releaseStale({ epoch: "epoch-1", lastSeen: 2, events: [start, missed] })
    await new Promise((resolve) => setTimeout(resolve, 0))
    attachment.publish("stored-session", complete)

    await expect(collect(resumed)).resolves.toEqual([
      { kind: TurnEventKind.TurnStarted },
      {
        kind: TurnEventKind.MessageChunk,
        messageId: "run-1:assistant-1",
        text: "missed ",
      },
      {
        kind: TurnEventKind.MessageChunk,
        messageId: "run-1:assistant-1",
        text: "held",
      },
      { kind: TurnEventKind.TurnEnded, stopReason: StopReason.EndTurn },
    ])
  })

  it("refuses a prompt Hermes rejects as busy and still submits the next one", async () => {
    let submissions = 0
    const engine = new HermesTurnEngine(
      runtime({
        submit: async () => {
          submissions += 1
          return { acknowledgement: "rejected", reason: "busy" }
        },
      })
    )

    await expect(engine.start(scope, input())).rejects.toBeInstanceOf(
      ServerTurnConflictError
    )
    await expect(
      engine.start(scope, input({ turnId: "run-2" }))
    ).rejects.toBeInstanceOf(ServerTurnConflictError)
    expect(submissions).toBe(2)
  })

  it.each([
    [
      "in-use",
      "HGW_SESSION_IN_USE",
      "This Session is open in another app. Use it there, or start a new Session.",
      "This chat is open in another Hermes window/terminal. Use it there, or start a new chat here.",
    ],
    [
      "session-limit",
      "HGW_SESSION_LIMIT",
      "Hermes has reached its limit of active Sessions.",
      "Hermes is at the active session limit (4/4). Try again when another session finishes.",
    ],
    [
      "unknown",
      "HGW_PROVIDER_RUN_FAILED",
      "Hermes rejected this command.",
      "Hermes refused this prompt.",
    ],
  ] as const)(
    "reports a %s refusal as %s followed by Hermes' own words",
    async (reason, code, headline, detail) => {
      const engine = new HermesTurnEngine(
        runtime({
          submit: async () => ({
            acknowledgement: "rejected",
            reason,
            detail,
          }),
        })
      )

      const events = await collect(await engine.start(scope, input()))

      expect(ofKind(events, TurnEventKind.TurnFailed)).toEqual([
        {
          kind: TurnEventKind.TurnFailed,
          code,
          message: `${headline}\n${detail}`,
        },
      ])
    }
  )

  it("rebinds the durable Session once and resubmits when Hermes refuses its binding", async () => {
    const attachment = observation()
    let resumes = 0
    let subscriptions = 0
    let submits = 0
    const engine = new HermesTurnEngine(
      runtime({
        resume: async () => {
          resumes += 1
          return { running: false }
        },
        subscribe: async (session, observer) => {
          subscriptions += 1
          return attachment.subscribe(session, observer)
        },
        submit: async () =>
          ++submits === 1
            ? { acknowledgement: "rejected", reason: "session-gone" }
            : accepted,
      })
    )

    const handle = await engine.start(scope, input())
    const turn = nativeTurn("stored-session", 1)
    attachment.publish("stored-session", turn.messageStart("message-42"))
    attachment.publish("stored-session", turn.complete("message-42", ""))

    expect(submits).toBe(2)
    expect(resumes).toBe(2)
    expect(subscriptions).toBe(2)
    await expect(collect(handle)).resolves.toEqual([
      { kind: TurnEventKind.TurnStarted },
      { kind: TurnEventKind.TurnEnded, stopReason: StopReason.EndTurn },
    ])
  })

  it("requires reconciliation when a rebound Session rejects the prompt again", async () => {
    let submits = 0
    const engine = new HermesTurnEngine(
      runtime({
        submit: async () => {
          submits += 1
          return { acknowledgement: "rejected", reason: "session-gone" }
        },
      })
    )

    await expect(collect(await engine.start(scope, input()))).resolves.toEqual([
      { kind: TurnEventKind.TurnStarted },
      {
        kind: TurnEventKind.TurnFailed,
        message:
          "Hermes history must be reconciled before this turn can continue.",
        code: "HGW_RESET_REQUIRED",
      },
    ])
    expect(submits).toBe(2)
  })

  it("admits a new run over an uncertain one only when Hermes reports it settled", async () => {
    let status: "working" | "idle" = "idle"
    const engine = new HermesTurnEngine(
      runtime({
        submit: async () => ({ acknowledgement: "uncertain" }),
        status: async () => status,
      })
    )

    await engine.start(scope, input())
    status = "working"

    await expect(
      engine.start(scope, input({ turnId: "run-2" }))
    ).rejects.toThrow("already active")
    status = "idle"
    await expect(
      engine.start(scope, input({ turnId: "run-3" }))
    ).resolves.toBeDefined()
  })

  it("settles the run and reports an outage when nothing was submitted", async () => {
    let submissions = 0
    const engine = new HermesTurnEngine(
      runtime({
        submit: async (_prompt, signal) => {
          submissions += 1
          if (submissions === 1) throw new Error("bearer submit-secret")
          // Native writes nothing for an admission already abandoned.
          if (signal?.aborted) throw new HermesUnavailableError()
          return accepted
        },
      })
    )
    const abandoned = new AbortController()
    abandoned.abort()

    await expect(engine.start(scope, input())).rejects.toMatchObject({
      code: "HGW_PROVIDER_UNAVAILABLE",
      message: "Hermes is temporarily unavailable.",
    })
    await expect(
      engine.start(
        scope,
        input({ turnId: "run-2" }),
        undefined,
        abandoned.signal
      )
    ).rejects.toMatchObject({ code: "HGW_PROVIDER_UNAVAILABLE" })
    await expect(
      engine.start(scope, input({ turnId: "run-3" }))
    ).resolves.toBeDefined()
    expect(submissions).toBe(3)
  })

  /**
   * The settlement rules: one live Session, a scripted native status ladder and
   * the native calls a turn outcome makes. `statuses` is consumed in order, so a
   * test states only the reads it is about; every later read answers idle.
   */
  function settlement(
    statuses: HermesNativeStatus[] = [],
    overrides: Partial<HermesTurnNative> = {},
    options: { log?: HermesLog } = {}
  ) {
    const status = vi.fn(async () => statuses.shift() ?? ("idle" as const))
    const retained: string[] = []
    const submitted: string[] = []
    const { engine, attachment } = liveEngine(
      {
        status,
        retain: async (_scope: HermesTurnScope, reason: string) => {
          retained.push(reason)
          return () => undefined
        },
        submit: async (prompt: HermesSubmitPrompt) => {
          submitted.push(prompt.turnId)
          return accepted
        },
        ...overrides,
      },
      options
    )
    return {
      engine,
      status,
      retained,
      submitted,
      publish: (frame: unknown) => attachment.publish("stored-session", frame),
    }
  }

  /** One turn Hermes ends with a terminal native failure payload. */
  async function failedTurn(
    payload: Record<string, unknown>,
    options: { log?: HermesLog } = {}
  ) {
    const { engine, publish } = settlement([], {}, options)
    const handle = await engine.start(scope, input())
    const turn = nativeTurn("stored-session", 1)
    publish(turn.messageStart("reply"))
    publish(turn.frame("message.complete", { status: "error", ...payload }))
    publish(turn.idle())
    return collect(handle)
  }

  it("waits for Hermes to settle before admitting the next Send after a completion", async () => {
    vi.useFakeTimers()
    try {
      // The gate for run-1, then the settling watcher's own reads while Hermes
      // finishes the first turn, then the gate for run-2.
      const { engine, status, submitted, publish } = settlement([
        "idle",
        "working",
        "idle",
        "idle",
      ])
      const first = await engine.start(scope, input())
      const turn = nativeTurn("stored-session", 1)
      publish(turn.messageStart("reply"))
      publish(turn.complete("reply", "Done"))
      await first.settled

      const second = engine.start(scope, input({ turnId: "run-2" }))
      await vi.advanceTimersByTimeAsync(1_000)

      await expect(second).resolves.toBeDefined()
      expect(submitted).toEqual(["run-1", "run-2"])
      expect(status).toHaveBeenCalledTimes(4)
    } finally {
      vi.useRealTimers()
    }
  })

  it("never waits past the settling window for a slow native retainer", async () => {
    vi.useFakeTimers()
    try {
      const { engine, submitted, publish } = settlement(["idle", "idle"], {
        // Hermes is slow to resume the binding the retainer needs.
        retain: () => new Promise<() => void>(() => {}),
      })
      const first = await engine.start(scope, input())
      const turn = nativeTurn("stored-session", 1)
      publish(turn.messageStart("reply"))
      publish(turn.complete("reply", "Done"))
      await first.settled

      const second = engine.start(scope, input({ turnId: "run-2" }))
      await vi.advanceTimersByTimeAsync(5_000)

      await expect(second).resolves.toBeDefined()
      expect(submitted).toEqual(["run-1", "run-2"])
    } finally {
      vi.useRealTimers()
    }
  })

  it("never holds the next Send past the settling window for a slow status read", async () => {
    vi.useFakeTimers()
    try {
      let reads = 0
      const { engine, submitted, publish } = settlement([], {
        status: async () => {
          reads += 1
          // The settling watcher's own read never comes back; the gate reads
          // around it answer normally.
          if (reads === 2) return new Promise<HermesNativeStatus>(() => {})
          return "idle"
        },
      })
      const first = await engine.start(scope, input())
      const turn = nativeTurn("stored-session", 1)
      publish(turn.messageStart("reply"))
      publish(turn.complete("reply", "Done"))
      await first.settled

      const second = engine.start(scope, input({ turnId: "run-2" }))
      await vi.advanceTimersByTimeAsync(5_000)

      await expect(second).resolves.toBeDefined()
      expect(submitted).toEqual(["run-1", "run-2"])
    } finally {
      vi.useRealTimers()
    }
  })

  it("holds a settling retainer and admits back-to-back turns", async () => {
    const { engine, retained, submitted, publish } = settlement()
    const first = await engine.start(scope, input())
    const turn = nativeTurn("stored-session", 1)
    publish(turn.messageStart("reply"))
    publish(turn.complete("reply", "Done"))
    await first.settled

    const second = await engine.start(scope, input({ turnId: "run-2" }))
    const drained = nativeTurn("stored-session", 1)
    publish(drained.messageStart("reply-again"))
    publish(drained.complete("reply-again", "Done again"))

    expect(retained).toContain("settling")
    expect(submitted).toEqual(["run-1", "run-2"])
    await expect(collect(second)).resolves.not.toContainEqual(
      expect.objectContaining({ kind: TurnEventKind.TurnFailed })
    )
  })

  it("reports an interrupted native completion as stopped with stopped tools", async () => {
    const { engine, publish } = settlement(["idle", "working"])
    const handle = await engine.start(scope, input())
    const turn = nativeTurn("stored-session", 1)
    publish(turn.messageStart("reply"))
    publish(turn.toolStart("tool-1", "terminal", { command: "sleep 60" }))

    await expect(handle.stop()).resolves.toBe("stopping")
    publish(turn.complete("reply", "", "interrupted"))
    publish(turn.idle())

    const events = await collect(handle)
    expect(events).toContainEqual({
      kind: TurnEventKind.ToolCallFinished,
      toolCallId: "tool-1",
      output: '{"status":"stopped"}',
      failed: false,
    })
    expect(events.at(-1)).toMatchObject({ kind: TurnEventKind.TurnEnded })
  })

  it.each([
    [
      "Hermes' interrupt notice",
      "Operation interrupted: waiting for model response (2.7s elapsed).",
      [],
    ],
    ["the model's partial reply", "Partial answer", ["Partial answer"]],
  ])(
    "shows %s of a turn stopped before any reply only if it is prose",
    async (_, text, shown) => {
      const { engine, publish } = settlement(["idle", "working"])
      const handle = await engine.start(scope, input())
      const turn = nativeTurn("stored-session", 1)
      publish(turn.messageStart("reply"))

      await expect(handle.stop()).resolves.toBe("stopping")
      publish(turn.complete("reply", text, "interrupted"))
      publish(turn.idle())

      const events = await collect(handle)
      expect(
        ofKind(events, TurnEventKind.MessageChunk).map((e) => e.text)
      ).toEqual(shown)
      expect(events.at(-1)).toEqual({
        kind: TurnEventKind.TurnEnded,
        stopReason: StopReason.Cancelled,
      })
    }
  )

  it("reports a native interruption AOS never requested as stopped", async () => {
    // Another client stopped the turn: the gateway asked for nothing, so only Hermes'
    // own `interrupted` outcome says the open tools were cut short.
    const { engine, publish } = settlement()
    const handle = await engine.start(scope, input())
    const turn = nativeTurn("stored-session", 1)
    publish(turn.messageStart("reply"))
    publish(turn.toolStart("tool-1", "terminal", { command: "sleep 60" }))
    publish(turn.complete("reply", "", "interrupted"))
    publish(turn.idle())

    const events = await collect(handle)
    expect(events).toContainEqual({
      kind: TurnEventKind.ToolCallFinished,
      toolCallId: "tool-1",
      output: '{"status":"stopped"}',
      failed: false,
    })
    expect(events.at(-1)).toMatchObject({ kind: TurnEventKind.TurnEnded })
  })

  it("keeps Stop pending while Hermes is starting and settles the cancelled build as stopped", async () => {
    // Hermes latches the cancel while the agent is still building: it answers
    // `starting`, then cancels the turn with a bare error and goes idle.
    const { engine, publish } = settlement(["idle", "starting", "idle"])
    const handle = await engine.start(scope, input())
    const turn = nativeTurn("stored-session", 1)

    await expect(handle.stop()).resolves.toBe("stopping")
    publish(turn.error("Turn cancelled before the agent was ready"))

    await expect(collect(handle)).resolves.toEqual([
      { kind: TurnEventKind.TurnStarted },
      { kind: TurnEventKind.TurnEnded, stopReason: StopReason.Cancelled },
    ])
  })

  it("finishes stopped when Hermes reports the live Session already gone", async () => {
    // Only Hermes' own "there is no live turn left" answer can confirm this
    // Stop: its status read still reports the Session working.
    const { engine } = settlement(["idle", "working"], {
      interrupt: async () => "gone",
    })
    const handle = await engine.start(scope, input())

    await expect(handle.stop()).resolves.toBe("idle")
    await expect(collect(handle)).resolves.toContainEqual({
      kind: TurnEventKind.TurnEnded,
      stopReason: StopReason.Cancelled,
    })
  })

  it("fails a steered turn that Hermes ended with a native error", async () => {
    const { engine, publish } = settlement()
    const handle = await engine.start(scope, input())
    const turn = nativeTurn("stored-session", 1)
    publish(turn.messageStart("reply-before"))
    publish(turn.delta("Before"))

    await expect(
      handle.steer?.({ requestId: "queue-item-1", text: "Correction" })
    ).resolves.toBe("steered")
    publish(
      turn.frame("message.complete", {
        status: "error",
        error: "provider rejected the request",
        text: "Before",
      })
    )
    publish(turn.idle())

    const events = await collect(handle)
    expect(events.at(-1)).toEqual({
      kind: TurnEventKind.TurnFailed,
      message:
        "Hermes could not complete this turn.\nprovider rejected the request",
      code: "HGW_PROVIDER_RUN_FAILED",
    })
  })

  it("keeps a queued steer running until Hermes starts the drained turn", async () => {
    vi.useFakeTimers()
    try {
      const { engine, publish } = settlement(["idle", "working"], {
        redirect: async () => ({ status: "queued" as const }),
      })
      const handle = await engine.start(scope, input())
      const turn = nativeTurn("stored-session", 1)
      publish(turn.messageStart("reply-before"))
      publish(turn.delta("Before"))

      await expect(
        handle.steer?.({ requestId: "queue-item-1", text: "Correction" })
      ).resolves.toBe("queued")
      publish(turn.complete("reply-before", "Before"))
      publish(turn.idle())
      // Hermes drains the queued correction after the first turn's idle edge.
      publish(turn.messageStart("reply-after"))
      await vi.advanceTimersByTimeAsync(1_000)
      publish(turn.delta("After"))
      publish(turn.complete("reply-after", "After"))
      publish(turn.idle())

      const events = await collect(handle)
      expect([
        ...ofKind(events, TurnEventKind.TurnEnded),
        ...ofKind(events, TurnEventKind.TurnFailed),
      ]).toEqual([
        { kind: TurnEventKind.TurnEnded, stopReason: StopReason.EndTurn },
      ])
      expect(messageIds(events)).toEqual([
        "run-1:assistant-1",
        "run-1:assistant-2",
      ])
    } finally {
      vi.useRealTimers()
    }
  })

  it("ignores the superseded turn's completion and idle edges until a queued turn starts", async () => {
    vi.useFakeTimers()
    try {
      const { engine, publish } = settlement(["idle", "working"], {
        submit: async () => ({
          acknowledgement: "accepted",
          admissionId: "admission-2",
        }),
      })
      const handle = await engine.start(scope, input())
      const turn = nativeTurn("stored-session", 1)
      // Hermes always ends the turn the gateway was admitted behind before it reports
      // idle, so neither frame describes the turn this run is waiting for.
      publish(turn.complete("previous-reply", "Previous answer"))
      publish(turn.idle())
      let settled = false
      void handle.settled.then(() => {
        settled = true
      })
      await vi.advanceTimersByTimeAsync(500)
      expect(settled).toBe(false)

      // Hermes drains the queued turn inside the grace the idle edge armed.
      publish(turn.messageStart("queued-reply"))
      await vi.advanceTimersByTimeAsync(1_000)
      publish(turn.delta("Queued answer"))
      publish(turn.complete("queued-reply", "Queued answer"))
      publish(turn.idle())

      const events = await collect(handle)
      expect(messageIds(events)).toEqual(["hermes-admission-admission-2-1"])
      expect(JSON.stringify(events)).not.toContain("Previous answer")
      expect([
        ...ofKind(events, TurnEventKind.TurnEnded),
        ...ofKind(events, TurnEventKind.TurnFailed),
      ]).toEqual([
        { kind: TurnEventKind.TurnEnded, stopReason: StopReason.EndTurn },
      ])
    } finally {
      vi.useRealTimers()
    }
  })

  it("fails a queued turn Hermes never started once it confirms idle", async () => {
    vi.useFakeTimers()
    try {
      const { engine, publish } = settlement(["idle", "idle"], {
        submit: async () => ({
          acknowledgement: "accepted",
          admissionId: "admission-2",
        }),
      })
      const handle = await engine.start(scope, input())
      const turn = nativeTurn("stored-session", 1)
      publish(turn.complete("previous-reply", "Previous answer"))
      publish(turn.idle())
      // Hermes drained nothing inside the grace and still reports no turn, so no
      // assistant turn for this prompt exists or can arrive any more.
      await vi.advanceTimersByTimeAsync(1_000)

      const events = await collect(handle)
      expect(JSON.stringify(events)).not.toContain("Previous answer")
      expect(events).toEqual([
        { kind: TurnEventKind.TurnStarted },
        {
          kind: TurnEventKind.TurnFailed,
          message: "Hermes could not complete this turn.",
          code: "HGW_PROVIDER_RUN_FAILED",
        },
      ])
    } finally {
      vi.useRealTimers()
    }
  })

  it("keeps re-reading Hermes while a queued turn has not started", async () => {
    vi.useFakeTimers()
    try {
      // Hermes stays busy across the boundary, so one read cannot decide: the
      // bounded re-reads make sure a start that never comes settles this run
      // instead of fencing the Session behind it.
      const { engine, status, publish } = settlement(
        ["idle", "working", "working", "idle"],
        {
          submit: async () => ({
            acknowledgement: "accepted",
            admissionId: "admission-2",
          }),
        }
      )
      const handle = await engine.start(scope, input())
      const turn = nativeTurn("stored-session", 1)
      publish(turn.complete("previous-reply", "Previous answer"))
      publish(turn.idle())
      await vi.advanceTimersByTimeAsync(5_000)

      const events = await collect(handle)
      expect(events.at(-1)).toEqual({
        kind: TurnEventKind.TurnFailed,
        message: "Hermes could not complete this turn.",
        code: "HGW_PROVIDER_RUN_FAILED",
      })
      expect(status).toHaveBeenCalledTimes(4)
    } finally {
      vi.useRealTimers()
    }
  })

  it("reports a Hermes agent build failure as an unavailable Agent", async () => {
    await expect(
      failedTurn({
        error: "agent build timed out",
        error_surface: { layer: "agent", code: "agent_init_failed" },
      })
    ).resolves.toContainEqual({
      kind: TurnEventKind.TurnFailed,
      message:
        "Hermes could not start the agent for this Session.\nagent build timed out",
      code: "HGW_PROVIDER_AGENT_UNAVAILABLE",
    })
  })

  it("reports a native billing or quota failure", async () => {
    await expect(
      failedTurn({ error_surface: { layer: "billing", code: "wall_reached" } })
    ).resolves.toContainEqual({
      kind: TurnEventKind.TurnFailed,
      message: "Hermes reported a billing or quota problem.",
      code: "HGW_PROVIDER_BILLING_FAILED",
    })
    await expect(
      failedTurn({ error_surface: { code: "insufficient_quota" } })
    ).resolves.toContainEqual({
      kind: TurnEventKind.TurnFailed,
      message: "Hermes reported a billing or quota problem.",
      code: "HGW_PROVIDER_BILLING_FAILED",
    })
  })

  it("reports a provider content-policy refusal as one", async () => {
    // The shape Hermes sent for a Bedrock refusal: its classification, with
    // no error text the gateway could pass on.
    await expect(
      failedTurn({
        failure_reason: "content_policy_blocked",
        error_surface: {
          layer: "provider",
          code: "content_policy_blocked",
          retryable: false,
        },
      })
    ).resolves.toContainEqual({
      kind: TurnEventKind.TurnFailed,
      message:
        "Hermes' model provider refused this turn under its content policy. Ask something else or switch models with /model; if the next message is refused too, continue in a new Session.",
      code: "HGW_PROVIDER_RUN_FAILED",
    })
  })

  it("reports a retryable provider failure", async () => {
    await expect(
      failedTurn({
        error_surface: {
          layer: "provider",
          code: "throttled",
          retryable: true,
        },
      })
    ).resolves.toContainEqual({
      kind: TurnEventKind.TurnFailed,
      message:
        "Hermes' model provider returned an error for this turn. Retry, switch models with /model, or continue in a new Session.",
      code: "HGW_PROVIDER_RETRYABLE_FAILURE",
    })
  })

  it("never publishes Hermes' failure copy as assistant text", async () => {
    // With nothing streamed Hermes composes its own failure copy into `text`
    // and leaves `partial` absent: that copy explains the failure, so it is
    // published as one instead of as an assistant message.
    const events = await failedTurn({
      text: "AWS Bedrock didn't answer after 3 attempts. Provider said: An error occurred (ValidationException)",
      error:
        "An error occurred (ValidationException) when calling the InvokeModel operation",
      error_surface: {
        layer: "provider",
        code: "validation_exception",
        retryable: true,
      },
    })

    expect(ofKind(events, TurnEventKind.MessageChunk)).toEqual([])
    expect(JSON.stringify(events)).not.toContain("AWS Bedrock")
    expect(events.at(-1)).toEqual({
      kind: TurnEventKind.TurnFailed,
      message:
        "Hermes' model provider returned an error for this turn. Retry, switch models with /model, or continue in a new Session.\nAn error occurred (ValidationException) when calling the InvokeModel operation",
      code: "HGW_PROVIDER_RETRYABLE_FAILURE",
    })
  })

  it("keeps the prose a partial failed completion streamed and still fails", async () => {
    const events = await failedTurn({
      text: "I read the filing and then",
      partial: true,
      error: "connection reset by peer",
    })

    expect(ofKind(events, TurnEventKind.MessageChunk)).toEqual([
      {
        kind: TurnEventKind.MessageChunk,
        messageId: "run-1:assistant-1",
        text: "I read the filing and then",
      },
    ])
    expect(events.at(-1)).toEqual({
      kind: TurnEventKind.TurnFailed,
      message: "Hermes could not complete this turn.\nconnection reset by peer",
      code: "HGW_PROVIDER_RUN_FAILED",
    })
  })

  it("bounds the native cause a failed run publishes", async () => {
    const events = (await failedTurn({ error: "boom ".repeat(200) })) as Array<{
      kind: string
      message?: string
    }>

    expect(
      events.find((event) => event.kind === TurnEventKind.TurnFailed)?.message
    ).toBe(
      `Hermes could not complete this turn.\n${"boom ".repeat(100).trim()}`
    )
  })

  it("restores a retained failed turn exactly as the live turn failed", async () => {
    const errorSurface = {
      layer: "provider",
      code: "validation_exception",
      retryable: true,
      provider: "bedrock",
      model: "sonnet",
    }
    const nativeError = "This model does not support assistant message prefill"
    const assistant = "I could not finish this answer."
    const events = (await failedTurn({
      text: assistant,
      partial: true,
      error: nativeError,
      error_surface: errorSurface,
    })) as Array<{
      kind: string
      text?: string
      message?: string
      code?: string
    }>
    const liveText = events
      .filter((event) => event.kind === TurnEventKind.MessageChunk)
      .map((event) => event.text ?? "")
      .join("")
    const liveFailure = events.find(
      (event) => event.kind === TurnEventKind.TurnFailed
    )

    const inflight = hermesInflightTurn({
      user: "Ask",
      assistant: liveText,
      streaming: false,
      status: "error",
      recoverable: true,
      error: nativeError,
      error_surface: errorSurface,
    })
    if (!inflight) throw new Error("Expected a validated inflight snapshot")
    const restored = restoredHermesFailedTurn(inflight, {
      id: "aos-inflight:stored-session",
      userText: "Ask",
      createdAt: "2026-09-15T19:41:41.000Z",
    })

    expect(liveText).toBe(assistant)
    expect(restored?.content).toEqual([{ type: "text", text: liveText }])
    expect(restored?.status).toEqual({
      type: "incomplete",
      reason: "error",
      error: liveFailure?.message,
    })
    expect(restored?.turnErrorCode).toBe(liveFailure?.code)
    // The operator acts on the provider's own words, so the same bounded cause
    // reads on both paths rather than staying in the server log alone.
    expect(liveFailure?.message).toContain(nativeError)
  })

  it("restores a non-partial failed turn with no assistant text either way", async () => {
    const errorSurface = {
      layer: "provider",
      code: "validation_exception",
      retryable: true,
    }
    const nativeError = "An error occurred (ValidationException)"
    const events = (await failedTurn({
      // Hermes' composed failure copy, which neither path may render as prose.
      text: `AWS Bedrock didn't answer after 3 attempts. Provider said: ${nativeError}`,
      error: nativeError,
      error_surface: errorSurface,
    })) as Array<{ kind: string; message?: string; code?: string }>
    const liveFailure = events.find(
      (event) => event.kind === TurnEventKind.TurnFailed
    )

    const inflight = hermesInflightTurn({
      user: "Ask",
      assistant: "",
      streaming: false,
      status: "error",
      error: nativeError,
      error_surface: errorSurface,
    })
    if (!inflight) throw new Error("Expected a validated inflight snapshot")
    const restored = restoredHermesFailedTurn(inflight, {
      id: "aos-inflight:stored-session",
      userText: "Ask",
      createdAt: "2026-09-15T19:41:41.000Z",
    })

    expect(restored?.content).toEqual([])
    expect(restored?.status).toEqual({
      type: "incomplete",
      reason: "error",
      error: liveFailure?.message,
    })
  })

  it("logs one redacted, bounded native cause per failed run", async () => {
    const log = { warn: vi.fn() }
    await failedTurn(
      {
        error: "https://hermes.internal/api/prompt?token=native-secret",
        failure_reason: "provider_rejected",
        error_surface: {
          layer: "provider",
          code: "bad_request",
          retryable: false,
        },
      },
      { log }
    )

    expect(
      log.warn.mock.calls.filter(([, event]) => event === "hermes.turn.failed")
    ).toEqual([
      [
        expect.objectContaining({
          code: "bad_request",
          layer: "provider",
          retryable: false,
          failureReason: "provider_rejected",
          nativeMessage: "https://hermes.internal/api/prompt",
        }),
        "hermes.turn.failed",
      ],
    ])

    const bounded = { warn: vi.fn() }
    await failedTurn({ error: "boom ".repeat(200) }, { log: bounded })
    const failures = bounded.warn.mock.calls.filter(
      ([, event]) => event === "hermes.turn.failed"
    )
    expect(failures).toHaveLength(1)
    expect(
      (failures[0]![0] as { nativeMessage: string }).nativeMessage
    ).toHaveLength(200)
  })

  it("keeps the run open through the failed-tool recovery sequence", async () => {
    const { engine, publish } = settlement()
    const handle = await engine.start(scope, input())
    for (const frame of failedToolThenRecovery("stored-session", 1))
      publish(frame)

    const events = await collect(handle)
    expect(events).not.toContainEqual(
      expect.objectContaining({ kind: TurnEventKind.TurnFailed })
    )
    expect(ofKind(events, TurnEventKind.TurnEnded)).toHaveLength(1)
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: TurnEventKind.ToolCallFinished,
        toolCallId: "tool-fail",
        output: '{"error":"not found"}',
        failed: true,
      })
    )
    expect(events).toContainEqual({
      kind: TurnEventKind.MessageChunk,
      messageId: "run-1:assistant-2",
      text: "I will try another approach.",
    })
  })

  it("completes the advisory-error sequence without a turn error", async () => {
    const log = { warn: vi.fn() }
    const { engine, publish } = settlement(["idle", "working"], {}, { log })
    const handle = await engine.start(scope, input())
    for (const frame of advisoryErrorThenComplete("stored-session", 1)) {
      publish(frame)
      // The sequence's precondition: Hermes answers the reconciling status read
      // while the turn is still open, so the verdict decides this outcome.
      if (frame.type === "error")
        await new Promise((resolve) => setTimeout(resolve, 0))
    }

    const events = await collect(handle)
    expect(events).not.toContainEqual(
      expect.objectContaining({ kind: TurnEventKind.TurnFailed })
    )
    expect(events.at(-1)).toMatchObject({ kind: TurnEventKind.TurnEnded })
    expect(log.warn.mock.calls).toEqual([
      [
        expect.objectContaining({ verdict: "advisory", status: "working" }),
        "hermes.turn.native_error",
      ],
    ])
  })

  it("fails the terminal-error sequence once at the idle edge", async () => {
    const { engine, publish } = settlement()
    const handle = await engine.start(scope, input())
    for (const frame of terminalErrorThenIdle("stored-session", 1))
      publish(frame)

    const events = await collect(handle)
    expect(events).toContainEqual({
      kind: TurnEventKind.MessageChunk,
      messageId: "run-1:assistant-1",
      text: "Partial response before",
    })
    expect(ofKind(events, TurnEventKind.TurnFailed)).toEqual([
      {
        kind: TurnEventKind.TurnFailed,
        message: "Hermes could not complete this turn.",
        code: "HGW_PROVIDER_RUN_FAILED",
      },
    ])
  })
  it("fails a queued turn Hermes never started after a bare error frame", async () => {
    vi.useFakeTimers()
    try {
      const log = { warn: vi.fn() }
      const { engine, publish } = settlement(
        [],
        {
          // Hermes admitted this turn behind the one still running.
          submit: async () => ({
            acknowledgement: "accepted" as const,
            admissionId: "admission-2",
          }),
        },
        { log }
      )
      const handle = await engine.start(scope, input())
      const previous = nativeTurn("stored-session", 1)

      // The previous turn ends with a bare error frame and no idle session.info,
      // so only authoritative status reads can settle this run.
      publish(previous.error("provider stream closed"))
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(1_000)

      const events = await collect(handle)
      expect(ofKind(events, TurnEventKind.TurnFailed)).toEqual([
        {
          kind: TurnEventKind.TurnFailed,
          message: "Hermes could not complete this turn.",
          code: "HGW_PROVIDER_RUN_FAILED",
        },
      ])
      expect(log.warn).toHaveBeenCalledWith(
        expect.objectContaining({ failureReason: "queued-turn-not-started" }),
        "hermes.turn.failed"
      )
      // The Session fence is released, so the next Send is admitted.
      await expect(
        engine.start(scope, input({ turnId: "run-2" }))
      ).resolves.toBeDefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it("does not carry a superseded turn's error into the turn that follows", async () => {
    vi.useFakeTimers()
    try {
      let reads = 0
      const { engine, publish } = liveEngine({
        // Only the pre-submit gate answers; every later read is an outage, so
        // the advisory error frame is never reconciled by a status read.
        status: async () => {
          reads += 1
          if (reads === 1) return "idle"
          throw new HermesUnavailableError()
        },
        redirect: async () => ({ status: "queued" as const }),
      })
      const handle = await engine.start(scope, input())
      const previous = nativeTurn("stored-session", 1)
      publish(previous.messageStart("reply-before"))
      publish(previous.delta("Before"))

      await expect(
        handle.steer?.({ requestId: "queue-1", text: "Correction" })
      ).resolves.toBe("queued")
      publish(previous.error("model switch rejected"))
      publish(previous.complete("reply-before", "Before"))
      publish(previous.idle())
      // The queued correction is the turn this run follows from here.
      publish(previous.messageStart("reply-after"))
      publish(previous.delta("After"))
      publish(previous.idle())

      const events = await collect(handle)
      expect(ofKind(events, TurnEventKind.TurnFailed)).toEqual([])
      expect(ofKind(events, TurnEventKind.TurnEnded)).toEqual([
        { kind: TurnEventKind.TurnEnded },
      ])
      expect(events).toContainEqual({
        kind: TurnEventKind.MessageChunk,
        messageId: "run-1:assistant-2",
        text: "After",
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it("waits for a catch-up page before a status read may settle the turn", async () => {
    let announceCatchUp!: () => void
    const catchUpStarted = new Promise<void>((resolve) => {
      announceCatchUp = resolve
    })
    let releasePage!: (recovery: HermesRecovery) => void
    const page = new Promise<HermesRecovery>((resolve) => {
      releasePage = resolve
    })
    const cursors: number[] = []
    let reads = 0
    const { engine, publish } = liveEngine({
      // The read the error frame reconciles answers only once the catch-up for
      // the hole is already in flight.
      status: async () => {
        reads += 1
        if (reads > 1) await catchUpStarted
        return "idle"
      },
      replay: async (_scope: HermesTurnScope, after: number) => {
        cursors.push(after)
        announceCatchUp()
        return page
      },
    })
    const handle = await engine.start(scope, input())
    const turn = nativeTurn("stored-session", 1)
    publish(turn.messageStart("msg-1"))
    publish(turn.error("provider hiccup"))
    const completion = turn.complete("msg-1", "Done")
    // The next live frame skips the completion, so the ring is read once.
    publish(turn.delta("ignored"))

    releasePage({
      epoch: "epoch-1",
      lastSeen: completion.seq,
      truncated: false,
      events: [completion],
    })
    const events = await collect(handle)

    expect(cursors).toEqual([2])
    expect(ofKind(events, TurnEventKind.TurnFailed)).toEqual([])
    expect(ofKind(events, TurnEventKind.TurnEnded)).toEqual([
      { kind: TurnEventKind.TurnEnded, stopReason: StopReason.EndTurn },
    ])
  })

  it("keeps a Stop-uncertain run reconcilable instead of overflowing it", async () => {
    const { engine, publish } = liveEngine({
      interrupt: async () => {
        throw new HermesUnavailableError()
        return "interrupted" as const
      },
    })
    const handle = await engine.start(scope, input())
    let settled = false
    void handle.settled.then(() => {
      settled = true
    })

    await expect(handle.stop()).rejects.toMatchObject({
      code: "HGW_STOP_UNCERTAIN",
    })
    const turn = nativeTurn("stored-session", 1)
    publish(turn.messageStart("msg-1"))
    for (let index = 0; index < 5_000; index += 1) publish(turn.delta("chunk"))
    await Promise.resolve()
    await Promise.resolve()

    // Nothing was published into the closed stream, so no overflow settled the
    // run and released the Session fence without a reconcile.
    expect(settled).toBe(false)
    await expect(
      engine.recover(scope, {
        sessionId: scope.sessionId,
        turnId: "run-1",
        position: hermesRecoveryToken.mint({ epoch: "epoch-1", lastSeen: 1 }),
      })
    ).resolves.toBeDefined()
  })

  it("replays the frames a Stop-uncertain run stopped consuming", async () => {
    const turn = nativeTurn("stored-session", 1)
    const frames = [
      turn.messageStart("msg-1"),
      turn.delta("After the Stop"),
      turn.complete("msg-1", "After the Stop"),
    ]
    const { engine, publish } = liveEngine({
      interrupt: async () => {
        throw new HermesUnavailableError()
      },
      replay: async (_scope, after) => ({
        epoch: "epoch-1",
        lastSeen: 3,
        truncated: false,
        events: frames.filter((frame) => frame.seq > after),
      }),
    })
    const handle = await engine.start(scope, input())

    await expect(handle.stop()).rejects.toMatchObject({
      code: "HGW_STOP_UNCERTAIN",
    })
    for (const frame of frames) publish(frame)

    // The observer was released, so the cursor stayed at the last frame this
    // run delivered: nothing published after the Stop was consumed and lost.
    expect(hermesRecoveryToken.read(handle.recoveryPosition())).toEqual({
      epoch: "epoch-1",
      lastSeen: 0,
    })
    const recovered = await collect(
      await engine.recover(scope, {
        sessionId: scope.sessionId,
        turnId: "run-1",
      })
    )

    expect(eventKinds(recovered)).toEqual([
      TurnEventKind.TurnStarted,
      TurnEventKind.MessageChunk,
      TurnEventKind.TurnEnded,
    ])
  })

  it("catches up when a replayed page stops short of the reported watermark", async () => {
    const turn = nativeTurn("stored-session", 6)
    const start = turn.messageStart("msg-1")
    const first = turn.delta("Hello")
    const second = turn.delta(" there")
    const completion = turn.complete("msg-1", "Hello there")
    const cursors: number[] = []
    const { engine, publish } = liveEngine({
      replay: async (_scope: HermesTurnScope, after: number) => {
        cursors.push(after)
        // Hermes reports a watermark of 9 but returns only seq 6 first.
        return {
          epoch: "epoch-1",
          lastSeen: completion.seq,
          truncated: false,
          events: after === 5 ? [start] : [first, second, completion],
        }
      },
    })

    const handle = await engine.recover(scope, {
      sessionId: scope.sessionId,
      turnId: "run-1",
      position: hermesRecoveryToken.mint({ epoch: "epoch-1", lastSeen: 5 }),
    })
    publish(turn.idle())
    const events = await collect(handle)

    // The watermark advanced only to the frame the page carried, so 7..9 were
    // read rather than silently skipped.
    expect(cursors).toEqual([5, start.seq])
    expect(
      ofKind(events, TurnEventKind.MessageChunk).map(
        (event) => (event as { text: string }).text
      )
    ).toEqual(["Hello", " there"])
    expect(ofKind(events, TurnEventKind.TurnFailed)).toEqual([])
  })
})

/**
 * One tool call, projected twice: once as it streams live through the engine and
 * once as `history.ts` refreshes it from the authoritative durable rows. Both
 * paths must agree on the public tool name, arguments, error classification,
 * result content and artifact descriptors, so a change to either alone fails
 * here.
 */
describe("live and refreshed Hermes tool projection agree", () => {
  type ParityCall = {
    toolCallId: string
    name: string
    args: Record<string, unknown>
    result: unknown
    isError?: boolean
    /**
     * The tool name Hermes records on the durable result row. It names the
     * selected tool for a `tool_call` bridge call, so it may differ from the
     * name the assistant row and the live frames carry.
     */
    resultName?: string
  }

  type ToolProjection = {
    toolName: string
    args: unknown
    argsText: string
    result: unknown
    resultText: string
    artifacts: unknown[]
    isError: boolean
    toolKind: unknown
    locations: unknown
    diffs: unknown
  }

  async function liveProjection(call: ParityCall): Promise<ToolProjection> {
    const events = await streamedTurn((turn) => [
      turn.messageStart("message-parity"),
      turn.toolStart(call.toolCallId, call.name, call.args),
      turn.toolComplete(call.toolCallId, call.name, call.result, call.isError),
      turn.complete("message-parity", ""),
      turn.idle(),
    ])
    const forCall = (kind: TurnEventKind) =>
      ofKind(events, kind).find(
        (event) =>
          (event as { toolCallId?: unknown }).toolCallId === call.toolCallId
      ) as Record<string, unknown> | undefined
    const argsText = String(
      forCall(TurnEventKind.ToolCallInputChunk)?.delta ?? ""
    )
    const resultText = String(
      forCall(TurnEventKind.ToolCallFinished)?.output ?? ""
    )
    return {
      toolName: String(forCall(TurnEventKind.ToolCallStarted)?.title ?? ""),
      args: JSON.parse(argsText || "null"),
      argsText,
      result: JSON.parse(resultText || "null"),
      resultText,
      artifacts: ofKind(events, TurnEventKind.ArtifactPublished).map(
        (event) => (event as { artifact: unknown }).artifact
      ),
      isError: forCall(TurnEventKind.ToolCallFinished)?.failed === true,
      toolKind: forCall(TurnEventKind.ToolCallStarted)?.toolKind,
      locations: forCall(TurnEventKind.ToolCallStarted)?.locations,
      diffs: forCall(TurnEventKind.ToolCallFinished)?.diffs,
    }
  }

  function refreshedProjection(call: ParityCall): ToolProjection {
    const messages = projectHermesHistory([
      assistantToolCall("assistant-parity", [
        { toolCallId: call.toolCallId, name: call.name, args: call.args },
      ]),
      toolRow(
        call.toolCallId,
        call.resultName ?? call.name,
        call.result,
        call.isError
      ),
    ])
    const parts = (messages[0]?.content ?? []) as unknown as Record<
      string,
      unknown
    >[]
    const part = parts.find(
      (candidate) =>
        candidate.type === "tool-call" &&
        candidate.toolCallId === call.toolCallId
    )
    return {
      toolName: String(part?.toolName ?? ""),
      args: part?.args ?? null,
      argsText: String(part?.argsText ?? ""),
      result: part?.result ?? null,
      resultText: JSON.stringify(part?.result ?? null),
      artifacts: parts
        .filter(
          (candidate) =>
            candidate.type === "data" && candidate.name === "hgw.artifact"
        )
        .map((candidate) => candidate.data),
      isError: part?.isError === true,
      toolKind: part?.kind,
      locations: part?.locations,
      diffs: part?.diffs,
    }
  }

  /** Projects `call` both ways and requires the two projections to agree. */
  async function parity(call: ParityCall) {
    const live = await liveProjection(call)
    expect(live).toEqual(refreshedProjection(call))
    return live
  }

  const path = "/workspace/app/notes.md"
  const audio = "/home/alice/voice-memos/out/brief.mp3"

  /**
   * Each row: the call, what the agreed projection must hold (compared with
   * `toEqual` field by field), and a native value it must never disclose.
   */
  it.each<[string, ParityCall, Partial<ToolProjection>, string?]>([
    [
      "projects a public file edit's kind, location, and diff identically",
      {
        toolCallId: "edit-parity",
        name: "patch",
        args: { path, old_string: "old", new_string: "new" },
        result: {
          success: true,
          diff: `--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+new\n`,
          files_modified: [path],
        },
      },
      {
        toolKind: ToolKind.Edit,
        locations: [{ path }],
        diffs: [
          expect.objectContaining({
            changes: [expect.objectContaining({ operation: "modify", path })],
          }),
        ],
      },
    ],
    [
      "names mcp__aos_ui__render_chart by its bare aos-ui tool identically",
      {
        toolCallId: "render-chart-parity",
        name: "mcp__aos_ui__render_chart",
        args: { title: "Quarter" },
        result: { result: "Quarter is ready for display." },
      },
      { toolName: "render_chart" },
    ],
    [
      "publishes no artifact from a text_to_speech receipt, live or replayed",
      {
        toolCallId: "tts-parity",
        name: "text_to_speech",
        args: { text: "Quarterly update" },
        result: {
          success: true,
          file_path: audio,
          file_paths: [audio],
          media_tag: `MEDIA:${audio}`,
          provider: "edge",
        },
      },
      { isError: false, result: { status: "completed" }, artifacts: [] },
      audio,
    ],
    [
      "projects a batched clarification and its recorded answers identically",
      {
        toolCallId: "clarify-parity",
        name: "clarify",
        args: {
          questions: [
            {
              question: "Where do you live?",
              choices: ["Jerusalem", "Tel Aviv"],
              multi_select: false,
            },
          ],
        },
        result: {
          responses: [
            {
              question: "Where do you live?",
              choices_offered: ["Jerusalem", "Tel Aviv"],
              user_response: JSON.stringify(["Jerusalem"]),
            },
          ],
        },
      },
      {
        toolName: "question",
        args: {
          question: "1 question",
          questions: [
            {
              question: "Where do you live?",
              options: ["Jerusalem", "Tel Aviv"],
              allowFreeform: false,
              multiple: false,
            },
          ],
          allowFreeform: true,
        },
        result: {
          status: "answered",
          responses: [
            { question: "Where do you live?", answers: ["Jerusalem"] },
          ],
        },
      },
    ],
    [
      "normalizes a freeform clarification identically",
      {
        toolCallId: "clarify-freeform-parity",
        name: "clarify",
        args: { question: "Anything else?" },
        result: {
          responses: [
            { question: "Anything else?", user_response: "Ship it tomorrow" },
          ],
        },
      },
      {
        toolName: "question",
        args: {
          question: "Anything else?",
          allowFreeform: true,
          multiple: false,
        },
        result: {
          status: "answered",
          responses: [
            { question: "Anything else?", answers: ["Ship it tomorrow"] },
          ],
        },
      },
    ],
    [
      "applies the delegate_subagent description fallback identically",
      {
        toolCallId: "delegate-parity",
        name: "delegate_task",
        args: { goal: "Inspect the ledger" },
        result: { ok: true },
      },
      {
        toolName: "delegate_subagent",
        args: { goal: "Inspect the ledger", description: "Inspect the ledger" },
        result: { ok: true },
      },
    ],
    [
      "unwraps a tool-search bridge call identically",
      {
        toolCallId: "bridge-parity",
        name: "tool_call",
        args: { name: "read_file", arguments: '{"path":"report.txt"}' },
        result: "contents",
        resultName: "read_file",
      },
      {
        toolName: "read_file",
        toolKind: ToolKind.Read,
        args: { path: "report.txt" },
      },
    ],
    [
      "keeps an oversized bridge envelope unwrapped identically",
      {
        toolCallId: "bridge-oversized-parity",
        name: "tool_call",
        args: {
          name: "read_file",
          arguments: JSON.stringify({ note: "x".repeat(70_000) }),
        },
        result: "contents",
      },
      { toolName: "tool_call" },
    ],
  ])("%s", async (_, call, expected, undisclosed) => {
    const projection = await parity(call)

    for (const [field, value] of Object.entries(expected))
      expect(projection[field as keyof ToolProjection]).toEqual(value)
    if (undisclosed)
      expect(JSON.stringify(projection)).not.toContain(undisclosed)
  })

  it("publishes an assistant MEDIA line as the artifact history restores, and streams it as text when media artifacts are off", async () => {
    const text = "Your chart:\nMEDIA:/home/alice/reports/chart.png\nDone."
    const published = new HermesPublishedArtifacts()
    async function mediaTurn(mediaArtifacts: boolean) {
      const attachment = observation()
      const engine = new HermesTurnEngine(
        runtime({
          subscribe: attachment.subscribe,
          submit: async () => {
            const turn = nativeTurn("stored-session", 1)
            for (const frame of [
              turn.messageStart("message-media-line"),
              turn.delta(text.slice(0, 20)),
              turn.delta(text.slice(20)),
              turn.complete("message-media-line", text),
              turn.idle(),
            ])
              attachment.publish("stored-session", frame)
            return accepted
          },
        }),
        { publishedArtifacts: published, media: { mediaArtifacts } }
      )
      const events = await collect(await engine.start(scope, input()))
      const live = ofKind(events, TurnEventKind.ArtifactPublished).map(
        (event) => (event as { artifact: unknown }).artifact
      )
      const streamed = ofKind(events, TurnEventKind.MessageChunk)
        .map((event) => (event as { text: string }).text)
        .join("")
      return { events, live, streamed }
    }

    const off = await mediaTurn(false)
    expect(off.streamed).toBe(text)
    expect(off.live).toEqual([])

    const { events, live, streamed } = await mediaTurn(true)
    const [message] = projectHermesHistory([
      { id: "assistant-media-line", role: "assistant", content: text },
    ])

    expect(streamed).toBe("Your chart:\nDone.")
    expect(message?.content).toEqual([
      { type: "text", text: "Your chart:\nDone." },
      { type: "data", name: "hgw.artifact", data: live[0] },
    ])
    expect(live).toMatchObject([
      { filename: "chart.png", mimeType: "image/png" },
    ])
    // Readable before Hermes saves the assistant row that names it.
    expect(published.find(scope, (live[0] as { id: string }).id)).toEqual({
      reference: "/home/alice/reports/chart.png",
      filename: "chart.png",
    })
    expect(JSON.stringify(events)).not.toContain("/home/alice")
  })
})

describe("Hermes native provider facts", () => {
  const openrouter = { provider: "openrouter", model: "anthropic/claude-safe" }

  /** Runs one turn over `frames`, on a Session Hermes reports running `info`. */
  function turnEvents(
    frames: (t: NativeTurnBuilder) => unknown[],
    info: unknown = openrouter
  ) {
    return streamedTurn(frames, {
      resume: async () => ({
        liveSessionId: "stored-session",
        running: false,
        info,
      }),
    })
  }

  it("ends the turn with cache usage and the cost Hermes priced it at", async () => {
    const events = await turnEvents((t) => [
      t.messageStart("m1"),
      t.frame("message.complete", {
        message_id: "m1",
        text: "",
        status: "complete",
        usage: {
          input: 10,
          output: 4,
          cache_read: 6,
          cache_write: 2,
          cost_usd: 0.0125,
        },
      }),
    ])

    expect(events.at(-1)).toEqual({
      kind: TurnEventKind.TurnEnded,
      stopReason: StopReason.EndTurn,
      usage: [
        {
          inputTokens: 10,
          outputTokens: 4,
          cachedInputTokens: 6,
          cachedWriteTokens: 2,
        },
      ],
      cost: { amount: 0.0125, currency: "USD" },
    })
  })

  it("names the Session's provider and model on a failed turn", async () => {
    const events = await turnEvents((t) => [
      t.messageStart("m1"),
      t.complete("m1", "", "error"),
      t.idle(),
    ])

    expect(ofKind(events, TurnEventKind.TurnFailed)).toMatchObject([
      { provider: "openrouter", model: "anthropic/claude-safe" },
    ])
  })

  it("reports a model change as the id the model option carries, named as the catalog names it", async () => {
    const events = await turnEvents((t) => [
      t.frame("session.info", openrouter),
      t.messageStart("m1"),
      t.frame("session.info", { provider: "openrouter", model: "gpt-safe" }),
      t.complete("m1", ""),
    ])

    expect(ofKind(events, TurnEventKind.ModelChanged)).toEqual([
      {
        kind: TurnEventKind.ModelChanged,
        modelId: JSON.stringify(["openrouter", "gpt-safe"]),
        label: "gpt-safe",
        group: "openrouter",
      },
    ])
  })

  it("names, kinds, locates, and times a file edit and carries its diff", async () => {
    const path = "/workspace/app/notes.md"
    const diff = `--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+new\n`
    const events = await turnEvents((t) => [
      t.messageStart("m1"),
      t.toolStart("edit-1", "patch", { path, old_string: "old" }),
      t.frame("tool.complete", {
        tool_id: "edit-1",
        name: "patch",
        result: JSON.stringify({
          success: true,
          diff,
          files_modified: [path],
        }),
        duration_s: 1.2346,
      }),
      t.complete("m1", ""),
    ])

    expect(ofKind(events, TurnEventKind.ToolCallStarted)).toEqual([
      {
        kind: TurnEventKind.ToolCallStarted,
        toolCallId: "edit-1",
        title: "patch",
        name: "patch",
        toolKind: ToolKind.Edit,
        locations: [{ path }],
        parentMessageId: "run-1:assistant-1",
      },
    ])
    expect(ofKind(events, TurnEventKind.ToolCallFinished)).toMatchObject([
      {
        toolCallId: "edit-1",
        failed: false,
        durationMs: 1235,
        diffs: [
          {
            changes: [{ operation: "modify", path }],
            patch: diff,
          },
        ],
      },
    ])
  })

  it("locates and diffs an edit under the operator's home directory", async () => {
    const path = "/home/operator/project/notes.md"
    const diff = `--- a${path}\n+++ b${path}\n@@ -1 +1 @@\n-old\n+new\n`
    const events = await turnEvents((t) => [
      t.messageStart("m1"),
      t.toolStart("edit-1", "patch", { path, old_string: "old" }),
      t.toolComplete("edit-1", "patch", {
        success: true,
        diff,
        files_modified: [path],
      }),
      t.complete("m1", ""),
    ])

    expect(ofKind(events, TurnEventKind.ToolCallStarted)).toMatchObject([
      { toolCallId: "edit-1", locations: [{ path }] },
    ])
    expect(ofKind(events, TurnEventKind.ToolCallFinished)).toMatchObject([
      {
        toolCallId: "edit-1",
        diffs: [{ changes: [{ operation: "modify", path }], patch: diff }],
      },
    ])
  })

  // `terminal.close` closes a desktop tab and leaves the process running
  // (`request_close_terminal`, `tools/process_registry.py`).
  it("streams a background process as the terminal of its call, which a closed tab does not end", async () => {
    const events = await turnEvents((t) => [
      t.messageStart("m1"),
      t.toolStart("run-1", "terminal", {
        command: "npm run dev",
        background: true,
      }),
      // Hermes restates the call's arguments when it completes.
      t.frame("tool.complete", {
        tool_id: "run-1",
        name: "terminal",
        args: { command: "npm run dev", background: true },
        result: JSON.stringify({
          output: "Background process started",
          session_id: "proc_1",
          pid: 7,
          exit_code: 0,
        }),
      }),
      t.frame("agent.terminal.output", {
        process_id: "proc_1",
        chunk: "\u001b[32mready\u001b[0m\n",
      }),
      t.frame("agent.terminal.output", { process_id: "proc_2", chunk: "x" }),
      t.frame("terminal.close", { process_id: "proc_1" }),
      t.complete("m1", ""),
    ])

    const terminal = { terminalId: "run-1:terminal", toolCallId: "run-1" }
    expect(ofKind(events, TurnEventKind.TerminalOutput)).toEqual([
      {
        kind: TurnEventKind.TerminalOutput,
        ...terminal,
        command: "npm run dev",
      },
      { kind: TurnEventKind.TerminalOutput, ...terminal, data: "ready\n" },
    ])
    const kinds = events.map((event) => (event as { kind: string }).kind)
    expect(kinds.indexOf(TurnEventKind.TerminalOutput)).toBeLessThan(
      kinds.indexOf(TurnEventKind.ToolCallFinished)
    )
  })

  it("reports one compaction per compacting run of status updates", async () => {
    const events = await turnEvents((t) => [
      t.messageStart("m1"),
      t.frame("status.update", { kind: "compacting", text: "Compacting" }),
      t.frame("status.update", { kind: "compacting", text: "Compacting" }),
      t.frame("status.update", { kind: "compacted", text: "Done" }),
      t.frame("status.update", { kind: "compacting", text: "Compacting" }),
      t.frame("status.update", { kind: "compacted", text: "Done" }),
      t.complete("m1", ""),
    ])

    expect(ofKind(events, TurnEventKind.CompactionUpdated)).toEqual([
      {
        kind: TurnEventKind.CompactionUpdated,
        compactionId: "run-1:compaction:1",
        status: "started",
      },
      {
        kind: TurnEventKind.CompactionUpdated,
        compactionId: "run-1:compaction:1",
        status: "completed",
      },
      {
        kind: TurnEventKind.CompactionUpdated,
        compactionId: "run-1:compaction:2",
        status: "started",
      },
      {
        kind: TurnEventKind.CompactionUpdated,
        compactionId: "run-1:compaction:2",
        status: "completed",
      },
    ])
  })

  it("cancels a compaction Hermes never confirmed when the turn ends", async () => {
    // Hermes' gateway tags a threshold notice as `compacting` and never
    // follows it with `compacted`.
    const events = await turnEvents((t) => [
      t.frame("status.update", {
        kind: "compacting",
        text: "Auto-compaction was raised to 85% before summarizing.",
      }),
      t.messageStart("m1"),
      t.complete("m1", "Done"),
    ])

    expect(ofKind(events, TurnEventKind.CompactionUpdated)).toEqual([
      {
        kind: TurnEventKind.CompactionUpdated,
        compactionId: "run-1:compaction:1",
        status: "started",
      },
      {
        kind: TurnEventKind.CompactionUpdated,
        compactionId: "run-1:compaction:1",
        status: "cancelled",
      },
    ])
    const kinds = events.map((event) => (event as { kind: string }).kind)
    expect(kinds.lastIndexOf(TurnEventKind.CompactionUpdated)).toBeLessThan(
      kinds.indexOf(TurnEventKind.TurnEnded)
    )
  })
})

describe("Hermes child Sessions", () => {
  const CHILD = "20261013_101500_c0ffee"
  const GRANDCHILD = "20261013_101530_beef01"

  /** Rows of the child's stored transcript, as `session.transcript` pages them. */
  const PROMPT = {
    role: "user",
    text: "Inspect the notes",
    row_id: 151,
    timestamp: 1_796_306_035.1,
    row_kind: "message",
  }
  const CALL = {
    role: "tool",
    name: "read_file",
    context: "notes.md",
    tool_call_id: "call-read",
    timestamp: 1_796_306_037.6,
    args: { path: "notes.md" },
    row_kind: "message",
  }
  const reply = (text: string, row_id: number, timestamp: number) => ({
    role: "assistant",
    text,
    row_id,
    timestamp,
    row_kind: "message",
  })

  /**
   * A child's stored transcript as Hermes pages it: two rows a page, a cursor
   * naming how many rows its reader holds, read on until a page is empty. A
   * rewrite (a compaction, under new row ids) makes a cursor from before it
   * start again from the first page.
   */
  function storedTranscript() {
    let rows: Record<string, unknown>[] = []
    let version = 0
    const reads: { subagentId: string; cursor?: string }[] = []
    return {
      reads,
      write(...more: Record<string, unknown>[]) {
        rows.push(...more)
      },
      rewrite(next: Record<string, unknown>[]) {
        rows = next
        version += 1
      },
      read: async (
        _scope: HermesTurnScope,
        subagentId: string,
        cursor?: string
      ) => {
        reads.push({ subagentId, ...(cursor === undefined ? {} : { cursor }) })
        const [from, held] = cursor?.split(":").map(Number) ?? [version, 0]
        const start = from === version ? held! : 0
        const page = rows.slice(start, start + 2)
        return { rows: page, cursor: `${version}:${start + page.length}` }
      },
    }
  }

  /** A run whose child's transcript the test writes, as Hermes stores it. */
  function delegating(
    native: Partial<HermesTurnNative> = {},
    options: { log?: HermesLog; childSessions?: HermesChildSessions } = {}
  ) {
    const transcript = storedTranscript()
    const interrupts: [string, string][] = []
    const attachment = observation()
    const engine = new HermesTurnEngine(
      runtime({
        subscribe: attachment.subscribe,
        childTranscript: transcript.read,
        interruptChild: async ({ providerSessionId }, subagentId) => {
          interrupts.push([providerSessionId, subagentId])
        },
        ...native,
      }),
      options
    )
    return {
      engine,
      transcript,
      interrupts,
      publish: (event: unknown) => attachment.publish("stored-session", event),
    }
  }

  /** What every `subagent.*` frame of the child the turn delegates to names. */
  const IDENTITY = {
    subagent_id: "sa-0-1",
    child_session_id: CHILD,
    goal: "Inspect the notes\nRead every page.",
    depth: 0,
    model: "claude-safe",
    task_index: 0,
    task_count: 1,
  }

  /** `subagent.start` of the child the turn delegates to. */
  const started = (
    t: NativeTurnBuilder,
    fields: Record<string, unknown> = {}
  ) => t.frame("subagent.start", { ...IDENTITY, ...fields })

  /** Every event naming `id`, past the call that spawned it. */
  const naming = (events: readonly TurnEvent[], id: string) =>
    events.filter(
      (event) =>
        JSON.stringify(event).includes(id) &&
        event.kind !== TurnEventKind.ToolCallStarted &&
        event.kind !== TurnEventKind.ToolCallFinished
    )

  /** The events of `id`'s own stream. */
  const own = (events: readonly TurnEvent[], id = CHILD) =>
    ofKind(events, TurnEventKind.ChildSessionEvent).flatMap(
      ({ childSessionId, event }) => (childSessionId === id ? [event] : [])
    )

  it("announces a child from the parent's stream, then shows each row of its transcript once and in order", async () => {
    const clock = useFakeClock()
    const { engine, publish, transcript } = delegating()
    const handle = await engine.start(scope, input())
    const t = nativeTurn("stored-session", 1)
    publish(t.messageStart("m1"))
    publish(t.toolStart("delegate-1", "delegate_task", { goal: "Inspect" }))
    transcript.write(PROMPT)
    publish(started(t))
    await clock.advance(0)
    transcript.write(CALL)
    publish(t.frame("subagent.tool", { ...IDENTITY, tool_name: "read_file" }))
    publish(t.frame("subagent.thinking", IDENTITY))
    // Reads that find nothing new show nothing again.
    await clock.advance(CHILD_TRANSCRIPT_READ_MS * 3)
    // Its reply is stored as Hermes completes it, which only a read after
    // the completion shows.
    transcript.write(reply("child", 155, 1_796_306_048.4))
    publish(t.frame("subagent.progress", { ...IDENTITY, text: "read_file" }))
    publish(
      t.frame("subagent.complete", {
        ...IDENTITY,
        status: "completed",
        summary: "child",
        input_tokens: 30,
        output_tokens: 12,
        duration_seconds: 2.5,
        files_read: ["/workspace/notes.md", "notes.md"],
      })
    )
    await clock.advance(0)
    const reads = transcript.reads.length
    await clock.advance(CHILD_TRANSCRIPT_READ_MS * 3)
    // Reading stopped with the read after the completion.
    expect(transcript.reads).toHaveLength(reads)
    publish(t.toolComplete("delegate-1", "delegate_task", { results: [] }))
    publish(t.complete("m1", "Done."))
    const events = await collect(handle)

    expect(naming(events, CHILD)[0]).toEqual({
      kind: TurnEventKind.ChildSessionUpdated,
      childSessionId: CHILD,
      toolCallId: "delegate-1",
      title: "Inspect the notes",
      description: "Inspect the notes\nRead every page.",
      status: "running",
      cancellable: true,
      model: "claude-safe",
    })
    // Its responses are numbered from its prompt's row, as history numbers
    // them: the call opens the first, the prose after it the second.
    expect(own(events)).toEqual([
      { kind: TurnEventKind.TurnStarted },
      {
        kind: TurnEventKind.ToolCallStarted,
        toolCallId: "call-read",
        title: "read_file",
        name: "read_file",
        toolKind: ToolKind.Read,
        parentMessageId: "hermes-row-151-1",
      },
      {
        kind: TurnEventKind.ToolCallInputChunk,
        toolCallId: "call-read",
        delta: JSON.stringify({ path: "notes.md" }),
      },
      { kind: TurnEventKind.ToolCallInputEnded, toolCallId: "call-read" },
      {
        kind: TurnEventKind.ToolCallFinished,
        toolCallId: "call-read",
        output: JSON.stringify({ status: "completed" }),
        failed: false,
      },
      {
        kind: TurnEventKind.MessageChunk,
        messageId: "hermes-row-151-2",
        text: "child",
      },
      {
        kind: TurnEventKind.TurnEnded,
        stopReason: StopReason.EndTurn,
        usage: [{ model: "claude-safe", inputTokens: 30, outputTokens: 12 }],
      },
    ])
    // Its progress changed nothing the announcement had not said.
    expect(ofKind(events, TurnEventKind.ChildSessionUpdated)).toEqual([
      naming(events, CHILD)[0],
      {
        kind: TurnEventKind.ChildSessionUpdated,
        childSessionId: CHILD,
        status: "idle",
        model: "claude-safe",
        summary: "child",
        durationMs: 2500,
        filesRead: ["/workspace/notes.md"],
      },
    ])
    expect(transcript.reads.slice(0, 2)).toEqual([
      { subagentId: "sa-0-1" },
      { subagentId: "sa-0-1", cursor: "0:1" },
    ])
  })

  it("shows a page that starts the transcript again without a row it already showed", async () => {
    const clock = useFakeClock()
    const { engine, publish, transcript } = delegating()
    const handle = await engine.start(scope, input())
    const t = nativeTurn("stored-session", 1)
    publish(t.messageStart("m1"))
    const first = reply("First.", 152, 1_796_306_036.2)
    transcript.write(PROMPT, first)
    publish(started(t))
    await clock.advance(0)
    // A compaction rewrote the rows under new ids, and the child went on.
    transcript.rewrite([
      { ...PROMPT, row_id: 201 },
      { ...first, row_id: 202 },
      reply("Second.", 203, 1_796_306_039.9),
    ])
    await clock.advance(CHILD_TRANSCRIPT_READ_MS)
    publish(t.frame("subagent.complete", { ...IDENTITY, status: "completed" }))
    await clock.advance(0)
    publish(t.complete("m1", ""))
    const events = await collect(handle)

    expect(
      own(events).flatMap((event) =>
        event.kind === TurnEventKind.MessageChunk ? [event] : []
      )
    ).toEqual([
      {
        kind: TurnEventKind.MessageChunk,
        messageId: "hermes-row-151-1",
        text: "First.",
      },
      {
        kind: TurnEventKind.MessageChunk,
        messageId: "hermes-row-151-1",
        text: "Second.",
      },
    ])
  })

  // Nothing follows a child past its parent's turn: one still at work then is
  // reported unobserved, with nothing left to stop it by, and read no more.
  it("reports a child still at work when the turn ends as unknown, no longer cancellable, and stops reading it", async () => {
    const clock = useFakeClock()
    const { engine, publish, transcript } = delegating()
    const handle = await engine.start(scope, input())
    const t = nativeTurn("stored-session", 1)
    publish(t.messageStart("m1"))
    publish(t.toolStart("delegate-1", "delegate_task", { goal: "Inspect" }))
    publish(started(t))
    await clock.advance(CHILD_TRANSCRIPT_READ_MS)
    publish(t.toolComplete("delegate-1", "delegate_task", { results: [] }))
    publish(t.complete("m1", "Done."))
    const events = await collect(handle)
    const reads = transcript.reads.length
    await clock.advance(CHILD_TRANSCRIPT_READ_MS * 3)

    const reports = ofKind(events, TurnEventKind.ChildSessionUpdated)
    expect(reports.at(-1)).toEqual({
      kind: TurnEventKind.ChildSessionUpdated,
      childSessionId: CHILD,
      status: ChildSessionStatus.Unknown,
      cancellable: false,
    })
    expect(events.indexOf(reports.at(-1)!)).toBeLessThan(
      events.findIndex((event) => event.kind === TurnEventKind.TurnEnded)
    )
    expect(reads).toBe(2)
    expect(transcript.reads).toHaveLength(reads)
  })

  /**
   * A turn whose child is still at work when it ends, on a Session someone
   * watches: every observer of the parent's live Session sees its frames.
   * The turn's frames name its admission. The turn completes, or ends as a
   * Stop ends it when `stopped`.
   */
  async function outlived({
    stopped = false,
    childSessions,
  }: { stopped?: boolean; childSessions?: HermesChildSessions } = {}) {
    const clock = useFakeClock()
    const observers = new Map<string, Set<AttachmentObserver>>()
    let latestSeq = 0
    const publish = (event: NativeFrame) => {
      latestSeq = Math.max(latestSeq, event.seq)
      for (const observer of observers.get("stored-session") ?? [])
        observer({ kind: "event", event })
    }
    const delegation = delegating(
      {
        submit: async () => ({
          acknowledgement: "accepted",
          admissionId: "admission-1",
        }),
        // A later turn attaches where the Session's frames reached.
        cursor: async () => ({ epoch: "epoch-1", latestSeq }),
        subscribe: async ({ providerSessionId }, observer) => {
          const live = observers.get(providerSessionId) ?? new Set()
          observers.set(providerSessionId, live.add(observer))
          return () => {
            live.delete(observer)
          }
        },
      },
      { childSessions }
    )
    const listener = {
      onTurn: vi.fn(),
      onError: vi.fn(),
      onChild: vi.fn<NonNullable<ServerTurnListener["onChild"]>>(),
    }
    const unwatch = delegation.engine.subscribeTurns(scope, listener)
    await clock.advance(0)
    expect(observers.get("stored-session")?.size).toBe(1)
    const turnInput = input()
    const handle = await delegation.engine.start(scope, turnInput)
    const t = nativeTurn("stored-session", 1)
    const admitted = (frame: NativeFrame) =>
      publish({ ...frame, admission_id: "admission-1" } as NativeFrame)
    admitted(t.messageStart("m1"))
    admitted(t.toolStart("delegate-1", "delegate_task", { goal: "Inspect" }))
    delegation.transcript.write(PROMPT)
    admitted(started(t))
    await clock.advance(0)
    admitted(t.toolComplete("delegate-1", "delegate_task", { results: [] }))
    if (stopped) {
      await handle.stop()
      admitted(t.complete("m1", "", "interrupted"))
    } else admitted(t.complete("m1", "Done."))
    const events = await collect(handle)
    return {
      ...delegation,
      clock,
      publish,
      listener,
      unwatch,
      turnId: turnInput.turnId,
      t,
      events,
    }
  }

  // A reload ends the watch that followed the child before the next one
  // begins, so nothing follows it when Hermes completes it.
  it("keeps how Hermes completed a child nothing followed any longer, for a reload", async () => {
    const childSessions = new HermesChildSessions()
    const { engine, publish, clock, t, unwatch } = await outlived({
      childSessions,
    })
    unwatch()
    const status = () => childSessions.childrenOf(scope).map((c) => c.status)
    expect(status()).toEqual([ChildSessionStatus.Unknown])
    engine.subscribeTurns(scope, { onTurn: vi.fn(), onError: vi.fn() })
    await clock.advance(0)
    publish(
      t.frame("subagent.complete", {
        ...IDENTITY,
        status: "completed",
        summary: "Notes read.",
      })
    )
    // One it never announced stays unknown to it.
    publish(
      t.frame("subagent.complete", {
        ...IDENTITY,
        subagent_id: "sa-0-9",
        child_session_id: GRANDCHILD,
        status: "completed",
      })
    )
    await clock.advance(0)

    expect(childSessions.childrenOf(scope)).toEqual([
      expect.objectContaining({
        childSessionId: CHILD,
        status: ChildSessionStatus.Idle,
        summary: "Notes read.",
      }),
    ])
    expect(childSessions.knows(scope, GRANDCHILD)).toBe(false)
  })

  // A background delegation outlives the turn that ran it: while someone
  // watches the Session, its child goes on reporting to it, the parent idle,
  // in frames that name no admission.
  it("follows a child that outlives its turn through the Session to its end while someone watches", async () => {
    const {
      engine,
      transcript,
      interrupts,
      publish,
      listener,
      clock,
      t,
      events,
      ...turn
    } = await outlived()

    expect(JSON.stringify(events)).not.toContain(ChildSessionStatus.Unknown)
    // The Session hears first that the child outlives the turn.
    expect(listener.onChild.mock.calls[0]).toEqual([
      turn.turnId,
      {
        kind: TurnEventKind.ChildSessionUpdated,
        childSessionId: CHILD,
        status: ChildSessionStatus.Running,
      },
    ])
    transcript.write(reply("Still working.", 152, 1_796_306_040.5))
    await clock.advance(CHILD_TRANSCRIPT_READ_MS)
    expect(listener.onChild).toHaveBeenLastCalledWith(turn.turnId, {
      kind: TurnEventKind.ChildSessionEvent,
      childSessionId: CHILD,
      event: {
        kind: TurnEventKind.MessageChunk,
        messageId: "hermes-row-151-1",
        text: "Still working.",
      },
    })
    await engine.stopChild(scope, CHILD)
    expect(interrupts).toEqual([["stored-session", "sa-0-1"]])
    publish(t.frame("subagent.thinking", IDENTITY))
    publish(
      t.frame("subagent.complete", {
        ...IDENTITY,
        status: "interrupted",
        summary: "Still working.",
      })
    )
    await clock.advance(0)
    const reads = transcript.reads.length
    await clock.advance(CHILD_TRANSCRIPT_READ_MS * 3)

    expect(listener.onChild).toHaveBeenCalledWith(
      turn.turnId,
      expect.objectContaining({
        kind: TurnEventKind.ChildSessionUpdated,
        childSessionId: CHILD,
        status: ChildSessionStatus.Cancelled,
      })
    )
    expect(listener.onChild).toHaveBeenLastCalledWith(turn.turnId, {
      kind: TurnEventKind.ChildSessionEvent,
      childSessionId: CHILD,
      event: {
        kind: TurnEventKind.TurnEnded,
        stopReason: StopReason.Cancelled,
      },
    })
    expect(transcript.reads).toHaveLength(reads)
    // Over, the child has nothing left to stop.
    await engine.stopChild(scope, CHILD)
    expect(interrupts).toHaveLength(1)
  })

  // ACP's cancel stops the foreground alone: the parent's Stop asks nothing of
  // a child at work, which goes on as background work until a close stops it
  // by name. (Hermes itself may halt it with the turn; it reports that too.)
  it("asks nothing of a child at work as its parent's turn stops", async () => {
    const { interrupts, listener, turnId, events } = await outlived({
      stopped: true,
    })

    expect(events.at(-1)).toMatchObject({
      kind: TurnEventKind.TurnEnded,
      stopReason: StopReason.Cancelled,
    })
    expect(interrupts).toEqual([])
    expect(listener.onChild).toHaveBeenCalledWith(turnId, {
      kind: TurnEventKind.ChildSessionUpdated,
      childSessionId: CHILD,
      status: ChildSessionStatus.Running,
    })
  })

  // Hermes reports every child on the parent's live Session, whichever turn
  // runs there now: a child an earlier turn spawned is that turn's still.
  it("reports a child that outlived its turn to the Session, not to the next turn", async () => {
    const { engine, publish, listener, clock, t, turnId } = await outlived()
    publish(t.idle())
    const next = await engine.start(scope, input())
    publish(t.messageStart("m2"))
    publish(
      t.frame("subagent.complete", {
        ...IDENTITY,
        status: "completed",
        summary: "Notes read.",
      })
    )
    await clock.advance(0)
    publish(t.complete("m2", "Next."))
    const events = await collect(next)

    expect(ofKind(events, TurnEventKind.ChildSessionUpdated)).toEqual([])
    expect(listener.onChild).toHaveBeenCalledWith(
      turnId,
      expect.objectContaining({
        kind: TurnEventKind.ChildSessionUpdated,
        childSessionId: CHILD,
        status: ChildSessionStatus.Idle,
      })
    )
  })

  describe("a process that outlives its call", () => {
    /**
     * A turn on a Session someone holds, whose `terminal` call starts
     * `npm run dev` as Hermes' background process `proc_1` and returns; the
     * turn ends `afterStart` unless that holds it. `listed` is what Hermes'
     * `process.list` answers at each read.
     */
    async function backgroundProcess(
      afterStart: (t: NativeTurnBuilder) => readonly NativeFrame[] = (t) => [
        t.complete("m1", "Started."),
      ],
      native: Partial<HermesTurnNative> = {},
      options: ConstructorParameters<typeof HermesTurnEngine>[1] = {}
    ) {
      const observers = new Map<string, Set<AttachmentObserver>>()
      let latestSeq = 0
      const publish = (event: NativeFrame) => {
        latestSeq = Math.max(latestSeq, event.seq)
        for (const observer of observers.get("stored-session") ?? [])
          observer({ kind: "event", event })
      }
      const listed: HermesProcess[] = [{ processId: "proc_1", exited: false }]
      const processes = vi.fn(async () => [...listed])
      const killProcess = vi.fn<HermesTurnNative["killProcess"]>(
        async () => undefined
      )
      const engine = new HermesTurnEngine(
        runtime({
          cursor: async () => ({ epoch: "epoch-1", latestSeq }),
          subscribe: async ({ providerSessionId }, observer) => {
            const live = observers.get(providerSessionId) ?? new Set()
            observers.set(providerSessionId, live.add(observer))
            return () => {
              live.delete(observer)
            }
          },
          processes,
          killProcess,
          ...native,
        }),
        options
      )
      const listener = {
        onTurn: vi.fn(),
        onError: vi.fn(),
        onTerminal: vi.fn<NonNullable<ServerTurnListener["onTerminal"]>>(),
      }
      const unsubscribe = engine.subscribeTurns(scope, listener)
      const turnInput = input()
      const handle = await engine.start(scope, turnInput)
      const t = nativeTurn("stored-session", 1)
      const args = { command: "npm run dev", background: true }
      publish(t.messageStart("m1"))
      publish(t.toolStart("run-1", "terminal", args))
      publish(
        t.frame("tool.complete", {
          tool_id: "run-1",
          name: "terminal",
          args,
          result: JSON.stringify({
            output: "Background process started",
            session_id: "proc_1",
            pid: 7,
            exit_code: 0,
          }),
        })
      )
      for (const frame of afterStart(t)) publish(frame)
      return {
        engine,
        handle,
        publish,
        t,
        listed,
        processes,
        killProcess,
        listener,
        unsubscribe,
        turnId: turnInput.turnId,
      }
    }

    const PROCESS_TERMINAL = {
      kind: TurnEventKind.TerminalOutput,
      terminalId: "run-1:terminal",
      toolCallId: "run-1",
    } as const

    // Hermes streams a backgrounded process's output on its Session after the
    // turn, and says it exited only in `process.list`, which Hermes' own
    // desktop reads every five seconds.
    it("follows a process that outlives its turn until Hermes lists it exited, reading its list every five seconds", async () => {
      const clock = useFakeClock()
      const { publish, t, listed, processes, listener, handle, turnId } =
        await backgroundProcess()
      await collect(handle)
      publish(
        t.frame("agent.terminal.output", {
          process_id: "proc_1",
          chunk: "ready\n",
        })
      )
      await clock.advance(PROCESS_POLL_MS - 1)
      expect(processes).not.toHaveBeenCalled()
      await clock.advance(1)
      listed[0] = { processId: "proc_1", exited: true, exitCode: 3 }
      await clock.advance(PROCESS_POLL_MS)
      await clock.advance(PROCESS_POLL_MS * 3)

      expect(listener.onTerminal.mock.calls).toEqual([
        [turnId, { ...PROCESS_TERMINAL, command: "npm run dev" }],
        [turnId, { ...PROCESS_TERMINAL, data: "ready\n" }],
        [turnId, { ...PROCESS_TERMINAL, exit: { exitCode: 3 } }],
      ])
      // Read while it ran, and once to see it exited; nothing is read after.
      expect(processes).toHaveBeenCalledTimes(2)
    })

    it("ends a live turn's terminal in its own stream once Hermes lists the process exited", async () => {
      const clock = useFakeClock()
      const { publish, t, listed, handle, listener } = await backgroundProcess(
        () => []
      )
      listed.length = 0
      await clock.advance(PROCESS_POLL_MS)
      publish(t.complete("m1", "Started."))
      const events = await collect(handle)

      const terminal = ofKind(events, TurnEventKind.TerminalOutput)
      expect(terminal.at(-1)).toEqual({ ...PROCESS_TERMINAL, exit: {} })
      expect(events.indexOf(terminal.at(-1)!)).toBeLessThan(
        events.findIndex((event) => event.kind === TurnEventKind.TurnEnded)
      )
      expect(listener.onTerminal).not.toHaveBeenCalled()
    })

    // Nobody holds the Session: nothing reads its processes. A resume reads
    // them once, and is told how each stands before its state, with the
    // latest output Hermes holds, ACP's replacement snapshot.
    it.each([
      {
        stands: "still running",
        listed: [
          {
            processId: "proc_1",
            exited: false,
            output: "\u001b[32mready\u001b[0m\n",
          },
        ],
        exit: undefined,
        output: "ready\n",
      },
      {
        stands: "exited",
        listed: [
          {
            processId: "proc_1",
            exited: true,
            exitCode: 1,
            output: "failed\n",
          },
        ],
        exit: { exitCode: 1 },
        output: "failed\n",
      },
      { stands: "pruned", listed: [], exit: {}, output: undefined },
    ])(
      "reads no process while nobody holds its Session, and restates one $stands on a resume's read",
      async ({ listed: now, exit, output }) => {
        const clock = useFakeClock()
        const { engine, listed, processes, unsubscribe, handle, turnId } =
          await backgroundProcess()
        await collect(handle)
        unsubscribe()
        await clock.advance(PROCESS_POLL_MS * 4)
        expect(processes).not.toHaveBeenCalled()
        listed.splice(0, listed.length, ...now)
        const back = {
          onTurn: vi.fn(),
          onError: vi.fn(),
          onTerminal: vi.fn<NonNullable<ServerTurnListener["onTerminal"]>>(),
        }
        engine.subscribeTurns(scope, back)

        await engine.readTerminals(scope)

        expect(processes).toHaveBeenCalledTimes(1)
        expect(back.onTerminal.mock.calls).toEqual([
          [
            turnId,
            {
              ...PROCESS_TERMINAL,
              command: "npm run dev",
              ...(output === undefined ? {} : { output }),
              ...(exit ? { exit } : {}),
            },
          ],
        ])
      }
    )

    // The processes one Session's turns leave running are followed up to a
    // bound: past it the oldest is no longer read, and its terminal ends with
    // no known status rather than listed for good.
    it("follows a bounded number of a Session's processes, ending the oldest past it with no known status", async () => {
      const { listener, handle, turnId } = await backgroundProcess(
        (t) => {
          const args = { command: "npm run worker", background: true }
          return [
            t.toolStart("run-2", "terminal", args),
            t.frame("tool.complete", {
              tool_id: "run-2",
              name: "terminal",
              args,
              result: JSON.stringify({ session_id: "proc_2", exit_code: 0 }),
            }),
            t.complete("m1", "Started."),
          ]
        },
        {},
        { maxFollowedProcesses: 1 }
      )
      await collect(handle)

      expect(listener.onTerminal.mock.calls).toEqual([
        [turnId, { ...PROCESS_TERMINAL, command: "npm run dev" }],
        [
          turnId,
          {
            ...PROCESS_TERMINAL,
            terminalId: "run-2:terminal",
            toolCallId: "run-2",
            command: "npm run worker",
          },
        ],
        [turnId, { ...PROCESS_TERMINAL, exit: {} }],
      ])
    })

    // A Session deleted, or one Hermes holds no more, runs no process the
    // gateway still has to read: neither its poll nor a later resume asks
    // Hermes of it again, once the one read that found it gone did.
    it.each([
      {
        ends: "is deleted",
        end: (engine: HermesTurnEngine) => engine.forgetSession(scope),
        reads: 0,
      },
      { ends: "is gone at Hermes", end: () => undefined, reads: 1 },
    ])(
      "reads a Session's processes no more once it $ends",
      async ({ end, reads }) => {
        const clock = useFakeClock()
        let gone = false
        const resume = vi.fn(async () => {
          if (gone) throw new HermesSessionGoneError()
          return { liveSessionId: "stored-session", running: false }
        })
        const { engine, handle, processes } = await backgroundProcess(
          undefined,
          { resume }
        )
        await collect(handle)
        await clock.advance(PROCESS_POLL_MS)
        expect(processes).toHaveBeenCalledTimes(1)

        gone = true
        const before = resume.mock.calls.length
        end(engine)
        await clock.advance(PROCESS_POLL_MS * 4)
        await engine.readTerminals(scope)

        expect(resume.mock.calls.length - before).toBe(reads)
        expect(processes).toHaveBeenCalledTimes(1)
      }
    )

    // ACP's close stops each listed terminal's process, whether its turn
    // still runs or the process outlived it; one the Session never ran is
    // left alone.
    it.each([
      { when: "during its turn", ended: false },
      { when: "after it", ended: true },
    ])(
      "stops a terminal's process through process.kill $when",
      async ({ ended }) => {
        const { engine, handle, killProcess } = await backgroundProcess((t) =>
          ended ? [t.complete("m1", "Started.")] : []
        )
        if (ended) await collect(handle)
        await engine.stopTerminal(scope, "run-1:terminal")
        await engine.stopTerminal(scope, "run-2:terminal")

        expect(killProcess.mock.calls).toEqual([[scope, "proc_1"]])
      }
    )
  })

  it("replies with a child's summary where its transcript showed no reply", async () => {
    const clock = useFakeClock()
    const { engine, publish, transcript } = delegating()
    const handle = await engine.start(scope, input())
    const t = nativeTurn("stored-session", 1)
    publish(t.messageStart("m1"))
    transcript.write(PROMPT)
    publish(started(t))
    publish(
      t.frame("subagent.complete", {
        ...IDENTITY,
        status: "failed",
        summary: "The notes are missing.",
      })
    )
    await clock.advance(0)
    publish(t.complete("m1", ""))
    const events = await collect(handle)

    expect(own(events)).toEqual([
      { kind: TurnEventKind.TurnStarted },
      {
        kind: TurnEventKind.MessageChunk,
        messageId: "hermes-row-151-1",
        text: "The notes are missing.",
      },
      {
        kind: TurnEventKind.TurnFailed,
        code: "HGW_PROVIDER_RUN_FAILED",
        message: "Hermes could not complete this turn.",
      },
    ])
  })

  it("announces a child's own child in that child's stream, and reads only the child's transcript", async () => {
    const { engine, publish, transcript } = delegating()
    const handle = await engine.start(scope, input())
    const t = nativeTurn("stored-session", 1)
    publish(t.messageStart("m1"))
    publish(started(t))
    publish(
      t.frame("subagent.start", {
        subagent_id: "sa-1-2",
        parent_id: "sa-0-1",
        child_session_id: GRANDCHILD,
        goal: "Count the pages",
        depth: 1,
      })
    )
    publish(
      t.frame("subagent.complete", {
        subagent_id: "sa-1-2",
        parent_id: "sa-0-1",
        child_session_id: GRANDCHILD,
        depth: 1,
        status: "interrupted",
      })
    )
    // A child whose parent this turn never announced belongs to no stream.
    publish(
      t.frame("subagent.start", {
        subagent_id: "sa-1-9",
        parent_id: "sa-elsewhere",
        child_session_id: "20261013_101600_0ff1ce",
        depth: 1,
      })
    )
    publish(t.complete("m1", ""))
    const events = await collect(handle)

    expect(naming(events, GRANDCHILD)).toEqual([
      {
        kind: TurnEventKind.ChildSessionEvent,
        childSessionId: CHILD,
        event: {
          kind: TurnEventKind.ChildSessionUpdated,
          childSessionId: GRANDCHILD,
          title: "Count the pages",
          status: "running",
          cancellable: false,
        },
      },
      {
        kind: TurnEventKind.ChildSessionEvent,
        childSessionId: CHILD,
        event: {
          kind: TurnEventKind.ChildSessionUpdated,
          childSessionId: GRANDCHILD,
          status: "cancelled",
        },
      },
    ])
    expect(JSON.stringify(events)).not.toContain("0ff1ce")
    expect(transcript.reads.map(({ subagentId }) => subagentId)).toEqual([
      "sa-0-1",
    ])
  })

  it("stops one child alone through subagent.interrupt on the parent's live Session", async () => {
    const { engine, publish, interrupts } = delegating()
    const handle = await engine.start(scope, input())
    const t = nativeTurn("stored-session", 1)
    publish(t.messageStart("m1"))
    publish(started(t))

    await handle.stopChild!(CHILD)
    expect(interrupts).toEqual([["stored-session", "sa-0-1"]])
    publish(
      t.frame("subagent.complete", {
        subagent_id: "sa-0-1",
        child_session_id: CHILD,
        status: "interrupted",
      })
    )
    // A child already over, and one the turn never spawned, stop nothing.
    await handle.stopChild!(CHILD)
    await handle.stopChild!("20261013_101700_5ca1ab")
    expect(interrupts).toHaveLength(1)
    publish(t.complete("m1", "Done."))
    const events = await collect(handle)

    expect(ofKind(events, TurnEventKind.ChildSessionUpdated).at(-1)).toEqual({
      kind: TurnEventKind.ChildSessionUpdated,
      childSessionId: CHILD,
      status: "cancelled",
    })
    expect(events.at(-1)).toMatchObject({ kind: TurnEventKind.TurnEnded })
  })

  it("names no child for a subagent frame without Hermes' stored id", async () => {
    const { engine, publish, transcript } = delegating()
    const handle = await engine.start(scope, input())
    const t = nativeTurn("stored-session", 1)
    publish(t.messageStart("m1"))
    publish(started(t, { child_session_id: undefined }))
    publish(t.complete("m1", ""))
    const events = await collect(handle)

    expect(ofKind(events, TurnEventKind.ChildSessionUpdated)).toEqual([])
    expect(transcript.reads).toEqual([])
  })

  it("follows a child whose transcript it cannot read by its reports alone, and says so once", async () => {
    const clock = useFakeClock()
    const warn = vi.fn()
    const { engine, publish } = delegating(
      {
        childTranscript: async () => {
          throw new HermesUnavailableError()
        },
      },
      { log: { warn } }
    )
    const handle = await engine.start(scope, input())
    const t = nativeTurn("stored-session", 1)
    publish(t.messageStart("m1"))
    publish(started(t))
    await clock.advance(CHILD_TRANSCRIPT_READ_MS * 3)
    publish(
      t.frame("subagent.complete", {
        subagent_id: "sa-0-1",
        child_session_id: CHILD,
        status: "completed",
      })
    )
    await clock.advance(0)
    publish(t.complete("m1", ""))
    const events = await collect(handle)

    expect(
      ofKind(events, TurnEventKind.ChildSessionUpdated).map(
        ({ status }) => status
      )
    ).toEqual(["running", "idle"])
    expect(ofKind(events, TurnEventKind.ChildSessionEvent)).toEqual([])
    expect(warn.mock.calls).toEqual([
      [{ reason: "HermesUnavailableError" }, "hermes.child.transcript_failed"],
    ])
  })

  it("keeps each child it announced, in its final state, for a reload", async () => {
    const childSessions = new HermesChildSessions()
    const { engine, publish } = delegating({}, { childSessions })
    const handle = await engine.start(scope, input())
    const t = nativeTurn("stored-session", 1)
    publish(t.messageStart("m1"))
    publish(t.toolStart("delegate-1", "delegate_task", { goal: "Inspect" }))
    publish(started(t))
    publish(
      t.frame("subagent.start", {
        subagent_id: "sa-1-2",
        parent_id: "sa-0-1",
        child_session_id: GRANDCHILD,
        goal: "Count the pages",
        depth: 1,
      })
    )
    publish(
      t.frame("subagent.complete", {
        subagent_id: "sa-0-1",
        child_session_id: CHILD,
        status: "completed",
        summary: "Child at work.",
      })
    )
    publish(t.complete("m1", ""))
    await collect(handle)

    expect(childSessions.childrenOf(scope)).toEqual([
      {
        childSessionId: CHILD,
        toolCallId: "delegate-1",
        title: "Inspect the notes",
        description: "Inspect the notes\nRead every page.",
        status: "idle",
        model: "claude-safe",
        summary: "Child at work.",
      },
    ])
    // Still at work when the turn ended, the grandchild is kept unobserved.
    expect(childSessions.childrenOf(scope, CHILD)).toEqual([
      {
        childSessionId: GRANDCHILD,
        title: "Count the pages",
        status: "unknown",
      },
    ])
  })
})

/**
 * The registry's fan-out: every observer of a Session receives its frames and
 * signals, so a turn subscription and a run can follow one Session at once.
 */
function sharedObservation() {
  const observers = new Map<string, Set<AttachmentObserver>>()
  const of = (sessionId: string) => [...(observers.get(sessionId) ?? [])]
  return {
    subscribe: async (
      { providerSessionId }: HermesTurnScope,
      observer: AttachmentObserver
    ) => {
      const live = observers.get(providerSessionId) ?? new Set()
      observers.set(providerSessionId, live)
      live.add(observer)
      return () => {
        live.delete(observer)
      }
    },
    observers(sessionId: string) {
      return of(sessionId).length
    },
    publish(sessionId: string, event: unknown) {
      for (const observer of of(sessionId)) observer({ kind: "event", event })
    },
    signal(sessionId: string, signal: AttachmentSignal) {
      for (const observer of of(sessionId)) observer(signal)
    },
  }
}

describe("Hermes turn watch", () => {
  /** A watched Session whose status a test sets as Hermes would report it. */
  function watched(
    overrides: Partial<HermesTurnNative> = {},
    options: ConstructorParameters<typeof HermesTurnEngine>[1] = {}
  ) {
    const attachment = sharedObservation()
    const hermes: { status: HermesNativeStatus } = { status: "idle" }
    const onTurn = vi.fn()
    const onError = vi.fn()
    const onNotice = vi.fn()
    const engine = new HermesTurnEngine(
      runtime({
        subscribe: attachment.subscribe,
        status: async () => hermes.status,
        ...overrides,
      }),
      options
    )
    return {
      engine,
      attachment,
      hermes,
      onTurn,
      onError,
      onNotice,
      subscribeTurns: () =>
        engine.subscribeTurns(scope, { onTurn, onError, onNotice }),
      publish: (frame: unknown) => attachment.publish("stored-session", frame),
      observed: () =>
        vi.waitFor(() =>
          expect(attachment.observers("stored-session")).toBe(1)
        ),
    }
  }

  it("stays silent through a turn this engine started", async () => {
    const { engine, onTurn, subscribeTurns, publish, observed } = watched()
    subscribeTurns()
    await observed()

    const handle = await engine.start(scope, input())
    const turn = nativeTurn("stored-session", 1)
    publish(turn.messageStart("reply"))
    publish(turn.delta("Hi"))
    publish(turn.complete("reply", "Hi"))
    publish(turn.idle())
    await handle.settled

    expect(onTurn).not.toHaveBeenCalled()
  })

  it("reports the heartbeat Hermes announces before its turn, with no turn open", async () => {
    const { onTurn, onNotice, subscribeTurns, publish, observed } = watched()
    subscribeTurns()
    await observed()

    const turn = nativeTurn("stored-session", 1)
    publish(
      turn.frame("status.update", {
        kind: "heartbeat",
        text: "♥ heartbeat #1 firing…",
      })
    )

    // The glyph Hermes leads with is dropped; the notice line has its own.
    expect(onNotice).toHaveBeenCalledExactlyOnceWith({
      severity: "info",
      title: "heartbeat #1 firing…",
      kind: "heartbeat",
    })
    expect(onTurn).not.toHaveBeenCalled()
  })

  it("reports a goal status after this engine's own turn, and no compaction", async () => {
    const { engine, onNotice, subscribeTurns, publish, observed } = watched()
    subscribeTurns()
    await observed()

    const handle = await engine.start(scope, input())
    const turn = nativeTurn("stored-session", 1)
    publish(turn.messageStart("reply"))
    publish(turn.frame("status.update", { kind: "compacting", text: "Wait" }))
    publish(turn.complete("reply", "Hi"))
    publish(turn.frame("status.update", { kind: "goal", text: "Goal 1/3" }))
    publish(turn.idle())
    await handle.settled

    expect(onNotice).toHaveBeenCalledExactlyOnceWith({
      severity: "info",
      title: "Goal 1/3",
      kind: "goal",
    })
  })

  it("announces each turn Hermes starts by itself", async () => {
    const { onTurn, subscribeTurns, publish, observed } = watched()
    subscribeTurns()
    await observed()

    const turn = nativeTurn("stored-session", 1)
    publish(turn.messageStart("delegation-result"))
    expect(onTurn).toHaveBeenCalledTimes(1)
    publish(turn.complete("delegation-result", "Done"))
    publish(turn.messageStart("loop-tick"))
    expect(onTurn).toHaveBeenCalledTimes(2)
  })

  it("announces a turn once however often Hermes announces its start", async () => {
    const { onTurn, subscribeTurns, publish, observed } = watched()
    subscribeTurns()
    await observed()

    const turn = nativeTurn("stored-session", 1)
    publish(turn.messageStart("reply"))
    publish(turn.messageStart("reply"))
    publish(turn.delta("Hi"))

    expect(onTurn).toHaveBeenCalledTimes(1)
  })

  it("neither announces nor discovers a turn its Session conceals, and announces Hermes' next one", async () => {
    // An invited Session's setup turn runs while the watch starts.
    const concealed = { now: true }
    const status = vi.fn(async () => "working" as const)
    const inspectExecution = vi.fn(async () => ({
      running: true,
      status: "running" as const,
    }))
    const { engine, onTurn, subscribeTurns, publish, observed } = watched(
      { status, inspectExecution },
      { conceals: () => concealed.now }
    )
    subscribeTurns()
    await observed()
    await vi.waitFor(() => expect(status).toHaveBeenCalled())
    await new Promise((resolve) => setImmediate(resolve))
    const turn = nativeTurn("stored-session", 1)
    publish(turn.messageStart("setup"))

    expect(onTurn).not.toHaveBeenCalled()
    await expect(engine.discover(scope, "turn-1")).resolves.toBeUndefined()
    expect(inspectExecution).not.toHaveBeenCalled()

    concealed.now = false
    publish(turn.complete("setup", "Ready."))
    publish(turn.messageStart("guest-turn"))
    expect(onTurn).toHaveBeenCalledTimes(1)
  })

  it("announces a turn already running when the watch starts, once", async () => {
    const { hermes, onTurn, subscribeTurns, publish } = watched()
    hermes.status = "working"
    subscribeTurns()
    await vi.waitFor(() => expect(onTurn).toHaveBeenCalledTimes(1))

    publish(nativeTurn("stored-session", 7).messageStart("reply"))

    expect(onTurn).toHaveBeenCalledTimes(1)
  })

  it("resumes the Session again after Hermes restarts, observes it once, and announces its running turn", async () => {
    const clock = useFakeClock()
    // Half of each full-jitter ceiling, so no backoff is drawn as zero.
    vi.spyOn(Math, "random").mockReturnValue(0.5)
    let resumes = 0
    const { attachment, hermes, onTurn, subscribeTurns } = watched({
      resume: async () => {
        resumes += 1
        return { running: false }
      },
    })
    subscribeTurns()
    await clock.advance(0)
    expect(attachment.observers("stored-session")).toBe(1)

    hermes.status = "working"
    attachment.signal("stored-session", { kind: "lost", reason: "restart" })
    await clock.advance(250)

    expect(resumes).toBe(2)
    expect(onTurn).toHaveBeenCalledTimes(1)
    expect(attachment.observers("stored-session")).toBe(1)
    attachment.publish(
      "stored-session",
      nativeTurn("stored-session", 1).messageStart("reply")
    )
    expect(onTurn).toHaveBeenCalledTimes(1)
  })

  it("announces a turn running when the socket reattaches the same live Session", async () => {
    const { attachment, hermes, onTurn, subscribeTurns, observed } = watched()
    subscribeTurns()
    await observed()

    hermes.status = "working"
    attachment.signal("stored-session", { kind: "reattached" })

    await vi.waitFor(() => expect(onTurn).toHaveBeenCalledTimes(1))
  })

  it("reports a failed subscription once and retries on its backoff until it observes", async () => {
    const clock = useFakeClock()
    vi.spyOn(Math, "random").mockReturnValue(0.5)
    let resumes = 0
    const { attachment, onError, subscribeTurns } = watched({
      resume: async () => {
        resumes += 1
        if (resumes <= 2) throw new HermesUnavailableError()
        return { liveSessionId: "stored-session", running: false }
      },
    })
    subscribeTurns()
    await clock.advance(1_000)

    expect(resumes).toBe(3)
    expect(onError).toHaveBeenCalledOnce()
    expect(attachment.observers("stored-session")).toBe(1)
  })

  it("stops once and for all, however often it is stopped", async () => {
    const clock = useFakeClock()
    vi.spyOn(Math, "random").mockReturnValue(0.5)
    const resume = vi.fn(async () => {
      throw new HermesUnavailableError()
    })
    const { onError, subscribeTurns } = watched({ resume })
    const stop = subscribeTurns()
    await clock.advance(0)
    expect(onError).toHaveBeenCalledOnce()

    stop()
    stop()
    await clock.advance(60_000)

    expect(resume).toHaveBeenCalledOnce()
  })

  it("releases its observation when stopped", async () => {
    const { attachment, onTurn, subscribeTurns, publish, observed } = watched()
    const stop = subscribeTurns()
    await observed()

    stop()
    stop()
    publish(nativeTurn("stored-session", 1).messageStart("reply"))

    expect(attachment.observers("stored-session")).toBe(0)
    expect(onTurn).not.toHaveBeenCalled()
  })

  it("announces a turn Hermes starts while the next Send waits for the last one to settle", async () => {
    const { engine, hermes, onTurn, subscribeTurns, publish, observed } =
      watched()
    subscribeTurns()
    await observed()
    const first = await engine.start(scope, input())
    const turn = nativeTurn("stored-session", 1)
    publish(turn.messageStart("reply"))
    // Hermes still finishes the first turn's bookkeeping after its completion.
    hermes.status = "working"
    publish(turn.complete("reply", "Done"))
    await first.settled

    const second = engine.start(scope, input({ turnId: "run-2" }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    publish(turn.messageStart("delegation-result"))

    expect(onTurn).toHaveBeenCalledOnce()
    await expect(second).rejects.toBeInstanceOf(ServerTurnConflictError)
  })
})

describe("Hermes discovery of its own turns", () => {
  /** One engine over a ring that records every frame the test publishes. */
  function ringed() {
    const attachment = sharedObservation()
    const hermes: { status: HermesNativeStatus } = { status: "idle" }
    const ring: unknown[] = []
    const engine = new HermesTurnEngine(
      runtime({
        subscribe: attachment.subscribe,
        status: async () => hermes.status,
        inspectExecution: async () => ({ running: true, status: "running" }),
        cursor: async () => ({ epoch: "epoch-1", latestSeq: ring.length }),
        replay: async () => ({
          epoch: "epoch-1",
          lastSeen: ring.length,
          events: [...ring],
        }),
      })
    )
    return {
      engine,
      hermes,
      publish: (frame: unknown) => {
        ring.push(frame)
        attachment.publish("stored-session", frame)
      },
    }
  }

  it("discovers nothing while its own turn runs", async () => {
    const { engine, hermes, publish } = ringed()
    await engine.start(scope, input())
    hermes.status = "working"
    publish(nativeTurn("stored-session", 1).messageStart("reply"))

    await expect(engine.discover(scope, "adopted")).resolves.toBeUndefined()
  })

  it("discovers nothing while Hermes still settles its own finished turn", async () => {
    const { engine, hermes, publish } = ringed()
    const first = await engine.start(scope, input())
    const turn = nativeTurn("stored-session", 1)
    publish(turn.messageStart("reply"))
    hermes.status = "working"
    publish(turn.complete("reply", "Done"))
    await first.settled

    await expect(engine.discover(scope, "adopted")).resolves.toBeUndefined()
  })

  it("discovers from its start a turn Hermes began while its own one settled", async () => {
    const { engine, hermes, publish } = ringed()
    const first = await engine.start(scope, input())
    const turn = nativeTurn("stored-session", 1)
    publish(turn.messageStart("reply"))
    hermes.status = "working"
    publish(turn.complete("reply", "Done"))
    await first.settled
    publish(turn.messageStart("delegation-result"))
    publish(turn.delta("Result"))

    const discovered = await engine.discover(scope, "adopted")

    expect(discovered).toMatchObject({ state: "running", fromStart: true })
    publish(turn.complete("delegation-result", "Result"))
    await expect(collect(discovered!.handle)).resolves.toContainEqual({
      kind: TurnEventKind.MessageChunk,
      messageId: "adopted:assistant-1",
      text: "Result",
    })
  })
})
