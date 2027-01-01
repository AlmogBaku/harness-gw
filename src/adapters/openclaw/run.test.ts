import { useFakeClock } from "../../../test/support/fake-clock"
import { captureLogs } from "../../../test/support/log-capture"
import {
  ChildSessionStatus,
  PendingRequestKind,
  StopReason,
  ToolKind,
  TurnEventKind,
  type PromptTurnInput,
  type RepliesTurnInput,
  type RequestReply,
  type TurnEventOf,
} from "../../core/events"
import { describe, expect, it, vi } from "vitest"

import { providerSessionId, sessionId } from "../../core/ids"
import {
  ServerSessionNotFoundError,
  ServerTurnConflictError,
  ServerTurnStopNotDispatchedError,
  type SessionScope,
} from "../../core/runtime"
import type { ServerTurnListener } from "../../core/runtime"
import { SessionCoordinator } from "../../core/session-coordinator"
import { READY_LINK } from "../../core/link"
import { openClawPublicError } from "./adapter"
import {
  OpenClawClientConnectionError,
  OpenClawClientRequestError,
} from "./client"
import { stageOpenClawChatAttachments } from "./content"
import { OpenClawInteractions } from "./interactions"
import { OpenClawTurnEngine, type OpenClawRunRequestClient } from "./run"
import { OpenClawSessionSubscriptions } from "./subscriptions"
import { OpenClawWorkspaceOwnershipError } from "./workspace"

const logger = captureLogs().logger
const watch = { publicError: openClawPublicError, logger }

class ControlledNative implements OpenClawRunRequestClient {
  readonly calls: Array<{
    method: string
    params: Record<string, unknown>
    options?: Parameters<OpenClawRunRequestClient["request"]>[2]
  }> = []
  history: unknown = {
    sessionKey: "agent:research:main",
    sessionId: "transcript-a",
    messages: [],
    sessionInfo: { hasActiveRun: false, activeRunIds: [] },
  }
  historyRequest?: () => Promise<unknown>
  subscriptionRequest?: (params: Record<string, unknown>) => Promise<unknown>
  abortRequest?: () => Promise<unknown>
  subscriptionKey?: string
  approvalReplay?: unknown
  abortResult: unknown = {
    ok: true,
    status: "aborted",
    abortedRunId: "run-a",
  }
  abortError?: unknown
  sendError?: unknown
  toolOverrides: Record<string, unknown> | undefined = {
    mcpServers: { "aos-ui": true },
  }
  patchError?: unknown
  /** More fields of the Session's own `sessions.list` row. */
  sessionRow: Record<string, unknown> = {}
  /** Another Session's whole `sessions.list` row, by key. */
  sessionRows: Record<string, Record<string, unknown>> = {}
  /** Another Session's `chat.history`, by key. */
  histories: Record<string, unknown> = {}
  rewindResult: unknown = { editorText: "Investigate this" }
  rewindError?: unknown
  /** The history a rewind moves the Session to, read from then on. */
  rewound?: unknown

  sent(method: string) {
    return this.calls.filter((call) => call.method === method)
  }

  async request<T>(
    method: string,
    params: Record<string, unknown>,
    options?: Parameters<OpenClawRunRequestClient["request"]>[2]
  ): Promise<T> {
    this.calls.push({ method, params, options })
    if (method === "sessions.messages.subscribe")
      return (
        this.subscriptionRequest
          ? await this.subscriptionRequest(params)
          : {
              key: this.subscriptionKey ?? params.key,
              ...(this.approvalReplay === undefined
                ? {}
                : { approvalReplay: structuredClone(this.approvalReplay) }),
            }
      ) as T
    if (method === "sessions.messages.unsubscribe") return {} as T
    if (method === "sessions.list") {
      const own = this.sessionRows[String(params.search)]
      return {
        sessions: [
          {
            key: params.search,
            agentId: params.agentId,
            ...(this.toolOverrides && !own
              ? { toolOverrides: structuredClone(this.toolOverrides) }
              : {}),
            ...(own ?? this.sessionRow),
          },
        ],
      } as T
    }
    if (method === "sessions.subscribe") return {} as T
    if (method === "sessions.patch") {
      if (this.patchError) throw this.patchError
      this.toolOverrides = structuredClone(
        params.toolOverrides as Record<string, unknown>
      )
      return { ok: true } as T
    }
    if (method === "chat.history")
      return (
        this.historyRequest
          ? await this.historyRequest()
          : structuredClone(
              this.histories[String(params.sessionKey)] ?? this.history
            )
      ) as T
    if (method === "sessions.abort") {
      options?.onSent?.()
      if (this.abortError) throw this.abortError
      return (
        this.abortRequest
          ? await this.abortRequest()
          : structuredClone(this.abortResult)
      ) as T
    }
    if (method === "sessions.rewind") {
      options?.onSent?.()
      if (this.rewindError) throw this.rewindError
      if (this.rewound !== undefined) this.history = this.rewound
      return structuredClone(this.rewindResult) as T
    }
    if (method === "chat.send") {
      if (options?.signal?.aborted)
        throw new OpenClawClientRequestError("cancelled")
      options?.onSent?.()
      if (this.sendError) throw this.sendError
      return { status: "started", runId: params.idempotencyKey } as T
    }
    throw new Error(`Unexpected method ${method}`)
  }
}

const scope: SessionScope = {
  agentId: "research",
  providerSessionId: providerSessionId("agent:research:main"),
  sessionId: sessionId("thread-public"),
}

const pendingQuestion = {
  id: "question-restored",
  agentId: scope.agentId,
  sessionKey: scope.providerSessionId,
  runId: "native-original",
  createdAtMs: 1,
  expiresAtMs: 1_900_000_000_000,
  status: "pending",
  questions: [
    {
      questionId: "choice",
      header: "Choice",
      question: "Continue?",
      options: [{ label: "yes" }],
      isOther: false,
    },
  ],
}

const pendingApproval = {
  id: "approval-restored",
  urlPath: "/approvals/approval-restored",
  createdAtMs: 1,
  expiresAtMs: 1_900_000_000_000,
  status: "pending",
  sourceSessionKey: scope.providerSessionId,
  presentation: {
    kind: "plugin",
    title: "External action",
    description: "Allow the plugin action",
    severity: "warning",
    agentId: scope.agentId,
    allowedDecisions: ["allow-once", "deny"],
  },
}

function approvalReplay(approvals: unknown[] = [], truncated = false) {
  return {
    sessionKey: scope.providerSessionId,
    updatedAtMs: 1,
    approvals,
    truncated,
  }
}

function input(turnId = "run-a"): PromptTurnInput {
  return { turnId, messageId: "user-a", prompt: "Investigate this" }
}

function repliesInput(
  replies: RequestReply[],
  turnId = "turn-replies"
): RepliesTurnInput {
  return { turnId, replies }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function coordinator(engine: OpenClawTurnEngine) {
  return new SessionCoordinator({
    engine,
    // No test here subscribes anything to a reading.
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

const operatorAccess = {
  membershipId: "operator",
  principalId: "operator",
}

type EngineOptions = Omit<
  ConstructorParameters<typeof OpenClawTurnEngine>[0],
  "watch" | "client" | "subscriptions"
>

/** A turn engine over `native` with its own Session subscriptions. */
function engineOver(native: ControlledNative, options: EngineOptions = {}) {
  const subscriptions = new OpenClawSessionSubscriptions(native, logger)
  const engine = new OpenClawTurnEngine({
    watch,
    client: native,
    subscriptions,
    ...options,
  })
  return { subscriptions, engine }
}

/** Authoritative history of an idle Session. */
function idle() {
  return {
    sessionKey: scope.providerSessionId,
    sessionId: "transcript-a",
    messages: [],
    sessionInfo: { hasActiveRun: false, activeRunIds: [] as string[] },
  }
}

/** Authoritative history with one active run and its in-flight fields. */
function running(
  runId: string,
  text = "Working",
  inFlight: Record<string, unknown> = {}
) {
  return {
    ...idle(),
    sessionInfo: { hasActiveRun: true, activeRunIds: [runId] },
    inFlightRun: { runId, text, ...inFlight },
  }
}

/** One native `chat` event for `runId`, delivered in the current generation. */
function chat(
  subscriptions: OpenClawSessionSubscriptions,
  runId: string,
  payload: Record<string, unknown>,
  frameSeq = 90
) {
  subscriptions.accept(
    {
      type: "event",
      event: "chat",
      seq: frameSeq,
      payload: {
        runId,
        sessionKey: scope.providerSessionId,
        agentId: scope.agentId,
        seq: 0,
        ...payload,
      },
    },
    subscriptions.generation
  )
}

/** One native `agent` event whose frame and run sequence are both `seq`. */
function agent(
  subscriptions: OpenClawSessionSubscriptions,
  runId: string,
  seq: number,
  stream: string,
  data: Record<string, unknown>
) {
  subscriptions.accept(
    {
      type: "event",
      event: "agent",
      seq,
      payload: {
        runId,
        sessionKey: scope.providerSessionId,
        agentId: scope.agentId,
        seq,
        stream,
        ts: 1_000 + seq,
        data,
      },
    },
    subscriptions.generation
  )
}

async function drain(events: AsyncIterable<unknown>) {
  const drained: unknown[] = []
  for await (const event of events) drained.push(event)
  return drained
}

describe("OpenClaw run engine", () => {
  it("submits one exact Agent-bound native-idempotent text turn after authoritative idle", async () => {
    const native = new ControlledNative()
    const { engine } = engineOver(native)

    await expect(
      engine.start(scope, input("run-b"), undefined, AbortSignal.abort())
    ).rejects.toThrow("OpenClaw is temporarily unavailable.")
    const handle = await engine.start(scope, input())
    const iterator = handle.events[Symbol.asyncIterator]()

    await expect(iterator.next()).resolves.toEqual({
      done: false,
      value: {
        kind: TurnEventKind.TurnStarted,
      },
    })
    expect(
      native.calls.filter(
        ({ method, params }) =>
          method === "chat.send" && params.idempotencyKey === "run-a"
      )
    ).toMatchObject([
      {
        method: "chat.send",
        params: {
          sessionKey: "agent:research:main",
          agentId: "research",
          message: "Investigate this",
          idempotencyKey: "run-a",
          suppressCommandInterpretation: true,
        },
      },
    ])
  })

  it("sends one provider-validated staged attachment with the exact native turn", async () => {
    const native = new ControlledNative()
    const { engine } = engineOver(native)
    const stage = stageOpenClawChatAttachments(
      [
        {
          type: "file",
          dataUrl: "data:text/plain;base64,aGk=",
          filename: "note.txt",
        },
      ],
      {
        maxPayload: 1_000_000,
        attachments: { maxBytes: 10_000, maxImageBytes: 10_000 },
      }
    )

    await expect(engine.start(scope, input(), stage)).resolves.toBeDefined()
    expect(native.sent("chat.send")).toMatchObject([
      {
        params: {
          sessionKey: scope.providerSessionId,
          agentId: scope.agentId,
          message: "Investigate this",
          idempotencyKey: "run-a",
          attachments: [
            {
              type: "file",
              content: "data:text/plain;base64,aGk=",
              mimeType: "text/plain",
              sizeBytes: 2,
              fileName: "note.txt",
            },
          ],
          suppressCommandInterpretation: true,
        },
      },
    ])
  })

  it("rejects reply attachments and foreign stages before native dispatch", async () => {
    const native = new ControlledNative()
    const validate = vi.fn(async () => ({ runId: "native-original" }))
    const dispatch = vi.fn(async () => ({ status: "resolved" as const }))
    const { engine } = engineOver(native, {
      replies: { validate, dispatch },
    })
    const stage = stageOpenClawChatAttachments(
      [{ type: "image", dataUrl: "data:image/png;base64,aGk=" }],
      {
        maxPayload: 1_000_000,
        attachments: { maxBytes: 10_000, maxImageBytes: 10_000 },
      }
    )

    await expect(
      engine.start(
        scope,
        repliesInput([
          {
            requestId: "question-a",
            status: "resolved",
            payload: { answers: [["yes"]] },
          },
        ]),
        stage
      )
    ).rejects.toThrow("cannot include staged attachments")
    expect(validate).not.toHaveBeenCalled()
    expect(dispatch).not.toHaveBeenCalled()
    expect(native.calls).toEqual([])

    await expect(
      engine.start(scope, input(), {
        public: [],
        appendTo: (message) => message,
        cleanup: async () => undefined,
      })
    ).rejects.toThrow("does not belong to OpenClaw")
    expect(native.calls).toEqual([])
  })

  it("rejects a staged request that exceeds the negotiated frame before reserving the run", async () => {
    const native = new ControlledNative()
    const { engine } = engineOver(native)
    const stage = stageOpenClawChatAttachments(
      [{ type: "file", dataUrl: "data:text/plain;base64,aGk=" }],
      {
        maxPayload: 10,
        attachments: { maxBytes: 10_000, maxImageBytes: 10_000 },
      }
    )

    await expect(engine.start(scope, input(), stage)).rejects.toMatchObject({
      name: "OpenClawContentPublicError",
    })
    await expect(
      engine.start(scope, input("run-after-rejection"))
    ).resolves.toBeDefined()
    expect(native.sent("chat.send")).toHaveLength(1)
  })

  it("repeats admission history when a subscribed Session changes during the read", async () => {
    const native = new ControlledNative()
    const first = deferred<unknown>()
    let reads = 0
    native.historyRequest = async () => {
      reads += 1
      if (reads === 1) return first.promise
      return running("foreign-run", "busy")
    }
    const { subscriptions, engine } = engineOver(native)

    const starting = engine.start(scope, input())
    await vi.waitFor(() => expect(reads).toBe(1))
    chat(
      subscriptions,
      "foreign-run",
      { state: "status", phase: "starting_model" },
      1
    )
    first.resolve(idle())

    await expect(starting).rejects.toMatchObject({
      name: "ServerTurnConflictError",
    })
    expect(reads).toBe(2)
    expect(native.sent("chat.send")).toHaveLength(0)
  })

  it("rejects history echoed for a different canonical Session", async () => {
    const native = new ControlledNative()
    native.history = {
      ...idle(),
      sessionKey: "agent:research:foreign",
      sessionId: "transcript-foreign",
    }
    const { engine } = engineOver(native)

    await expect(engine.start(scope, input())).rejects.toMatchObject({
      name: "OpenClawRunPublicError",
      code: "HGW_PROVIDER_UNAVAILABLE",
    })
    expect(native.sent("chat.send")).toHaveLength(0)
  })

  it("accepts the official subscription's canonical Session alias in history", async () => {
    const native = new ControlledNative()
    native.subscriptionKey = "agent:research:canonical"
    native.history = { ...idle(), sessionKey: "agent:research:canonical" }
    const { engine } = engineOver(native)

    await expect(engine.start(scope, input())).resolves.toBeDefined()
    expect(native.sent("chat.send")).toHaveLength(1)
  })

  it.each([
    [
      "question",
      {
        requestId: "question-a",
        status: "resolved" as const,
        payload: { answers: [["yes"]] },
      },
    ],
    [
      "approval",
      {
        requestId: "approval-a",
        status: "resolved" as const,
        payload: "once",
      },
    ],
  ])(
    "validates an exact bound %s reply before observing and dispatches it once after attachment",
    async (_kind, response) => {
      const native = new ControlledNative()
      native.history = running("native-waiting", "")
      const validate = vi.fn(async () => ({ runId: "native-waiting" }))
      const dispatch = vi.fn(async () => {
        expect(
          native.calls.some(
            ({ method }) => method === "sessions.messages.subscribe"
          )
        ).toBe(true)
        return { status: "resolved" as const }
      })
      const { engine } = engineOver(native, {
        replies: { validate, dispatch },
      })
      const candidate = repliesInput([response])

      await expect(engine.start(scope, candidate)).resolves.toBeDefined()
      expect(validate).toHaveBeenCalledExactlyOnceWith(scope, candidate.replies)
      expect(dispatch).toHaveBeenCalledExactlyOnceWith(scope, candidate.replies)
      expect(native.sent("chat.send")).toHaveLength(0)
    }
  )

  it("rejects an unbound reply before attaching or dispatching it", async () => {
    const native = new ControlledNative()
    const dispatch = vi.fn()
    const { engine } = engineOver(native, {
      replies: {
        validate: vi.fn(async () => {
          throw new Error("interaction does not belong to this Session")
        }),
        dispatch,
      },
    })

    await expect(
      engine.start(
        scope,
        repliesInput([
          {
            requestId: "foreign-question",
            status: "cancelled",
          },
        ])
      )
    ).rejects.toThrow("interaction does not belong to this Session")
    expect(dispatch).not.toHaveBeenCalled()
    expect(native.sent("sessions.messages.subscribe")).toHaveLength(0)
  })

  it("preserves an uncertain interaction response without dispatching it again on recovery", async () => {
    const native = new ControlledNative()
    native.history = running("native-waiting", "Waiting")
    const dispatch = vi.fn(async () => ({ status: "uncertain" as const }))
    const { engine } = engineOver(native, {
      replies: {
        validate: vi.fn(async () => ({ runId: "native-waiting" })),
        dispatch,
      },
    })

    const handle = await engine.start(
      scope,
      repliesInput([
        {
          requestId: "question-a",
          status: "resolved",
          payload: { answers: [["yes"]] },
        },
      ])
    )
    const events = await drain(handle.events)
    expect(events.at(-1)).toMatchObject({
      kind: TurnEventKind.TurnFailed,
      code: "HGW_INTERACTION_UNCERTAIN",
    })

    const recovered = await engine.recover(scope, {
      sessionId: scope.sessionId,
      turnId: "turn-replies",
    })
    await expect(
      recovered.events[Symbol.asyncIterator]().next()
    ).resolves.toMatchObject({
      value: { kind: TurnEventKind.TurnStarted },
    })
    expect(dispatch).toHaveBeenCalledTimes(1)
  })

  it("rediscovers and answers one exact pending question through a fresh engine", async () => {
    const native = new ControlledNative()
    native.approvalReplay = approvalReplay()
    native.history = running("native-original", "before")
    const request = vi.fn(async (method: string) => {
      if (method === "question.list") return { questions: [pendingQuestion] }
      if (method === "question.get") return { question: pendingQuestion }
      if (method === "question.resolve")
        return { status: "answered", answers: { answers: { choice: ["yes"] } } }
      throw new Error(`Unexpected interaction method ${method}`)
    })
    const interactions = new OpenClawInteractions({ request })
    const { subscriptions, engine } = engineOver(native, {
      replies: interactions,
    })

    const discovered = await engine.discover(scope, "restored-question")
    expect(discovered?.state).toBe("waiting-for-input")
    const restoredEvents = await drain(discovered!.handle.events)
    expect(restoredEvents).toEqual([
      {
        kind: TurnEventKind.TurnStarted,
      },
      {
        kind: TurnEventKind.TurnRequiresAction,
        requests: [
          expect.objectContaining({
            requestId: "question-restored",
            kind: PendingRequestKind.Elicitation,
          }),
        ],
      },
    ])

    const answered = await engine.start(
      scope,
      repliesInput(
        [
          {
            requestId: "question-restored",
            status: "resolved",
            payload: { answers: [["yes"]] },
          },
        ],
        "question-continuation"
      )
    )
    chat(
      subscriptions,
      "native-original",
      {
        state: "final",
        message: { content: [{ type: "text", text: "before after" }] },
      },
      71
    )
    const answeredEvents = await drain(answered.events)

    expect(answeredEvents).toContainEqual({
      kind: TurnEventKind.MessageChunk,
      messageId: "native-original:assistant",
      text: " after",
    })
    expect(answeredEvents.at(-1)).toEqual({ kind: TurnEventKind.TurnEnded })
    expect(request.mock.calls.map(([method]) => method)).toEqual([
      "question.list",
      "question.get",
      "question.get",
      "question.resolve",
    ])
    expect(native.sent("chat.send")).toEqual([])
  })

  it("rediscovers and answers one approval against the unique history-proven native run", async () => {
    const native = new ControlledNative()
    native.approvalReplay = approvalReplay([pendingApproval])
    native.history = running("native-original", "before")
    const request = vi.fn(async (method: string) => {
      if (method === "question.list") return { questions: [] }
      if (method === "approval.get") return { approval: pendingApproval }
      if (method === "approval.resolve")
        return {
          applied: true,
          approval: {
            ...pendingApproval,
            status: "allowed",
            decision: "allow-once",
            resolvedAtMs: 2,
            reason: "user",
            resolver: { kind: "device", id: "reviewer-a" },
          },
        }
      throw new Error(`Unexpected interaction method ${method}`)
    })
    const interactions = new OpenClawInteractions({ request })
    const { engine } = engineOver(native, {
      replies: interactions,
    })

    const discovered = await engine.discover(scope, "restored-approval")
    expect(discovered).toMatchObject({
      state: "waiting-for-input",
      requests: [
        { requestId: "approval-restored", kind: PendingRequestKind.Permission },
      ],
    })
    await expect(
      engine.start(
        scope,
        repliesInput(
          [
            {
              requestId: "approval-restored",
              status: "resolved",
              payload: "once",
            },
          ],
          "approval-continuation"
        )
      )
    ).resolves.toBeDefined()

    expect(request.mock.calls.map(([method]) => method)).toEqual([
      "question.list",
      "approval.get",
      "approval.get",
      "approval.resolve",
    ])
    expect(native.sent("chat.send")).toEqual([])
  })

  it("uses an acknowledged approval replay key to recover and reply on a canonical Session alias", async () => {
    const publicScope = {
      ...scope,
      providerSessionId: providerSessionId("global"),
    }
    const replayKey = "agent:research:global"
    const approval = {
      ...pendingApproval,
      sourceSessionKey: replayKey,
    }
    const native = new ControlledNative()
    native.history = {
      ...running("native-original", "before"),
      sessionKey: publicScope.providerSessionId,
    }
    const firstAcknowledgement = deferred<unknown>()
    let subscriptionReads = 0
    native.subscriptionRequest = async () => {
      subscriptionReads += 1
      if (subscriptionReads === 1) return firstAcknowledgement.promise
      return {
        key: publicScope.providerSessionId,
        approvalReplay: {
          ...approvalReplay([approval]),
          sessionKey: replayKey,
        },
      }
    }
    const request = vi.fn(async (method: string) => {
      if (method === "question.list") return { questions: [] }
      if (method === "approval.get") return { approval }
      if (method === "approval.resolve")
        return {
          applied: true,
          approval: {
            ...approval,
            status: "allowed",
            decision: "allow-once",
            resolvedAtMs: 2,
            reason: "user",
            resolver: { kind: "device", id: "reviewer-a" },
          },
        }
      throw new Error(`Unexpected interaction method ${method}`)
    })
    const { subscriptions, engine } = engineOver(native, {
      replies: new OpenClawInteractions({ request }),
    })

    const discovering = engine.discover(publicScope, "restored-alias")
    await vi.waitFor(() => expect(subscriptionReads).toBe(1))
    subscriptions.accept(
      {
        type: "event",
        event: "session.approval",
        seq: 72,
        payload: {
          sessionKey: replayKey,
          sourceSessionKey: replayKey,
          updatedAtMs: 2,
          phase: "pending",
          approval,
        },
      },
      subscriptions.generation
    )
    firstAcknowledgement.resolve({
      key: publicScope.providerSessionId,
      approvalReplay: {
        ...approvalReplay(),
        sessionKey: replayKey,
      },
    })

    await expect(discovering).resolves.toMatchObject({
      state: "waiting-for-input",
      requests: [
        { requestId: approval.id, kind: PendingRequestKind.Permission },
      ],
    })
    await expect(
      engine.start(
        publicScope,
        repliesInput(
          [
            {
              requestId: approval.id,
              status: "resolved",
              payload: "once",
            },
          ],
          "alias-continuation"
        )
      )
    ).resolves.toBeDefined()

    expect(subscriptionReads).toBe(3)
    expect(request.mock.calls.map(([method]) => method)).toEqual([
      "question.list",
      "approval.get",
      "approval.get",
      "approval.resolve",
    ])
    expect(native.sent("chat.send")).toEqual([])
  })

  it("refreshes a coordinator-retained wait from native authority and admits a new turn after external resolution", async () => {
    const native = new ControlledNative()
    native.approvalReplay = approvalReplay([pendingApproval])
    native.history = running("native-original", "before")
    const request = vi.fn(async (method: string) => {
      if (method === "question.list") return { questions: [] }
      throw new Error(`Unexpected interaction method ${method}`)
    })
    const { subscriptions, engine } = engineOver(native, {
      replies: new OpenClawInteractions({ request }),
    })
    const sessions = coordinator(engine)

    await expect(sessions.discover(scope)).resolves.toMatchObject({
      state: "waiting-for-input",
    })
    const recoveredRunId = sessions.snapshot(scope).turnId

    native.approvalReplay = approvalReplay()
    native.history = idle()
    await expect(sessions.discover(scope)).resolves.toBeUndefined()
    expect(sessions.snapshot(scope)).toEqual({ state: "idle", requests: [] })

    const started = sessions.start(
      scope,
      input("after-external-resolution"),
      operatorAccess
    )
    await vi.waitFor(() => expect(native.sent("chat.send")).not.toHaveLength(0))
    // The start is answered once OpenClaw pushes the prompt's stored row.
    subscriptions.accept(
      {
        type: "event",
        event: "session.message",
        seq: 1,
        payload: {
          sessionKey: scope.providerSessionId,
          agentId: scope.agentId,
          messageId: "msg-1",
          message: {
            role: "user",
            content: [{ type: "text", text: "Investigate this" }],
            __openclaw: {
              id: "msg-1",
              idempotencyKey: "after-external-resolution",
            },
          },
        },
      },
      subscriptions.generation
    )
    await expect(started).resolves.toMatchObject({ messageId: "msg-1" })
    expect(recoveredRunId).toMatch(/^aos-recovered-/)
    expect(native.sent("chat.send")).toHaveLength(1)
  })

  it.each([
    [
      "a truncated approval replay",
      approvalReplay([pendingApproval], true),
      ["native-original"],
      [] as unknown[],
      "running",
    ],
    [
      "ambiguous active native runs",
      approvalReplay(),
      ["native-original", "native-other"],
      [pendingQuestion],
      undefined,
    ],
    [
      "no active native run",
      approvalReplay(),
      [] as string[],
      [pendingQuestion],
      undefined,
    ],
  ])(
    "fabricates no wait during discovery with %s",
    async (_label, replay, activeRunIds, questions, state) => {
      const native = new ControlledNative()
      native.approvalReplay = replay
      native.history = {
        sessionKey: scope.providerSessionId,
        sessionId: "transcript-a",
        messages: [],
        sessionInfo: {
          hasActiveRun: activeRunIds.length > 0,
          activeRunIds,
        },
        inFlightRun:
          activeRunIds.length === 1
            ? { runId: activeRunIds[0], text: "before" }
            : undefined,
      }
      const request = vi.fn(async () => ({ questions }))
      const interactions = new OpenClawInteractions({ request })
      const { engine } = engineOver(native, {
        replies: interactions,
      })

      // A lone active run with no provable wait is adopted as running.
      const discovered = await engine.discover(scope, "restored-unsafe")
      expect(discovered?.state).toBe(state)
      expect(native.sent("chat.send")).toEqual([])
    }
  )

  it("restarts discovery after a subscription generation changes without mixing replay state", async () => {
    const native = new ControlledNative()
    const firstHistory = deferred<unknown>()
    let historyReads = 0
    native.historyRequest = async () => {
      historyReads += 1
      if (historyReads === 1) return firstHistory.promise
      return {
        ...running("native-original", "current"),
        sessionId: "transcript-b",
      }
    }
    let subscriptionReads = 0
    native.subscriptionRequest = async (params) => {
      subscriptionReads += 1
      return {
        key: params.key,
        approvalReplay: {
          ...approvalReplay(),
          updatedAtMs: subscriptionReads,
        },
      }
    }
    const discover = vi.fn(async () => undefined)
    const { subscriptions, engine } = engineOver(native, {
      replies: {
        validate: vi.fn(),
        dispatch: vi.fn(),
        discover,
      },
    })

    const discovering = engine.discover(scope, "restored-generation")
    await vi.waitFor(() => expect(historyReads).toBe(1))
    await subscriptions.replaceGeneration("reconnect")
    firstHistory.resolve(running("native-original", "retired"))

    // With no wait on it, the run is adopted from the current snapshot only.
    const discovered = await discovering
    expect(discovered?.state).toBe("running")
    const events = discovered!.handle.events[Symbol.asyncIterator]()
    await events.next()
    await expect(events.next()).resolves.toMatchObject({
      value: { kind: TurnEventKind.MessageChunk, text: "current" },
    })
    expect(historyReads).toBe(2)
    expect(discover).toHaveBeenCalledExactlyOnceWith(
      { ...scope, nativeRunId: "native-original" },
      { ...approvalReplay(), updatedAtMs: 3 },
      // No child asks in this replay.
      new Set()
    )
  })

  it.each([
    ["discovers", approvalReplay([pendingApproval]), true],
    ["refuses", approvalReplay([pendingApproval], true), false],
  ])(
    "%s an approval from a refreshed replay when it arrives during the authoritative history read",
    async (_label, refreshedReplay, expectedDiscovery) => {
      const native = new ControlledNative()
      const firstHistory = deferred<unknown>()
      let historyReads = 0
      native.historyRequest = async () => {
        historyReads += 1
        if (historyReads === 1) return firstHistory.promise
        return running("native-original", "before")
      }
      let subscriptionReads = 0
      native.subscriptionRequest = async (params) => {
        subscriptionReads += 1
        return {
          key: params.key,
          approvalReplay:
            subscriptionReads === 1 ? approvalReplay() : refreshedReplay,
        }
      }
      const request = vi.fn(async (method: string) => {
        if (method === "question.list") return { questions: [] }
        throw new Error(`Unexpected interaction method ${method}`)
      })
      const { subscriptions, engine } = engineOver(native, {
        replies: new OpenClawInteractions({ request }),
      })

      const discovering = engine.discover(scope, "approval-during-history")
      await vi.waitFor(() => expect(historyReads).toBe(1))
      subscriptions.accept(
        {
          type: "event",
          event: "session.approval",
          seq: 91,
          payload: {
            sessionKey: scope.providerSessionId,
            sourceSessionKey: scope.providerSessionId,
            updatedAtMs: 2,
            phase: "pending",
            approval: pendingApproval,
          },
        },
        subscriptions.generation
      )
      firstHistory.resolve(running("native-original", "before"))

      const discovered = await discovering
      expect(discovered?.state === "waiting-for-input").toBe(expectedDiscovery)
      expect(subscriptionReads).toBe(2)
      expect(historyReads).toBe(2)
      expect(request).toHaveBeenCalledTimes(expectedDiscovery ? 1 : 0)
      expect(native.sent("chat.send")).toEqual([])
    }
  )

  it("authoritatively binds a cold recovered reply segment to the unique active native run", async () => {
    const native = new ControlledNative()
    native.history = running("native-original", "before interrupt")
    native.abortResult = {
      ok: true,
      status: "aborted",
      abortedRunId: "native-original",
    }
    const { engine } = engineOver(native)

    const handle = await engine.recover(scope, {
      sessionId: scope.sessionId,
      turnId: "segment-continued",
    })
    await expect(handle.stop()).resolves.toBe("stopping")
    expect(native.sent("sessions.abort")).toMatchObject([
      {
        params: {
          key: scope.providerSessionId,
          agentId: scope.agentId,
          runId: "native-original",
        },
      },
    ])
  })

  it("uses pre-dispatch native state as a private reply baseline and emits only the suffix", async () => {
    const oldEvents = [
      {
        runId: "native-original",
        seq: 0,
        stream: "tool",
        ts: 1_000,
        data: {
          phase: "start",
          name: "old-tool",
          toolCallId: "old-tool",
          args: { private: "old-args" },
        },
      },
      {
        runId: "native-original",
        seq: 1,
        stream: "tool",
        ts: 1_001,
        data: {
          phase: "result",
          name: "old-tool",
          toolCallId: "old-tool",
          result: { private: "old-result" },
          isError: false,
        },
      },
    ]
    // A prompt the run took in before it asked was shown then.
    const messages = [
      {
        role: "user",
        content: [{ type: "text", text: "Old steer" }],
        __openclaw: {
          id: "msg-steer",
          idempotencyKey: "old-steer:user",
          steerTargetRunId: "native-original",
        },
      },
    ]
    const native = new ControlledNative()
    native.history = {
      ...running("native-original", "before interrupt", {
        plan: { steps: [{ step: "Old plan", status: "completed" }] },
        events: oldEvents,
      }),
      messages,
    }
    const dispatch = vi.fn(async () => {
      native.history = {
        ...running("native-original", "before interrupt after answer", {
          plan: { steps: [{ step: "New plan", status: "in_progress" }] },
          events: [
            ...oldEvents,
            {
              runId: "native-original",
              seq: 2,
              stream: "tool",
              ts: 1_002,
              data: {
                phase: "start",
                name: "new-tool",
                toolCallId: "new-tool",
                args: { private: "new-args" },
              },
            },
            {
              runId: "native-original",
              seq: 3,
              stream: "tool",
              ts: 1_003,
              data: {
                phase: "result",
                name: "new-tool",
                toolCallId: "new-tool",
                result: { private: "new-result" },
                isError: false,
              },
            },
          ],
        }),
        messages,
      }
      return { status: "resolved" as const }
    })
    const { subscriptions, engine } = engineOver(native, {
      replies: {
        validate: vi.fn(async () => ({ runId: "native-original" })),
        dispatch,
      },
    })

    const handle = await engine.start(
      scope,
      repliesInput([
        {
          requestId: "question-a",
          status: "resolved",
          payload: { answers: [["yes"]] },
        },
      ])
    )
    chat(
      subscriptions,
      "native-original",
      {
        state: "final",
        message: {
          content: [{ type: "text", text: "before interrupt after answer" }],
        },
      },
      70
    )

    const events = await drain(handle.events)
    const serialized = JSON.stringify(events)
    expect(serialized).not.toContain("before interrupt")
    expect(serialized).not.toContain("Old plan")
    expect(serialized).not.toContain("Old steer")
    expect(serialized).not.toContain("old-tool")
    expect(events).toContainEqual({
      kind: TurnEventKind.MessageChunk,
      messageId: "native-original:assistant:after:msg-steer",
      text: " after answer",
    })
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: TurnEventKind.ToolCallStarted,
        toolCallId: "new-tool",
      })
    )
    // Only the plan the answer changed is new; the baseline plan stays unsaid.
    expect(
      events.filter(
        (event) =>
          (event as { kind: string }).kind === TurnEventKind.PlanUpdated
      )
    ).toEqual([
      {
        kind: TurnEventKind.PlanUpdated,
        todos: [{ id: "0", label: "New plan", status: "active" }],
      },
    ])
  })

  it("maps validated native reasoning, text, plans, usage, timed tools, and partial output in order", async () => {
    const native = new ControlledNative()
    const { subscriptions, engine } = engineOver(native, {
      toolEvents: true,
    })
    const handle = await engine.start(scope, input())
    let outerSeq = 10
    let nativeSeq = 0
    const emit = (stream: string, data: Record<string, unknown>) => {
      subscriptions.accept(
        {
          type: "event",
          event: "agent",
          seq: outerSeq++,
          payload: {
            runId: "run-a",
            sessionKey: scope.providerSessionId,
            agentId: scope.agentId,
            seq: nativeSeq++,
            stream,
            ts: 1_000 + nativeSeq,
            data,
          },
        },
        subscriptions.generation
      )
    }

    emit("thinking", { text: "checking", delta: "checking" })
    emit("run_status", { phase: "preparing_context" })
    emit("plan", {
      phase: "update",
      steps: [
        { step: "Search", status: "in_progress" },
        { step: "Report", status: "pending" },
      ],
    })
    emit("plan", {
      phase: "update",
      steps: [
        { step: "Search", status: "in_progress" },
        { step: "Report", status: "pending" },
      ],
    })
    emit("assistant", { text: "Answer", delta: "Answer" })
    emit("tool", {
      phase: "start",
      name: "search",
      toolCallId: "tool-1",
      args: { query: "public" },
    })
    emit("tool", {
      phase: "update",
      name: "search",
      toolCallId: "tool-1",
      partialResult: { content: [{ type: "text", text: "match 1" }] },
    })
    emit("tool", {
      phase: "update",
      name: "search",
      toolCallId: "tool-1",
      partialResult: {
        content: [{ type: "text", text: "match 1\nmatch 2" }],
      },
    })
    emit("tool", {
      phase: "result",
      name: "search",
      toolCallId: "tool-1",
      result: { matches: 2 },
      isError: false,
    })
    emit("usage", { outputTokens: 17 })
    emit("lifecycle", { phase: "end" })
    subscriptions.accept(
      {
        type: "event",
        event: "chat",
        seq: outerSeq++,
        payload: {
          runId: "run-a",
          sessionKey: scope.providerSessionId,
          agentId: scope.agentId,
          seq: 0,
          state: "delta",
          deltaText: " tail",
        },
      },
      subscriptions.generation
    )
    subscriptions.accept(
      {
        type: "event",
        event: "chat",
        seq: outerSeq++,
        payload: {
          runId: "run-a",
          sessionKey: scope.providerSessionId,
          agentId: scope.agentId,
          seq: 1,
          state: "final",
          message: {
            content: [{ type: "text", text: "Answer tail" }],
          },
          stopReason: "length",
          usage: {
            input: 5,
            output: 17,
            cacheRead: 3,
            cacheWrite: 2,
            totalTokens: 27,
            cost: { total: 0.0123 },
          },
        },
      },
      subscriptions.generation
    )

    const events = await drain(handle.events)
    expect(events).toEqual([
      {
        kind: TurnEventKind.TurnStarted,
      },
      {
        kind: TurnEventKind.ThoughtChunk,
        messageId: "run-a:assistant:thought",
        text: "checking",
      },
      {
        kind: TurnEventKind.PlanUpdated,
        todos: [
          { id: "0", label: "Search", status: "active" },
          { id: "1", label: "Report", status: "pending" },
        ],
      },
      {
        kind: TurnEventKind.MessageChunk,
        messageId: "run-a:assistant",
        text: "Answer",
      },
      {
        kind: TurnEventKind.ToolCallStarted,
        toolCallId: "tool-1",
        title: "search",
        name: "search",
        toolKind: ToolKind.Other,
        startedAt: "1970-01-01T00:00:01.006Z",
        parentMessageId: "run-a:assistant",
      },
      {
        kind: TurnEventKind.ToolCallInputChunk,
        toolCallId: "tool-1",
        delta: '{"query":"public"}',
      },
      {
        kind: TurnEventKind.ToolCallOutputChunk,
        toolCallId: "tool-1",
        text: "match 1",
      },
      {
        kind: TurnEventKind.ToolCallOutputChunk,
        toolCallId: "tool-1",
        text: "\nmatch 2",
      },
      { kind: TurnEventKind.ToolCallInputEnded, toolCallId: "tool-1" },
      {
        kind: TurnEventKind.ToolCallFinished,
        toolCallId: "tool-1",
        output: '{"matches":2}',
        failed: false,
        completedAt: "1970-01-01T00:00:01.009Z",
        durationMs: 3,
      },
      {
        kind: TurnEventKind.MessageChunk,
        messageId: "run-a:assistant:2",
        text: " tail",
      },
      {
        kind: TurnEventKind.TurnEnded,
        stopReason: StopReason.MaxTokens,
        usage: [
          {
            inputTokens: 5,
            outputTokens: 17,
            totalTokens: 27,
            cachedInputTokens: 3,
            cachedWriteTokens: 2,
          },
        ],
        cost: { amount: 0.0123, currency: "USD" },
      },
    ])
  })

  it("aborts only the exact run and remains stopping until native terminal evidence", async () => {
    const native = new ControlledNative()
    const { subscriptions, engine } = engineOver(native)
    const handle = await engine.start(scope, input())
    const iterator = handle.events[Symbol.asyncIterator]()
    await iterator.next()
    native.history = running("run-a", "")

    await expect(handle.stop()).resolves.toBe("stopping")
    expect(native.sent("sessions.abort")).toMatchObject([
      {
        method: "sessions.abort",
        params: {
          key: scope.providerSessionId,
          agentId: scope.agentId,
          runId: "run-a",
        },
      },
    ])

    await expect(handle.stop()).resolves.toBe("stopping")
    expect(native.sent("sessions.abort")).toHaveLength(1)
    native.history = idle()
    await expect(handle.stop()).resolves.toBe("idle")
    expect(native.sent("sessions.abort")).toHaveLength(1)

    chat(subscriptions, "run-a", { state: "aborted" }, 12)
    await expect(handle.settled).resolves.toBeUndefined()
    await expect(iterator.next()).resolves.toMatchObject({
      done: false,
      value: { kind: TurnEventKind.TurnEnded },
    })
    await expect(handle.stop()).resolves.toBe("idle")
  })

  it("does not retry an abort whose dispatch outcome is uncertain", async () => {
    const native = new ControlledNative()
    native.abortError = new OpenClawClientRequestError("unavailable", true)
    const { engine } = engineOver(native)
    const handle = await engine.start(scope, input())

    await expect(handle.stop()).rejects.toMatchObject({
      name: "OpenClawRunPublicError",
      code: "HGW_STOP_UNCERTAIN",
    })
    expect(native.sent("sessions.abort")).toHaveLength(1)
  })

  it("returns idle when exact native terminal wins the abort acknowledgement race", async () => {
    const native = new ControlledNative()
    const acknowledgement = deferred<unknown>()
    native.abortRequest = () => acknowledgement.promise
    const { subscriptions, engine } = engineOver(native)
    const handle = await engine.start(scope, input())

    const stopping = handle.stop()
    await vi.waitFor(() =>
      expect(native.sent("sessions.abort")).toHaveLength(1)
    )
    chat(subscriptions, "run-a", { state: "aborted" }, 20)
    acknowledgement.resolve({
      ok: true,
      status: "aborted",
      abortedRunId: "run-a",
    })

    await expect(stopping).resolves.toBe("idle")
  })

  it("returns idle when authoritative history is already idle after the abort acknowledgement", async () => {
    const native = new ControlledNative()
    const { engine } = engineOver(native)
    const handle = await engine.start(scope, input())

    await expect(handle.stop()).resolves.toBe("idle")
    await expect(handle.settled).resolves.toBeUndefined()
  })

  it("signals a sent Stop the Gateway refused as not dispatched, never uncertain", async () => {
    const native = new ControlledNative()
    native.abortError = new OpenClawClientRequestError("rejected")
    const { engine } = engineOver(native)
    const handle = await engine.start(scope, input())

    const error = await handle.stop().catch((cause: unknown) => cause)
    expect(error).toBeInstanceOf(ServerTurnStopNotDispatchedError)
    expect(error).toMatchObject({
      failure: {
        name: "OpenClawRunPublicError",
        code: "HGW_PROVIDER_UNAVAILABLE",
        cause: native.abortError,
      },
    })
  })

  it("does not retry a turn whose native dispatch may have been accepted", async () => {
    const native = new ControlledNative()
    native.sendError = new OpenClawClientRequestError("unavailable", true)
    const { engine } = engineOver(native)

    const handle = await engine.start(scope, input())
    const events = await drain(handle.events)
    expect(events).toMatchObject([
      { kind: TurnEventKind.TurnStarted },
      { kind: TurnEventKind.TurnFailed, code: "HGW_SEND_UNCERTAIN" },
    ])
    expect(native.sent("chat.send")).toHaveLength(1)

    native.history = running("run-a", "Accepted remotely")
    const recovered = await engine.recover(scope, {
      sessionId: scope.sessionId,
      turnId: "run-a",
    })
    await expect(
      recovered.events[Symbol.asyncIterator]().next()
    ).resolves.toMatchObject({
      value: { kind: TurnEventKind.TurnStarted },
    })
    expect(native.sent("sessions.messages.subscribe")).toHaveLength(1)
    expect(native.sent("chat.send")).toHaveLength(1)
  })

  it("rejects foreign runs and reduces tool detail, streaming no partial output, when tool events were not negotiated", async () => {
    const native = new ControlledNative()
    const { subscriptions, engine } = engineOver(native)
    const handle = await engine.start(scope, input())
    const emit = (runId: string, seq: number, data: Record<string, unknown>) =>
      agent(subscriptions, runId, seq, "tool", data)
    emit("foreign-run", 0, {
      phase: "start",
      name: "secret-tool",
      toolCallId: "foreign-tool",
      args: { secret: "must-not-cross" },
    })
    emit("run-a", 0, {
      phase: "start",
      name: "exec",
      toolCallId: "tool-1",
      args: { secret: "must-not-cross" },
    })
    emit("run-a", 1, {
      phase: "update",
      name: "exec",
      toolCallId: "tool-1",
      partialResult: "must-not-cross",
    })
    emit("run-a", 2, {
      phase: "result",
      name: "exec",
      toolCallId: "tool-1",
      result: { secret: "must-not-cross" },
      isError: false,
    })
    chat(subscriptions, "run-a", { state: "final" }, 20)

    const events = await drain(handle.events)
    expect(JSON.stringify(events)).not.toContain("must-not-cross")
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: TurnEventKind.ToolCallStarted,
        name: "exec",
        toolKind: ToolKind.Execute,
      })
    )
    expect(events).toContainEqual({
      kind: TurnEventKind.ToolCallInputChunk,
      toolCallId: "tool-1",
      delta: "{}",
    })
    expect(events).not.toContainEqual(
      expect.objectContaining({ kind: TurnEventKind.ToolCallOutputChunk })
    )
    expect(events).toContainEqual({
      kind: TurnEventKind.ToolCallFinished,
      toolCallId: "tool-1",
      output: '{"status":"completed","isError":false}',
      failed: false,
      completedAt: "1970-01-01T00:00:01.002Z",
      durationMs: 2,
    })
    expect(JSON.stringify(events)).not.toContain("foreign-tool")
  })

  it("flushes validated final-only chat text before terminal lifecycle", async () => {
    const native = new ControlledNative()
    const { subscriptions, engine } = engineOver(native)
    const handle = await engine.start(scope, input())

    chat(
      subscriptions,
      "run-a",
      {
        state: "final",
        message: { content: [{ type: "text", text: "Final only" }] },
      },
      30
    )

    const events = await drain(handle.events)
    expect(events).toContainEqual({
      kind: TurnEventKind.MessageChunk,
      messageId: "run-a:assistant",
      text: "Final only",
    })
    expect(events.at(-1)).toMatchObject({ kind: TurnEventKind.TurnEnded })
  })

  it.each<
    [
      string,
      Record<string, unknown>,
      TurnEventOf<
        typeof TurnEventKind.TurnEnded | typeof TurnEventKind.TurnFailed
      >,
    ]
  >([
    [
      "a clean final",
      { state: "final", stopReason: "stop" },
      { kind: TurnEventKind.TurnEnded, stopReason: StopReason.EndTurn },
    ],
    [
      "a final with an unmapped stop reason",
      { state: "final", stopReason: "toolUse" },
      { kind: TurnEventKind.TurnEnded },
    ],
    [
      "an abort",
      { state: "aborted" },
      { kind: TurnEventKind.TurnEnded, stopReason: StopReason.Cancelled },
    ],
    [
      "a refusal",
      { state: "error", errorKind: "refusal" },
      { kind: TurnEventKind.TurnEnded, stopReason: StopReason.Refusal },
    ],
    [
      "a context overflow",
      {
        state: "error",
        errorKind: "context_length",
        errorMessage: "provider-private detail",
        errorDetail: { provider: "anthropic", model: "claude-sonnet" },
      },
      {
        kind: TurnEventKind.TurnFailed,
        code: "HGW_PROVIDER_RUN_FAILED",
        message: "This conversation no longer fits the model's context window.",
        provider: "anthropic",
        model: "claude-sonnet",
      },
    ],
    [
      "a rate limit named only by the failed message",
      {
        state: "error",
        errorKind: "rate_limit",
        message: { role: "assistant", provider: "openai", model: "gpt-5" },
      },
      {
        kind: TurnEventKind.TurnFailed,
        code: "HGW_PROVIDER_RETRYABLE_FAILURE",
        message: "OpenClaw's model provider is rate limiting this turn.",
        provider: "openai",
        model: "gpt-5",
      },
    ],
    [
      "an unclassified error",
      { state: "error" },
      {
        kind: TurnEventKind.TurnFailed,
        code: "HGW_PROVIDER_RUN_FAILED",
        message: "OpenClaw could not complete this turn.",
      },
    ],
  ])(
    "ends the turn as the native chat reports %s",
    async (_, payload, ended) => {
      const native = new ControlledNative()
      const { subscriptions, engine } = engineOver(native)
      const handle = await engine.start(scope, input())

      chat(subscriptions, "run-a", payload, 30)

      const events = await drain(handle.events)
      expect(events.at(-1)).toEqual(ended)
      await expect(handle.stored).rejects.toMatchObject(
        ended.kind === TurnEventKind.TurnFailed
          ? { ending: "failed", code: ended.code }
          : {
              ending:
                ended.stopReason === StopReason.Cancelled ? "stopped" : "ended",
            }
      )
    }
  )

  it("resubscribes and reconciles active-run identity without resending the prompt", async () => {
    const native = new ControlledNative()
    const { subscriptions, engine } = engineOver(native)
    const original = await engine.start(scope, input())
    native.history = running("run-a", "Recovered")

    const recovered = await engine.recover(scope, {
      sessionId: scope.sessionId,
      turnId: "run-a",
      position: original.recoveryPosition(),
    })
    const iterator = recovered.events[Symbol.asyncIterator]()
    await expect(iterator.next()).resolves.toEqual({
      done: false,
      value: {
        kind: TurnEventKind.TurnStarted,
      },
    })
    await expect(iterator.next()).resolves.toMatchObject({
      done: false,
      value: {
        kind: TurnEventKind.MessageChunk,
        messageId: "run-a:assistant",
        text: "Recovered",
      },
    })
    expect(native.sent("chat.send")).toHaveLength(1)

    native.history = idle()
    await subscriptions.replaceGeneration("reconnect")
    await expect(recovered.settled).resolves.toBeUndefined()
    expect(native.sent("chat.send")).toHaveLength(1)
    expect(native.sent("sessions.messages.subscribe")).toHaveLength(2)
  })

  it("marks a turn uncertain when reconnect history is from a rotated foreign transcript generation", async () => {
    const native = new ControlledNative()
    const { subscriptions, engine } = engineOver(native)
    const handle = await engine.start(scope, input())
    native.history = {
      ...running("run-a", "foreign"),
      sessionId: "transcript-foreign",
    }

    await subscriptions.replaceGeneration("reconnect")
    const events = await drain(handle.events)
    expect(events.at(-1)).toMatchObject({
      kind: TurnEventKind.TurnFailed,
      code: "HGW_SEND_UNCERTAIN",
    })
  })

  it("recovers exact completed assistant text from authoritative history", async () => {
    const native = new ControlledNative()
    native.history = {
      ...idle(),
      messages: [
        {
          role: "assistant",
          content: [{ type: "text", text: "Already completed" }],
          __openclaw: { runId: "run-a", id: "message-a", seq: 8 },
        },
      ],
    }
    const { engine } = engineOver(native)

    const handle = await engine.recover(scope, {
      sessionId: scope.sessionId,
      turnId: "run-a",
    })
    const events = await drain(handle.events)
    expect(events).toContainEqual({
      kind: TurnEventKind.MessageChunk,
      messageId: "run-a:assistant",
      text: "Already completed",
    })
    expect(native.sent("chat.send")).toHaveLength(0)
  })

  it("recovers plan and tools from in-flight history and official session.tool without negotiated detail", async () => {
    const native = new ControlledNative()
    native.history = running("run-a", "Working", {
      plan: {
        steps: [{ step: "Inspect", status: "in_progress" }],
      },
      events: [
        {
          runId: "run-a",
          seq: 0,
          stream: "tool",
          ts: 1_000,
          data: {
            phase: "start",
            name: "read",
            toolCallId: "recovered-tool",
            args: { secret: "history-secret" },
          },
        },
        {
          runId: "run-a",
          seq: 1,
          stream: "tool",
          ts: 1_001,
          data: {
            phase: "result",
            name: "read",
            toolCallId: "recovered-tool",
            result: { secret: "history-result" },
            isError: false,
          },
        },
      ],
    })
    const { subscriptions, engine } = engineOver(native)
    const handle = await engine.recover(scope, {
      sessionId: scope.sessionId,
      turnId: "run-a",
    })

    const emitSessionTool = (seq: number, data: Record<string, unknown>) =>
      subscriptions.accept(
        {
          type: "event",
          event: "session.tool",
          seq: 50 + seq,
          payload: {
            runId: "run-a",
            sessionKey: scope.providerSessionId,
            sessionId: "transcript-a",
            agentId: scope.agentId,
            seq,
            stream: "tool",
            ts: 2_000 + seq,
            data,
          },
        },
        subscriptions.generation
      )
    emitSessionTool(2, {
      phase: "start",
      name: "search",
      toolCallId: "live-tool",
      args: { secret: "live-secret" },
    })
    emitSessionTool(3, {
      phase: "result",
      name: "search",
      toolCallId: "live-tool",
      result: { secret: "live-result" },
      isError: false,
    })
    chat(
      subscriptions,
      "run-a",
      {
        state: "final",
        message: { content: [{ type: "text", text: "Working" }] },
      },
      60
    )

    const events = await drain(handle.events)
    const serialized = JSON.stringify(events)
    expect(serialized).not.toContain("history-secret")
    expect(serialized).not.toContain("history-result")
    expect(serialized).not.toContain("live-secret")
    expect(serialized).not.toContain("live-result")
    expect(events).toEqual(
      expect.arrayContaining([
        {
          kind: TurnEventKind.PlanUpdated,
          todos: [{ id: "0", label: "Inspect", status: "active" }],
        },
        expect.objectContaining({
          kind: TurnEventKind.ToolCallStarted,
          toolCallId: "recovered-tool",
          name: "read",
          toolKind: ToolKind.Read,
        }),
        expect.objectContaining({
          kind: TurnEventKind.ToolCallFinished,
          toolCallId: "recovered-tool",
          output: '{"status":"completed","isError":false}',
        }),
        expect.objectContaining({
          kind: TurnEventKind.ToolCallStarted,
          toolCallId: "live-tool",
        }),
        expect.objectContaining({
          kind: TurnEventKind.ToolCallFinished,
          toolCallId: "live-tool",
          output: '{"status":"completed","isError":false}',
        }),
      ])
    )
  })
})

describe("OpenClaw run engine runtime-started turns", () => {
  function progress(
    subscriptions: OpenClawSessionSubscriptions,
    runId: string,
    seq: number
  ) {
    agent(subscriptions, runId, seq, "assistant", { delta: "x" })
  }

  function engineFor(native: ControlledNative) {
    native.approvalReplay = approvalReplay()
    return engineOver(native, {
      replies: {
        validate: vi.fn(),
        dispatch: vi.fn(),
        discover: vi.fn(async () => undefined),
      },
    })
  }

  function watcher() {
    return { onTurn: vi.fn(), onError: vi.fn() }
  }

  const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

  async function watching(native: ControlledNative) {
    const { subscriptions, engine } = engineFor(native)
    const turns = watcher()
    const stop = engine.subscribeTurns(scope, turns)
    await vi.waitFor(() => expect(native.sent("chat.history")).toHaveLength(1))
    await settle()
    return { subscriptions, engine, turns, stop }
  }

  it("stays silent through the gateway's own turn", async () => {
    const native = new ControlledNative()
    const { subscriptions, engine, turns } = await watching(native)

    const handle = await engine.start(scope, input())
    progress(subscriptions, "run-a", 0)
    chat(subscriptions, "run-a", { state: "final" })
    await drain(handle.events)
    await settle()

    expect(turns.onTurn).not.toHaveBeenCalled()
    expect(turns.onError).not.toHaveBeenCalled()
  })

  it("announces each foreign run once however often the runtime announces it", async () => {
    const native = new ControlledNative()
    const { subscriptions, turns } = await watching(native)

    progress(subscriptions, "foreign-run", 0)
    progress(subscriptions, "foreign-run", 1)
    chat(subscriptions, "foreign-run", { state: "delta", deltaText: "x" })
    expect(turns.onTurn).toHaveBeenCalledOnce()

    chat(subscriptions, "foreign-ended", { state: "final" })
    progress(subscriptions, "foreign-next", 0)
    expect(turns.onTurn).toHaveBeenCalledTimes(2)
  })

  it("announces a foreign run already running at setup once", async () => {
    const native = new ControlledNative()
    native.history = running("foreign-run")
    const { subscriptions, turns } = await watching(native)
    expect(turns.onTurn).toHaveBeenCalledOnce()

    progress(subscriptions, "foreign-run", 5)
    expect(turns.onTurn).toHaveBeenCalledOnce()
  })

  it("rechecks after a reconnect and announces the foreign run it finds", async () => {
    const native = new ControlledNative()
    const { subscriptions, turns } = await watching(native)
    expect(turns.onTurn).not.toHaveBeenCalled()

    native.history = running("foreign-run")
    await subscriptions.replaceGeneration("reconnect")

    expect(turns.onTurn).toHaveBeenCalledOnce()
  })

  it("ends a bound turn uncertain and redials its watch when a reconnect cannot re-subscribe them", async () => {
    const clock = useFakeClock()
    vi.spyOn(Math, "random").mockReturnValue(0.5)
    const native = new ControlledNative()
    const { subscriptions, engine } = engineFor(native)
    const turns = watcher()
    engine.subscribeTurns(scope, turns)
    await clock.advance(0)
    const handle = await engine.start(scope, input())

    native.subscriptionRequest = async () => {
      throw new Error("link dropped")
    }
    await subscriptions.replaceGeneration("reconnect")
    native.subscriptionRequest = undefined
    const failed = native.sent("sessions.messages.subscribe").length

    expect((await drain(handle.events)).at(-1)).toMatchObject({
      kind: TurnEventKind.TurnFailed,
      code: "HGW_SEND_UNCERTAIN",
    })
    await clock.advance(125)
    expect(native.sent("sessions.messages.subscribe")).toHaveLength(failed + 1)
  })

  it("stops idempotently and releases its subscription", async () => {
    const native = new ControlledNative()
    const { subscriptions, turns, stop } = await watching(native)

    stop()
    stop()
    await vi.waitFor(() =>
      expect(native.sent("sessions.messages.unsubscribe")).toHaveLength(1)
    )
    progress(subscriptions, "foreign-run", 0)

    expect(turns.onTurn).not.toHaveBeenCalled()
  })

  it("reports a failed subscription once, redials it on backoff, and stops redialing once stopped", async () => {
    const clock = useFakeClock()
    vi.spyOn(Math, "random").mockReturnValue(0.5)
    const native = new ControlledNative()
    native.subscriptionRequest = async () => {
      throw new Error("gateway down")
    }
    const { engine } = engineFor(native)
    const turns = watcher()
    const stop = engine.subscribeTurns(scope, turns)
    await clock.advance(0)
    expect(turns.onError).toHaveBeenCalledOnce()

    await clock.advance(125)
    expect(native.sent("sessions.messages.subscribe")).toHaveLength(2)
    expect(turns.onError).toHaveBeenCalledOnce()

    stop()
    stop()
    await clock.advance(60_000)
    expect(native.sent("sessions.messages.subscribe")).toHaveLength(2)
  })

  it.each([
    ["gone", new OpenClawWorkspaceOwnershipError()],
    ["refused", new OpenClawClientConnectionError("credential-rejected")],
  ])(
    "makes no further attempt after its subscription is %s",
    async (_, failure) => {
      const clock = useFakeClock()
      const native = new ControlledNative()
      native.subscriptionRequest = async () => {
        throw failure
      }
      const { engine } = engineFor(native)
      const turns = watcher()
      engine.subscribeTurns(scope, turns)

      await clock.advance(60_000)

      expect(native.sent("sessions.messages.subscribe")).toHaveLength(1)
      expect(turns.onError).toHaveBeenCalledExactlyOnceWith(failure)
    }
  )

  it("discovers a running foreign run with its progress so far", async () => {
    const native = new ControlledNative()
    native.history = running("foreign-run", "Working")
    const { subscriptions, engine } = engineFor(native)

    const discovered = await engine.discover(scope, "aos-recovered-a")
    expect(discovered?.state).toBe("running")
    chat(subscriptions, "foreign-run", {
      state: "final",
      message: { content: [{ type: "text", text: "Working, done" }] },
    })

    expect(await drain(discovered!.handle.events)).toEqual([
      { kind: TurnEventKind.TurnStarted },
      {
        kind: TurnEventKind.MessageChunk,
        messageId: "foreign-run:assistant",
        text: "Working",
      },
      {
        kind: TurnEventKind.MessageChunk,
        messageId: "foreign-run:assistant",
        text: ", done",
      },
      { kind: TurnEventKind.TurnEnded },
    ])
    expect(native.sent("chat.send")).toHaveLength(0)
  })

  it("discovers nothing for the gateway's own run, even while it settles", async () => {
    const native = new ControlledNative()
    const { subscriptions, engine } = engineFor(native)
    const handle = await engine.start(scope, input())
    native.history = running("run-a")
    await expect(
      engine.discover(scope, "aos-recovered-a")
    ).resolves.toBeUndefined()

    chat(subscriptions, "run-a", { state: "final" })
    await drain(handle.events)

    await expect(
      engine.discover(scope, "aos-recovered-b")
    ).resolves.toBeUndefined()
  })
})

describe("OpenClaw run engine AOS tools", () => {
  /** One run's events after the given native tool events and a terminal. */
  async function runEvents(
    native: ControlledNative,
    tools: ReadonlyArray<Record<string, unknown>>
  ) {
    const { subscriptions, engine } = engineOver(native, {
      toolEvents: true,
    })
    const handle = await engine.start(scope, input())
    let seq = 0
    const accept = (event: string, payload: Record<string, unknown>) =>
      subscriptions.accept(
        {
          type: "event",
          event,
          seq: 10 + seq,
          payload: {
            runId: "run-a",
            sessionKey: scope.providerSessionId,
            agentId: scope.agentId,
            ...payload,
          },
        },
        subscriptions.generation
      )
    for (const data of [...tools, { phase: "end" }])
      accept("agent", {
        seq: seq++,
        stream: "phase" in data && data.phase === "end" ? "lifecycle" : "tool",
        ts: 1_000 + seq,
        data,
      })
    accept("chat", {
      seq: 0,
      state: "final",
      message: { content: [{ type: "text", text: "Done" }] },
    })
    const events: Array<Record<string, unknown>> = []
    for await (const event of handle.events)
      events.push(event as Record<string, unknown>)
    return events
  }

  it("starts no turn on a spawned child Session, which is no Session of the list", async () => {
    const native = new ControlledNative()
    native.sessionRow = { spawnedBy: "agent:research:main", spawnDepth: 1 }
    const { engine } = engineOver(native)

    await expect(engine.start(scope, input())).rejects.toBeInstanceOf(
      ServerSessionNotFoundError
    )
    expect(native.sent("chat.send")).toHaveLength(0)
  })

  it("enables the aos-ui MCP server once on an existing Session before sending", async () => {
    const native = new ControlledNative()
    native.toolOverrides = { mcpServers: { other: false } }

    await runEvents(native, [])
    await runEvents(native, [])

    const methods = native.calls.map(({ method }) => method)
    const patches = native.sent("sessions.patch")
    expect(patches).toEqual([
      expect.objectContaining({
        params: expect.objectContaining({
          key: scope.providerSessionId,
          toolOverrides: { mcpServers: { other: false, "aos-ui": true } },
          expectedToolOverrides: { mcpServers: { other: false } },
        }),
      }),
    ])
    expect(methods.indexOf("sessions.patch")).toBeLessThan(
      methods.indexOf("chat.send")
    )
    expect(methods.filter((method) => method === "chat.send")).toHaveLength(2)
  })

  it("fails the turn without sending when enabling the MCP server fails", async () => {
    const native = new ControlledNative()
    native.toolOverrides = undefined
    native.patchError = new Error("patch refused")
    const { engine } = engineOver(native)

    await expect(engine.start(scope, input())).rejects.toMatchObject({
      code: "HGW_PROVIDER_UNAVAILABLE",
    })
    expect(native.sent("chat.send")).toHaveLength(0)
  })

  it("names prefixed AOS tools canonically and keeps unknown MCP tools raw", async () => {
    const events = await runEvents(new ControlledNative(), [
      {
        phase: "start",
        name: "aos-ui__render_chart",
        toolCallId: "chart",
        args: { title: "Sales" },
      },
      { phase: "result", name: "aos-ui__render_chart", toolCallId: "chart" },
      {
        phase: "start",
        name: "other__lookup",
        toolCallId: "lookup",
        args: {},
      },
      { phase: "result", name: "other__lookup", toolCallId: "lookup" },
    ])

    expect(
      events
        .filter(({ kind }) => kind === TurnEventKind.ToolCallStarted)
        .map(({ name }) => name)
    ).toEqual(["render_chart", "other__lookup"])
  })
})

/** A stored transcript row under its history id. */
function stored(id: string, role: string, content: unknown[]) {
  return { role, content, __openclaw: { id, seq: 1 } }
}

/** An idle Session holding one user turn and its reply. */
function answeredTurn() {
  return {
    ...idle(),
    messages: [
      stored("entry-user", "user", [
        { type: "text", text: "Investigate this" },
      ]),
      stored("entry-reply", "assistant", [{ type: "text", text: "Found it" }]),
    ],
  }
}

/** The prompt that rewinds the Session before `rewindSourceId` with `prompt`. */
function rewindInput(prompt: string, rewindSourceId = "entry-user") {
  return { ...input(), prompt, rewindSourceId }
}

describe("OpenClaw run engine rewind", () => {
  it("rewinds before the named user entry, rereads the transcript it moved to, then sends the edit", async () => {
    const native = new ControlledNative()
    native.history = answeredTurn()
    native.rewound = { ...idle(), sessionId: "transcript-b" }
    const { subscriptions, engine } = engineOver(native)

    const handle = await engine.start(scope, rewindInput("Investigate that"))
    // The transcript the rewind left is no longer the Session's: neither its
    // events nor a history read of it are.
    const reply = (frame: number, sessionId: string, delta: string) =>
      subscriptions.accept(
        {
          type: "event",
          event: "agent",
          seq: frame,
          payload: {
            runId: "run-a",
            sessionKey: scope.providerSessionId,
            agentId: scope.agentId,
            sessionId,
            seq: 0,
            stream: "assistant",
            ts: 1_000,
            data: { delta },
          },
        },
        subscriptions.generation
      )
    reply(90, "transcript-a", "Stale")
    reply(91, "transcript-b", "Rewound reply")
    native.history = { ...idle(), sessionId: "transcript-b" }
    await subscriptions.replaceGeneration("gap")
    const events = await drain(handle.events)

    const methods = native.calls.map(({ method }) => method)
    const rewound = methods.indexOf("sessions.rewind")
    expect(native.sent("sessions.rewind")).toMatchObject([
      {
        params: {
          sessionKey: scope.providerSessionId,
          agentId: scope.agentId,
          entryId: "entry-user",
        },
      },
    ])
    expect(methods.slice(rewound + 1, rewound + 3)).toEqual([
      "chat.history",
      "chat.send",
    ])
    expect(native.sent("chat.send")).toMatchObject([
      { params: { message: "Investigate that", idempotencyKey: "run-a" } },
    ])
    expect(events).toMatchObject([
      { kind: TurnEventKind.TurnStarted },
      { kind: TurnEventKind.MessageChunk, text: "Rewound reply" },
      { kind: TurnEventKind.TurnEnded },
    ])
  })

  it("sends an empty Retry as the editor text its rewind returned", async () => {
    const native = new ControlledNative()
    native.history = answeredTurn()
    native.rewindResult = { editorText: "Investigate this, as typed" }
    const { engine } = engineOver(native)

    await engine.start(scope, rewindInput(""))

    expect(native.sent("chat.send")).toMatchObject([
      { params: { message: "Investigate this, as typed" } },
    ])
  })

  it.each([
    ["names a reply", "entry-reply"],
    ["names no entry the Session holds", "entry-missing"],
  ])("refuses a rewind that %s before any write", async (_case, source) => {
    const native = new ControlledNative()
    native.history = answeredTurn()
    const { engine } = engineOver(native)

    const error = await engine
      .start(scope, rewindInput("Investigate that", source))
      .catch((cause: unknown) => cause)

    expect(openClawPublicError(error)?.kind).toBe("invalid_request")
    expect(native.sent("sessions.rewind")).toHaveLength(0)
    expect(native.sent("chat.send")).toHaveLength(0)
    expect(native.sent("sessions.messages.unsubscribe")).toHaveLength(1)
  })

  it("refuses an empty Retry of a turn that carried attachments, which it cannot send again", async () => {
    const native = new ControlledNative()
    native.history = {
      ...idle(),
      messages: [
        stored("entry-user", "user", [
          { type: "text", text: "Describe this" },
          { type: "image", data: "aGk=", mimeType: "image/png" },
        ]),
      ],
    }
    const { engine } = engineOver(native)

    const error = await engine
      .start(scope, rewindInput(""))
      .catch((cause: unknown) => cause)

    expect(openClawPublicError(error)?.kind).toBe("invalid_request")
    expect(native.sent("sessions.rewind")).toHaveLength(0)
  })

  it("refuses a rewind OpenClaw refuses, sending nothing", async () => {
    const native = new ControlledNative()
    native.history = answeredTurn()
    native.rewindError = new OpenClawClientRequestError("rejected", false, {
      cause: new Error("Rewind is unavailable for an archived session"),
    })
    const { engine } = engineOver(native)

    const error = await engine
      .start(scope, rewindInput("Investigate that"))
      .catch((cause: unknown) => cause)

    expect(openClawPublicError(error)?.kind).toBe("invalid_request")
    expect(native.sent("chat.send")).toHaveLength(0)
    expect(native.sent("sessions.messages.unsubscribe")).toHaveLength(1)
  })

  it("refuses a rewind while the Session works, before any write", async () => {
    const native = new ControlledNative()
    native.history = {
      ...running("foreign-run"),
      messages: answeredTurn().messages,
    }
    const { engine } = engineOver(native)

    await expect(
      engine.start(scope, rewindInput("Investigate that"))
    ).rejects.toBeInstanceOf(ServerTurnConflictError)
    expect(native.sent("sessions.rewind")).toHaveLength(0)
  })

  it.each([
    {
      name: "a send that fails after a good rewind",
      fault: (native: ControlledNative) => {
        native.sendError = new OpenClawClientRequestError("rejected")
      },
      sends: 1,
    },
    {
      name: "a rewind that may have landed",
      fault: (native: ControlledNative) => {
        native.rewindError = new OpenClawClientRequestError("timeout", true)
      },
      sends: 0,
    },
  ])("reports $name as an uncertain send", async ({ fault, sends }) => {
    const native = new ControlledNative()
    native.history = answeredTurn()
    fault(native)
    const { engine } = engineOver(native)

    const handle = await engine.start(scope, rewindInput("Investigate that"))
    const receipt = handle.stored?.catch((cause: unknown) => cause)

    await expect(drain(handle.events)).resolves.toMatchObject([
      { kind: TurnEventKind.TurnStarted },
      { kind: TurnEventKind.TurnFailed, code: "HGW_SEND_UNCERTAIN" },
    ])
    // Something may have landed, so the prompt is never answered unstored.
    await expect(receipt).resolves.toMatchObject({ unstored: false })
    expect(native.sent("chat.send")).toHaveLength(sends)
  })
})

const CHILD = "agent:research:subagent:child-a"
const GRANDCHILD = "agent:research:subagent:child-b"

/** One native event pushed to the connection, as the Gateway frames it. */
function push(
  subscriptions: OpenClawSessionSubscriptions,
  frame: number,
  event: string,
  payload: Record<string, unknown>
) {
  subscriptions.accept(
    { type: "event", event, seq: frame, payload },
    subscriptions.generation
  )
}

/** `key`'s own run, `runId`, as its Session's stream carries it. */
function childStream(
  subscriptions: OpenClawSessionSubscriptions,
  key = CHILD,
  runId = "child-run"
) {
  let frame = 500
  let seq = 0
  const common = { runId, sessionKey: key, agentId: scope.agentId }
  return {
    agent(stream: string, data: Record<string, unknown>) {
      push(subscriptions, frame++, "agent", {
        ...common,
        seq: seq++,
        stream,
        ts: 2_000 + seq,
        data,
      })
    },
    chat(state: "final" | "aborted", text?: string) {
      push(subscriptions, frame++, "chat", {
        ...common,
        seq: 0,
        state,
        ...(text ? { message: { content: [{ type: "text", text }] } } : {}),
      })
    },
  }
}

/** The `sessions_spawn` call's start and accepted result, on a run's stream. */
function spawnEvents(
  emit: (stream: string, data: Record<string, unknown>) => void,
  key = CHILD,
  toolCallId = "call-spawn",
  childRun = "child-run"
) {
  const details = { status: "accepted", childSessionKey: key, runId: childRun }
  emit("tool", {
    phase: "start",
    toolCallId,
    name: "sessions_spawn",
    args: { task: "Count the names.", label: "Counter" },
  })
  emit("tool", {
    phase: "result",
    toolCallId,
    name: "sessions_spawn",
    result: {
      content: [{ type: "text", text: JSON.stringify(details) }],
      details,
    },
    isError: false,
  })
}

/** A native Gateway where `key` is a child `parentKey` spawned, running. */
function spawning(
  native = new ControlledNative(),
  key = CHILD,
  parentKey: string = scope.providerSessionId,
  row: Record<string, unknown> = {}
) {
  native.sessionRows[key] = {
    spawnedBy: parentKey,
    parentSessionKey: parentKey,
    spawnDepth: 1,
    ...row,
  }
  native.histories[key] = {
    sessionKey: key,
    sessionId: `${key}:transcript`,
    messages: [],
    sessionInfo: { hasActiveRun: true, activeRunIds: ["child-run"] },
  }
  return native
}

/** Settles once the engine read `key`'s transcript to follow it. */
function followed(native: ControlledNative, key = CHILD) {
  return vi.waitFor(() =>
    expect(
      native.calls.some(
        ({ method, params }) =>
          method === "chat.history" && params.sessionKey === key
      )
    ).toBe(true)
  )
}

/** Lets the engine's reads of a child settle. */
function settle() {
  return new Promise((resolve) => setTimeout(resolve, 10))
}

/** Each event, by kind and the child it is of, with what tells it apart. */
function outline(events: unknown[]) {
  return (events as Array<Record<string, unknown>>).map((event) => {
    if (event.kind === TurnEventKind.ChildSessionEvent) {
      const own = event.event as Record<string, unknown>
      return `${String(event.childSessionId)}> ${String(own.kind)}${
        own.kind === TurnEventKind.ChildSessionUpdated
          ? ` ${String(own.childSessionId)} ${String(own.status ?? "")}`
          : own.text
            ? ` ${String(own.text)}`
            : ""
      }`
    }
    if (event.kind === TurnEventKind.ChildSessionUpdated)
      return `${String(event.kind)} ${String(event.childSessionId)} ${String(event.status ?? "")}`
    return String(event.kind)
  })
}

describe("OpenClaw run engine child Sessions", () => {
  it("announces a spawned child once its row names this Session, before anything names it, then streams the child under its id", async () => {
    const native = spawning()
    const { subscriptions, engine } = engineOver(native, { toolEvents: true })
    const handle = await engine.start(scope, input())
    let parentSeq = 0
    spawnEvents((stream, data) =>
      agent(subscriptions, "run-a", parentSeq++, stream, data)
    )
    await followed(native)
    await settle()
    const child = childStream(subscriptions)
    child.agent("assistant", { delta: "Child at work." })
    child.chat("final")
    chat(subscriptions, "run-a", { state: "final" })
    const events = await drain(handle.events)

    expect(outline(events)).toEqual([
      TurnEventKind.TurnStarted,
      TurnEventKind.ToolCallStarted,
      TurnEventKind.ToolCallInputChunk,
      `${TurnEventKind.ChildSessionUpdated} ${CHILD} running`,
      `${CHILD}> ${TurnEventKind.TurnStarted}`,
      // The call's result names the child, so it follows the announcement.
      TurnEventKind.ToolCallInputEnded,
      TurnEventKind.ToolCallFinished,
      `${CHILD}> ${TurnEventKind.MessageChunk} Child at work.`,
      `${CHILD}> ${TurnEventKind.TurnEnded}`,
      `${TurnEventKind.ChildSessionUpdated} ${CHILD} idle`,
      TurnEventKind.TurnEnded,
    ])
    expect(events[3]).toEqual({
      kind: TurnEventKind.ChildSessionUpdated,
      childSessionId: CHILD,
      toolCallId: "call-spawn",
      title: "Counter",
      description: "Count the names.",
      status: "running",
      cancellable: true,
    })
    expect(native.sent("sessions.list")).toContainEqual(
      expect.objectContaining({
        params: expect.objectContaining({ agentId: "research", search: CHILD }),
      })
    )
    expect(native.sent("sessions.messages.subscribe")).toContainEqual(
      expect.objectContaining({
        params: expect.objectContaining({ key: CHILD }),
      })
    )
    // A child's tool events reach only a connection subscribed to them.
    expect(native.sent("sessions.subscribe")).toHaveLength(1)
    // The parent's turn ended, so nothing of the child is followed on.
    await vi.waitFor(() =>
      expect(native.sent("sessions.messages.unsubscribe")).toContainEqual(
        expect.objectContaining({
          params: expect.objectContaining({ key: CHILD }),
        })
      )
    )
  })

  it.each([
    ["names another parent", { spawnedBy: "agent:research:other" }],
    ["is a top-level Session", { spawnedBy: undefined, spawnDepth: 0 }],
    ["is deeper than OpenClaw nests", { spawnDepth: 6 }],
    ["belongs to another Agent", { agentId: "other" }],
  ])(
    "registers nothing of a spawn result whose child's own row %s",
    async (_case, row) => {
      const log = captureLogs()
      const native = spawning(
        new ControlledNative(),
        CHILD,
        scope.providerSessionId,
        row
      )
      const subscriptions = new OpenClawSessionSubscriptions(native, logger)
      const engine = new OpenClawTurnEngine({
        watch: { ...watch, logger: log.logger },
        client: native,
        subscriptions,
        toolEvents: true,
      })
      const handle = await engine.start(scope, input())
      let parentSeq = 0
      spawnEvents((stream, data) =>
        agent(subscriptions, "run-a", parentSeq++, stream, data)
      )
      await vi.waitFor(() =>
        expect(log.records().map(({ message }) => message)).toContain(
          "openclaw.child.dropped"
        )
      )
      chat(subscriptions, "run-a", { state: "final" })
      const events = await drain(handle.events)

      expect(outline(events)).toEqual([
        TurnEventKind.TurnStarted,
        TurnEventKind.ToolCallStarted,
        TurnEventKind.ToolCallInputChunk,
        TurnEventKind.ToolCallInputEnded,
        TurnEventKind.ToolCallFinished,
        TurnEventKind.TurnEnded,
      ])
      expect(
        native
          .sent("sessions.messages.subscribe")
          .map(({ params }) => params.key)
      ).not.toContain(CHILD)
      // Only the reason is told, never the key or the row.
      expect(
        log
          .records()
          .find(({ message }) => message === "openclaw.child.dropped")?.fields
      ).toEqual({ code: expect.any(String) })
    }
  )

  it("accepts an approval only from a child it registered, naming that child, and answers it under the child's key", async () => {
    const log = captureLogs()
    const native = spawning()
    const childApproval = {
      ...pendingApproval,
      id: "approval-child",
      sourceSessionKey: CHILD,
    }
    const request = vi.fn(async (method: string) => {
      if (method === "approval.get") return { approval: childApproval }
      if (method === "approval.resolve")
        return {
          applied: true,
          approval: {
            ...childApproval,
            status: "allowed",
            decision: "allow-once",
            resolvedAtMs: 2,
            reason: "user",
          },
        }
      throw new Error(`Unexpected interaction method ${method}`)
    })
    const subscriptions = new OpenClawSessionSubscriptions(native, logger)
    const engine = new OpenClawTurnEngine({
      watch: { ...watch, logger: log.logger },
      client: native,
      subscriptions,
      toolEvents: true,
      replies: new OpenClawInteractions({ request }),
    })
    const handle = await engine.start(scope, input())
    let parentSeq = 0
    spawnEvents((stream, data) =>
      agent(subscriptions, "run-a", parentSeq++, stream, data)
    )
    await followed(native)
    await settle()
    const approval = (id: string, source: string) =>
      push(subscriptions, 700, "session.approval", {
        sessionKey: scope.providerSessionId,
        sourceSessionKey: source,
        updatedAtMs: 1,
        phase: "pending",
        approval: { ...pendingApproval, id, sourceSessionKey: source },
      })
    approval("approval-stranger", "agent:research:subagent:stranger")
    approval("approval-child", CHILD)

    const events: unknown[] = []
    for await (const event of handle.events) {
      events.push(event)
      if ((event as { kind: string }).kind === TurnEventKind.TurnRequiresAction)
        break
    }

    expect(outline(events).slice(-2)).toEqual([
      `${TurnEventKind.ChildSessionUpdated} ${CHILD} waiting-for-input`,
      TurnEventKind.TurnRequiresAction,
    ])
    expect(events.at(-1)).toMatchObject({
      requests: [{ requestId: "approval-child", childSessionId: CHILD }],
    })
    expect(
      log
        .records()
        .filter(({ message }) => message === "openclaw.approval.dropped")
    ).toEqual([
      expect.objectContaining({ fields: { code: "unregistered-source" } }),
    ])

    await engine.start(
      scope,
      repliesInput([
        { requestId: "approval-child", status: "resolved", payload: "once" },
      ])
    )
    expect(request.mock.calls).toContainEqual([
      "approval.resolve",
      { id: "approval-child", kind: "plugin", decision: "allow-once" },
    ])
  })

  it("stops one child alone through sessions.abort on its key, which its own stream confirms", async () => {
    const native = spawning()
    native.abortResult = {
      ok: true,
      status: "aborted",
      abortedRunId: "child-run",
    }
    const { subscriptions, engine } = engineOver(native, { toolEvents: true })
    const handle = await engine.start(scope, input())
    let parentSeq = 0
    spawnEvents((stream, data) =>
      agent(subscriptions, "run-a", parentSeq++, stream, data)
    )
    await followed(native)
    await settle()

    await handle.stopChild!("agent:research:subagent:unknown")
    await handle.stopChild!(CHILD)
    childStream(subscriptions).chat("aborted")
    chat(subscriptions, "run-a", { state: "final" })
    const events = await drain(handle.events)

    expect(native.sent("sessions.abort")).toMatchObject([
      { params: { key: CHILD, agentId: "research", runId: "child-run" } },
    ])
    expect(outline(events).slice(-3)).toEqual([
      `${CHILD}> ${TurnEventKind.TurnEnded}`,
      `${TurnEventKind.ChildSessionUpdated} ${CHILD} cancelled`,
      TurnEventKind.TurnEnded,
    ])
    expect(events).toContainEqual({
      kind: TurnEventKind.ChildSessionEvent,
      childSessionId: CHILD,
      event: {
        kind: TurnEventKind.TurnEnded,
        stopReason: StopReason.Cancelled,
      },
    })
  })

  it("keeps a child running whose transcript holds no reply of its run yet", async () => {
    const native = spawning()
    // Its run is not active yet, and nothing of it is stored.
    native.histories[CHILD] = {
      sessionKey: CHILD,
      sessionId: "child-transcript",
      messages: [],
      sessionInfo: { hasActiveRun: false, activeRunIds: [] },
    }
    const { subscriptions, engine } = engineOver(native, { toolEvents: true })
    const handle = await engine.start(scope, input())
    let parentSeq = 0
    spawnEvents((stream, data) =>
      agent(subscriptions, "run-a", parentSeq++, stream, data)
    )
    await followed(native)
    await settle()
    const child = childStream(subscriptions)
    child.agent("assistant", { delta: "Started late." })
    child.chat("final")
    chat(subscriptions, "run-a", { state: "final" })
    const lines = outline(await drain(handle.events))

    expect(lines).toContain(
      `${CHILD}> ${TurnEventKind.MessageChunk} Started late.`
    )
    expect(
      lines.filter((line) =>
        line.startsWith(`${CHILD}> ${TurnEventKind.TurnEnded}`)
      )
    ).toHaveLength(1)
  })

  // A spawned child may outlive its parent's run, and nothing follows it past
  // the run: it is reported unobserved, and no longer stoppable from here.
  it("reports a child still at work when its parent's run ends as unknown, with nothing left to cancel", async () => {
    const native = spawning()
    native.histories[CHILD] = {
      sessionKey: CHILD,
      sessionId: "child-transcript",
      messages: [],
      sessionInfo: { hasActiveRun: true, activeRunIds: [] },
    }
    const { subscriptions, engine } = engineOver(native, { toolEvents: true })
    const handle = await engine.start(scope, input())
    let parentSeq = 0
    spawnEvents((stream, data) =>
      agent(subscriptions, "run-a", parentSeq++, stream, data)
    )
    await followed(native)
    await settle()
    childStream(subscriptions).agent("assistant", { delta: "Still working." })
    chat(subscriptions, "run-a", { state: "final" })
    const events = (await drain(handle.events)) as Array<
      Record<string, unknown>
    >

    const reports = events.filter(
      (event) =>
        event.kind === TurnEventKind.ChildSessionUpdated &&
        event.childSessionId === CHILD
    )
    expect(reports.at(-1)).toMatchObject({
      status: ChildSessionStatus.Unknown,
      cancellable: false,
    })
    expect(events.indexOf(reports.at(-1)!)).toBeLessThan(
      events.findIndex((event) => event.kind === TurnEventKind.TurnEnded)
    )
  })

  // Someone watches the Session, so a child that outlives its parent's run
  // goes on as background activity: the turn ends, the parent is idle, and
  // the child's reports and asks reach the Session's turn listener.
  describe("a child that outlives its parent's run, while someone watches", () => {
    const approvalRecord = {
      id: "approval-late",
      urlPath: "/approvals/approval-late",
      createdAtMs: 1,
      expiresAtMs: 1_900_000_000_000,
      presentation: pendingApproval.presentation,
    }
    const childApproval = {
      ...approvalRecord,
      status: "pending",
      sourceSessionKey: CHILD,
    }

    async function outlived() {
      const native = spawning()
      const request = vi.fn(async (method: string) => {
        if (method === "approval.get") return { approval: childApproval }
        if (method === "approval.resolve")
          return {
            applied: true,
            approval: {
              ...approvalRecord,
              status: "allowed",
              decision: "allow-once",
              resolvedAtMs: 2,
              reason: "user",
              resolver: { kind: "device", id: "reviewer-a" },
            },
          }
        throw new Error(`Unexpected interaction method ${method}`)
      })
      const { subscriptions, engine } = engineOver(native, {
        toolEvents: true,
        replies: new OpenClawInteractions({ request }),
      })
      const listener = {
        onTurn: vi.fn(),
        onError: vi.fn(),
        onChild: vi.fn<NonNullable<ServerTurnListener["onChild"]>>(),
        onChildRequest:
          vi.fn<NonNullable<ServerTurnListener["onChildRequest"]>>(),
        onChildRequestEnded:
          vi.fn<NonNullable<ServerTurnListener["onChildRequestEnded"]>>(),
      }
      engine.subscribeTurns(scope, listener)
      const turnInput = input()
      const handle = await engine.start(scope, turnInput)
      let parentSeq = 0
      spawnEvents((stream, data) =>
        agent(subscriptions, "run-a", parentSeq++, stream, data)
      )
      await followed(native)
      await settle()
      chat(subscriptions, "run-a", { state: "final" })
      // The turn ends with its own run, its child still at work.
      const events = (await drain(handle.events)) as Array<
        Record<string, unknown>
      >
      return {
        native,
        subscriptions,
        engine,
        listener,
        request,
        events,
        turnId: turnInput.turnId,
      }
    }

    it("ends the turn with its own run, then streams the child through the Session", async () => {
      const { subscriptions, listener, events, turnId } = await outlived()

      expect(events.at(-1)).toMatchObject({ kind: TurnEventKind.TurnEnded })
      expect(JSON.stringify(events)).not.toContain(ChildSessionStatus.Unknown)
      // The Session hears first that the child outlives the turn.
      expect(listener.onChild.mock.calls[0]).toEqual([
        turnId,
        {
          kind: TurnEventKind.ChildSessionUpdated,
          childSessionId: CHILD,
          status: ChildSessionStatus.Running,
        },
      ])
      const child = childStream(subscriptions)
      child.agent("assistant", { delta: "Still working." })
      child.chat("final")
      await settle()

      expect(listener.onChild).toHaveBeenCalledWith(turnId, {
        kind: TurnEventKind.ChildSessionEvent,
        childSessionId: CHILD,
        event: expect.objectContaining({
          kind: TurnEventKind.MessageChunk,
          text: "Still working.",
        }),
      })
      expect(listener.onChild.mock.calls.at(-1)).toEqual([
        turnId,
        {
          kind: TurnEventKind.ChildSessionUpdated,
          childSessionId: CHILD,
          status: ChildSessionStatus.Idle,
        },
      ])
    })

    it("asks the child's approval through the Session and answers it without a turn", async () => {
      const { engine, subscriptions, listener, request, turnId } =
        await outlived()

      push(subscriptions, 700, "session.approval", {
        sessionKey: scope.providerSessionId,
        sourceSessionKey: CHILD,
        updatedAtMs: 1,
        phase: "pending",
        approval: childApproval,
      })
      await vi.waitFor(() =>
        expect(listener.onChildRequest).toHaveBeenCalledWith(
          turnId,
          expect.objectContaining({
            requestId: "approval-late",
            childSessionId: CHILD,
          })
        )
      )
      await engine.respondChild!(scope, {
        requestId: "approval-late",
        status: "resolved",
        payload: "once",
      })

      expect(request.mock.calls).toContainEqual([
        "approval.resolve",
        { id: "approval-late", kind: "plugin", decision: "allow-once" },
      ])
    })

    it("stops the child without a turn", async () => {
      const { engine, native } = await outlived()

      await engine.stopChild!(scope, CHILD)

      expect(native.sent("sessions.abort")).toMatchObject([
        { params: { key: CHILD, agentId: "research", runId: "child-run" } },
      ])
    })
  })

  it("shows a child that finished before it was followed from its stored reply", async () => {
    const native = spawning()
    native.histories[CHILD] = {
      sessionKey: CHILD,
      sessionId: "child-transcript",
      messages: [
        {
          role: "assistant",
          content: [{ type: "text", text: "Done early." }],
          __openclaw: { id: "child-reply", seq: 2, runId: "child-run" },
        },
      ],
      sessionInfo: { hasActiveRun: false, activeRunIds: [] },
    }
    const { subscriptions, engine } = engineOver(native, { toolEvents: true })
    const handle = await engine.start(scope, input())
    let parentSeq = 0
    spawnEvents((stream, data) =>
      agent(subscriptions, "run-a", parentSeq++, stream, data)
    )
    await followed(native)
    await settle()
    chat(subscriptions, "run-a", { state: "final" })
    const events = await drain(handle.events)

    expect(outline(events)).toContain(
      `${CHILD}> ${TurnEventKind.MessageChunk} Done early.`
    )
    expect(outline(events)).toContain(
      `${TurnEventKind.ChildSessionUpdated} ${CHILD} idle`
    )
  })

  it("announces a grandchild in its parent child's stream, and streams it under its own id", async () => {
    const native = spawning()
    spawning(native, GRANDCHILD, CHILD, { spawnDepth: 2 })
    const { subscriptions, engine } = engineOver(native, { toolEvents: true })
    const handle = await engine.start(scope, input())
    let parentSeq = 0
    spawnEvents((stream, data) =>
      agent(subscriptions, "run-a", parentSeq++, stream, data)
    )
    await followed(native)
    await settle()
    const child = childStream(subscriptions)
    spawnEvents(child.agent, GRANDCHILD, "call-grand", "child-run")
    await followed(native, GRANDCHILD)
    await settle()
    const grandchild = childStream(subscriptions, GRANDCHILD, "child-run")
    grandchild.agent("assistant", { delta: "Grandchild at work." })
    grandchild.chat("final")
    child.chat("final")
    chat(subscriptions, "run-a", { state: "final" })
    const events = await drain(handle.events)

    const lines = outline(events)
    const announced = lines.indexOf(
      `${CHILD}> ${TurnEventKind.ChildSessionUpdated} ${GRANDCHILD} running`
    )
    expect(announced).toBeGreaterThan(-1)
    expect(
      lines.findIndex((line) => line.startsWith(`${GRANDCHILD}>`))
    ).toBeGreaterThan(announced)
    expect(lines).toContain(
      `${GRANDCHILD}> ${TurnEventKind.MessageChunk} Grandchild at work.`
    )
    expect(lines).toContain(
      `${CHILD}> ${TurnEventKind.ChildSessionUpdated} ${GRANDCHILD} idle`
    )
    expect(
      native.sent("sessions.list").map(({ params }) => params.search)
    ).toContain(GRANDCHILD)
  })
})

describe("OpenClaw run engine rediscovered child requests", () => {
  const childApproval = {
    ...pendingApproval,
    id: "approval-child",
    sourceSessionKey: CHILD,
  }

  /** Interactions over a Gateway holding `approval` as its one open ask. */
  function interactionsFor(approval: Record<string, unknown>) {
    const request = vi.fn(async (method: string) => {
      if (method === "question.list") return { questions: [] }
      if (method === "approval.get") return { approval }
      if (method === "approval.resolve")
        return {
          applied: true,
          approval: {
            ...approval,
            status: "allowed",
            decision: "allow-once",
            resolvedAtMs: 2,
            reason: "user",
          },
        }
      throw new Error(`Unexpected interaction method ${method}`)
    })
    return { request, interactions: new OpenClawInteractions({ request }) }
  }

  it("rediscovers a wait on a child's approval once the child's row confirms it, announcing the child first", async () => {
    const native = spawning()
    native.approvalReplay = approvalReplay([childApproval])
    native.history = running("native-original", "before")
    const { request, interactions } = interactionsFor(childApproval)
    const { engine } = engineOver(native, { replies: interactions })

    const discovered = await engine.discover(scope, "restored-child-approval")

    expect(discovered).toMatchObject({
      state: "waiting-for-input",
      requests: [{ requestId: "approval-child", childSessionId: CHILD }],
    })
    expect(outline(await drain(discovered!.handle.events))).toEqual([
      TurnEventKind.TurnStarted,
      `${TurnEventKind.ChildSessionUpdated} ${CHILD} waiting-for-input`,
      TurnEventKind.TurnRequiresAction,
    ])
    await engine.start(
      scope,
      repliesInput([
        { requestId: "approval-child", status: "resolved", payload: "once" },
      ])
    )
    expect(request.mock.calls).toContainEqual([
      "approval.resolve",
      { id: "approval-child", kind: "plugin", decision: "allow-once" },
    ])
  })

  it("rediscovers a grandchild's approval by the lineage its turn registered, announcing each child above it first", async () => {
    const native = spawning()
    spawning(native, GRANDCHILD, CHILD, { spawnDepth: 2 })
    const grandchildApproval = {
      ...pendingApproval,
      id: "approval-grandchild",
      sourceSessionKey: GRANDCHILD,
    }
    const { interactions } = interactionsFor(grandchildApproval)
    const { subscriptions, engine } = engineOver(native, {
      toolEvents: true,
      replies: interactions,
    })
    const handle = await engine.start(scope, input())
    let parentSeq = 0
    spawnEvents((stream, data) =>
      agent(subscriptions, "run-a", parentSeq++, stream, data)
    )
    await followed(native)
    await settle()
    spawnEvents(childStream(subscriptions).agent, GRANDCHILD, "call-grand")
    await followed(native, GRANDCHILD)
    await settle()
    chat(subscriptions, "run-a", { state: "final" })
    await drain(handle.events)
    native.approvalReplay = approvalReplay([grandchildApproval])
    native.history = running("native-later", "later")
    const lookups = native.sent("sessions.list").length

    const discovered = await engine.discover(scope, "restored-grandchild")

    expect(discovered).toMatchObject({
      state: "waiting-for-input",
      requests: [
        { requestId: "approval-grandchild", childSessionId: GRANDCHILD },
      ],
    })
    expect(outline(await drain(discovered!.handle.events))).toEqual([
      TurnEventKind.TurnStarted,
      `${TurnEventKind.ChildSessionUpdated} ${CHILD} running`,
      `${CHILD}> ${TurnEventKind.ChildSessionUpdated} ${GRANDCHILD} waiting-for-input`,
      TurnEventKind.TurnRequiresAction,
    ])
    // The lineage is the one its live turn confirmed; nothing is read again.
    expect(native.sent("sessions.list")).toHaveLength(lookups)
  })

  it("rediscovers no approval of a Session whose row is no child of this one, telling only why", async () => {
    const log = captureLogs()
    const native = spawning(
      new ControlledNative(),
      CHILD,
      scope.providerSessionId,
      {
        spawnedBy: "agent:research:other",
      }
    )
    native.approvalReplay = approvalReplay([childApproval])
    native.history = running("native-original", "before")
    const { interactions } = interactionsFor(childApproval)
    const subscriptions = new OpenClawSessionSubscriptions(native, logger)
    const engine = new OpenClawTurnEngine({
      watch: { ...watch, logger: log.logger },
      client: native,
      subscriptions,
      replies: interactions,
    })

    const discovered = await engine.discover(scope, "restored-child-approval")

    // The run still runs, so it is adopted, asking nothing.
    expect(discovered).toMatchObject({ state: "running" })
    expect(discovered).not.toHaveProperty("requests")
    expect(
      log
        .records()
        .filter(({ message }) => message === "openclaw.approval.dropped")
    ).toEqual([
      expect.objectContaining({ fields: { code: "child-foreign-parent" } }),
    ])
  })
})
