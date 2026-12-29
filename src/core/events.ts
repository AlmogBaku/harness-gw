import { z } from "zod"

import {
  ArtifactDescriptorSchema,
  StopReason,
  ToolDiffSchema,
  ToolKind,
  ToolLocationSchema,
  TurnSteerResponseSchema,
  SessionTodosResponseSchema,
} from "../../protocol"
import { publicFailure, TURN_FAILURES } from "./failures"
import type { PromptPart } from "./member"

// The facts a stored Session message also carries live in the protocol, so a
// reload replays them; adapters keep reaching them through this vocabulary.
export {
  DiffChangeSchema,
  DiffOperation,
  StopReason,
  ToolDiffSchema,
  ToolKind,
  ToolLocationSchema,
  type ToolDiff,
  type ToolLocation,
} from "../../protocol"

/**
 * Gateway-owned turn vocabulary.
 *
 * Adapters report what a provider turn did in these transport-free facts, the
 * coordinator journals and replays them, and only the ACP translator knows how
 * each one is spelled on the wire. Every kind carries the facts some reader
 * uses and nothing else, so a new provider maps onto a closed set of meanings
 * rather than a protocol's framing.
 */

/** Every kind of turn event the gateway carries from a runtime to its readers. */
export const TurnEventKind = {
  TurnStarted: "turn-started",
  /** The turn finished cleanly. */
  TurnEnded: "turn-ended",
  /** The turn paused on requests only the operator can answer. */
  TurnRequiresAction: "turn-requires-action",
  TurnFailed: "turn-failed",
  MessageChunk: "message-chunk",
  ThoughtChunk: "thought-chunk",
  ToolCallStarted: "tool-call-started",
  ToolCallInputChunk: "tool-call-input-chunk",
  ToolCallInputEnded: "tool-call-input-ended",
  /** A piece of the text a running call has produced so far. */
  ToolCallOutputChunk: "tool-call-output-chunk",
  ToolCallFinished: "tool-call-finished",
  /** Output and exit of a terminal a tool call runs. */
  TerminalOutput: "terminal-output",
  /** The provider compacted the conversation's context. */
  CompactionUpdated: "compaction-updated",
  /** The Session now runs on another model. */
  ModelChanged: "model-changed",
  /**
   * A child Session the turn spawned, as a patch; the first report of an id
   * announces it.
   */
  ChildSessionUpdated: "child-session-updated",
  /** One event of a child Session's own stream, under the child's id. */
  ChildSessionEvent: "child-session-event",
  PlanUpdated: "plan-updated",
  ArtifactPublished: "artifact-published",
  SteerAccepted: "steer-accepted",
  /** A prompt that waited behind running work entered the conversation. */
  PromptInserted: "prompt-inserted",
} as const
export type TurnEventKind = (typeof TurnEventKind)[keyof typeof TurnEventKind]

/** What a pending request asks of the operator. */
export const PendingRequestKind = {
  /** Approve or deny an operation; the reply payload is the chosen option. */
  Permission: "permission",
  /** Answer questions; the reply payload is `{ answers: string[][] }`. */
  Elicitation: "elicitation",
} as const
export type PendingRequestKind =
  (typeof PendingRequestKind)[keyof typeof PendingRequestKind]

/** How the operator settled a pending request. */
export const ReplyStatus = {
  Resolved: "resolved",
  Cancelled: "cancelled",
} as const
export type ReplyStatus = (typeof ReplyStatus)[keyof typeof ReplyStatus]

/**
 * One question an elicitation asks, in the words the operator may read. Its
 * answer is the chosen `choices`, or free text when `custom` allows it.
 */
export const PendingQuestionSchema = z.strictObject({
  /** The provider's own short label, when it has one. */
  label: z.string().min(1).optional(),
  /** The question's own words. */
  text: z.string().min(1).optional(),
  choices: z.array(z.string().min(1)),
  /** What each choice means, in the order of `choices`; empty for none. */
  descriptions: z.array(z.string()).optional(),
  multiple: z.boolean(),
  /** An answer may be free text that is none of the choices. */
  custom: z.boolean(),
})
export type PendingQuestion = z.infer<typeof PendingQuestionSchema>

/** One choice of a permission, as the runtime names it; `kind` is ACP's. */
export const PendingOptionSchema = z.strictObject({
  id: z.string().min(1),
  name: z.string(),
  kind: z.string(),
})

/** A question or approval the provider is waiting on; it ends a turn segment. */
export const PendingRequestSchema = z.strictObject({
  requestId: z.string(),
  kind: z.enum([PendingRequestKind.Permission, PendingRequestKind.Elicitation]),
  message: z.string().optional(),
  toolCallId: z.string().optional(),
  /**
   * The child Session asking, when a child the turn spawned asks it: the
   * request is the child's, and its answer still settles this turn's wait.
   */
  childSessionId: z.string().min(1).optional(),
  /**
   * JSON Schema of a permission's answer: its `title` names the operation,
   * and its `enum` lists the gateway's own choices when `options` is absent.
   */
  responseSchema: z.record(z.string(), z.unknown()).optional(),
  /** A permission's choices in the runtime's own words; the reply is an `id`. */
  options: z.array(PendingOptionSchema).min(1).optional(),
  /** An elicitation's questions, in the order its reply answers them. */
  questions: z.array(PendingQuestionSchema).min(1).optional(),
  expiresAt: z.string().optional(),
})
export type PendingRequest = z.infer<typeof PendingRequestSchema>

/** The operator's answer to one pending request; it starts the next segment. */
export const RequestReplySchema = z.strictObject({
  requestId: z.string(),
  status: z.enum([ReplyStatus.Resolved, ReplyStatus.Cancelled]),
  payload: z.unknown().optional(),
})
export type RequestReply = z.infer<typeof RequestReplySchema>

const CountSchema = z.number().int().nonnegative()

/** What one provider call spent, as the provider reported it. */
export const TokenUsageSchema = z.strictObject({
  provider: z.string().optional(),
  model: z.string().optional(),
  inputTokens: CountSchema.optional(),
  outputTokens: CountSchema.optional(),
  totalTokens: CountSchema.optional(),
  reasoningTokens: CountSchema.optional(),
  /** Input tokens read from the provider's prompt cache. */
  cachedInputTokens: CountSchema.optional(),
  /** Input tokens written to the provider's prompt cache. */
  cachedWriteTokens: CountSchema.optional(),
})
export type TokenUsage = z.infer<typeof TokenUsageSchema>

const TOKEN_COUNT_KEYS = [
  "inputTokens",
  "outputTokens",
  "totalTokens",
  "reasoningTokens",
  "cachedInputTokens",
  "cachedWriteTokens",
] as const

export type TokenCounts = Omit<TokenUsage, "provider" | "model">

/** Sums every entry's counts, dropping counts no entry reported. */
export function sumTokenCounts(entries: readonly TokenUsage[]): TokenCounts {
  const total: TokenCounts = {}
  for (const entry of entries)
    for (const field of TOKEN_COUNT_KEYS) {
      const value = entry[field]
      if (value !== undefined) total[field] = (total[field] ?? 0) + value
    }
  return total
}

/** Sums usage per provider and model, dropping counts a provider omitted. */
export function aggregateTokenUsage(
  entries: readonly TokenUsage[]
): TokenUsage[] {
  const grouped = new Map<string, TokenUsage[]>()
  for (const entry of entries) {
    const key = `${entry.provider ?? ""} ${entry.model ?? ""}`
    grouped.set(key, [...(grouped.get(key) ?? []), entry])
  }
  return [...grouped.values()].map((group) => {
    const { provider, model } = group[0]!
    return {
      ...(provider === undefined ? {} : { provider }),
      ...(model === undefined ? {} : { model }),
      ...sumTokenCounts(group),
    }
  })
}

/** What a turn cost, as the provider priced it; ISO 4217 currency. */
export const CostSchema = z.strictObject({
  amount: z.number().nonnegative(),
  currency: z.string().min(1).max(16),
})
export type Cost = z.infer<typeof CostSchema>

/** Timestamps are UTC ISO 8601, as `Date.prototype.toISOString` writes them. */
const TimestampSchema = z.iso.datetime()

/** How far a child Session's own work has got. */
export const ChildSessionStatus = {
  Running: "running",
  /** Its work waits on an answer, which its parent's wait carries. */
  WaitingForInput: "waiting-for-input",
  Idle: "idle",
  Failed: "failed",
  Cancelled: "cancelled",
  /**
   * Nothing follows its work any more, as when it outlives its parent's run:
   * it may still be running, and nothing says how it ended.
   */
  Unknown: "unknown",
} as const
export type ChildSessionStatus =
  (typeof ChildSessionStatus)[keyof typeof ChildSessionStatus]

/** Where a compaction has got. */
export const CompactionStatus = {
  Started: "started",
  Completed: "completed",
  Failed: "failed",
  /** It ended unconfirmed: nothing says the context was compacted. */
  Cancelled: "cancelled",
} as const
export type CompactionStatus =
  (typeof CompactionStatus)[keyof typeof CompactionStatus]

/** One admitted user prompt. */
export const PromptTurnInputSchema = z.strictObject({
  turnId: z.string(),
  /** The user message this prompt becomes. */
  messageId: z.string(),
  prompt: z.string(),
  /** User turn to rewind before Edit or Retry; validated authoritatively. */
  rewindSourceId: z.string().optional(),
})
export type PromptTurnInput = z.infer<typeof PromptTurnInputSchema>

/** The replies that answer every request a paused turn is waiting on. */
export const RepliesTurnInputSchema = z.strictObject({
  turnId: z.string(),
  replies: z.array(RequestReplySchema).min(1),
})
export type RepliesTurnInput = z.infer<typeof RepliesTurnInputSchema>

/** What starts a turn segment: a prompt, or the replies that continue one. */
export const TurnInputSchema = z.union([
  PromptTurnInputSchema,
  RepliesTurnInputSchema,
])
export type TurnInput = z.infer<typeof TurnInputSchema>

export function isRepliesTurn(input: TurnInput): input is RepliesTurnInput {
  return "replies" in input
}

function turnEvent<
  const Kind extends TurnEventKind,
  const Shape extends z.ZodRawShape,
>(kind: Kind, shape: Shape) {
  return z.strictObject({ kind: z.literal(kind), ...shape })
}

/**
 * A turn's own events, which a child Session it spawned streams too. A child's
 * questions and approvals are its parent turn's requests, named by
 * `childSessionId`, so a requires-action event of a child reports its state
 * alone.
 */
export const OwnTurnEventSchema = z.discriminatedUnion("kind", [
  turnEvent(TurnEventKind.TurnStarted, {
    /** When the turn began, stamped by the coordinator that saw it start. */
    startedAt: z.iso.datetime().optional(),
  }),
  turnEvent(TurnEventKind.TurnEnded, {
    /** Absent reads as `EndTurn`, or `Cancelled` once Stop was requested. */
    stopReason: z.enum(StopReason).optional(),
    /** Every provider call of the turn; readers sum them into one usage. */
    usage: z.array(TokenUsageSchema).optional(),
    cost: CostSchema.optional(),
    /** Text the provider asks the composer to start the next prompt with. */
    composerPrefill: z.string().optional(),
  }),
  turnEvent(TurnEventKind.TurnRequiresAction, {
    requests: z.array(PendingRequestSchema).min(1),
  }),
  turnEvent(TurnEventKind.TurnFailed, {
    code: z.string().optional(),
    message: z.string().optional(),
    /**
     * The failure is final, but the provider's turn outlives it and ends only
     * when stopped: the turn stays active and stoppable, and its settlement,
     * not this event, ends it.
     */
    awaitingStop: z.literal(true).optional(),
    /** The provider and model the turn ran on, when the failure names them. */
    provider: z.string().min(1).optional(),
    model: z.string().min(1).optional(),
  }),
  /** Assistant prose; `messageId` names the assistant message it belongs to. */
  turnEvent(TurnEventKind.MessageChunk, {
    messageId: z.string(),
    text: z.string(),
  }),
  /** Reasoning; `messageId` names the assistant message it reasons toward. */
  turnEvent(TurnEventKind.ThoughtChunk, {
    messageId: z.string(),
    text: z.string(),
  }),
  turnEvent(TurnEventKind.ToolCallStarted, {
    toolCallId: z.string(),
    /** What a reader shows for the call. */
    title: z.string(),
    /** The canonical tool name, the one tool presentation keys on. */
    name: z.string().min(1).optional(),
    /** Named apart from the event's own `kind` discriminator. */
    toolKind: z.enum(ToolKind).optional(),
    locations: z.array(ToolLocationSchema).optional(),
    startedAt: TimestampSchema.optional(),
    /** The assistant message that made the call. */
    parentMessageId: z.string().optional(),
    /** The tool declares an MCP App view, so the browser draws it from here. */
    app: z.literal(true).optional(),
  }),
  /** A piece of the call's JSON arguments text. */
  turnEvent(TurnEventKind.ToolCallInputChunk, {
    toolCallId: z.string(),
    delta: z.string(),
  }),
  turnEvent(TurnEventKind.ToolCallInputEnded, {
    toolCallId: z.string(),
    /** The changes the call would make, known before it runs. */
    diffs: z.array(ToolDiffSchema).optional(),
  }),
  /** Streamed output a later `ToolCallFinished` replaces with the whole. */
  turnEvent(TurnEventKind.ToolCallOutputChunk, {
    toolCallId: z.string(),
    text: z.string(),
  }),
  turnEvent(TurnEventKind.ToolCallFinished, {
    toolCallId: z.string(),
    /** The result text; JSON when the tool returned structured output. */
    output: z.string(),
    /** The provider reported the call as failed. */
    failed: z.boolean(),
    /** The files the call changed. */
    diffs: z.array(ToolDiffSchema).optional(),
    /** Replaces the locations the call started with. */
    locations: z.array(ToolLocationSchema).optional(),
    completedAt: TimestampSchema.optional(),
    /** How long the call ran, for a provider that reports a span. */
    durationMs: CountSchema.optional(),
    /** The tool declares an MCP App view the browser may open for this call. */
    app: z.literal(true).optional(),
    /** The call's name, when this finish is the first its reader sees of it. */
    name: z.string().min(1).optional(),
  }),
  /**
   * One step of a terminal a tool call runs, after that call started: the
   * first names the command, `data` appends plain text, `output` replaces
   * all shown with the latest output its reporter holds, `exit` ends it.
   */
  turnEvent(TurnEventKind.TerminalOutput, {
    terminalId: z.string().min(1),
    toolCallId: z.string(),
    command: z.string().optional(),
    /** Absolute working directory. */
    cwd: z.string().min(1).optional(),
    data: z.string().optional(),
    output: z.string().optional(),
    /** Present once the process exited, even when neither value is known. */
    exit: z
      .strictObject({
        exitCode: z.number().int().optional(),
        signal: z.string().min(1).optional(),
      })
      .optional(),
  }),
  /** `summary` belongs to a completed compaction, `error` to a failed one. */
  turnEvent(TurnEventKind.CompactionUpdated, {
    compactionId: z.string().min(1),
    status: z.enum(CompactionStatus),
    summary: z.string().optional(),
    error: z.string().optional(),
  }),
  /**
   * `modelId` is the model's id in the Session's model catalog. `label` and
   * `group` name it as a catalog option would, for a model the catalog does
   * not list; an adapter that cannot name it leaves both out.
   */
  turnEvent(TurnEventKind.ModelChanged, {
    modelId: z.string().min(1),
    label: z.string().min(1).max(256).optional(),
    group: z.string().min(1).max(256).optional(),
  }),
  /** The Session's whole Todo list, replacing the previous one. */
  turnEvent(TurnEventKind.PlanUpdated, {
    todos: SessionTodosResponseSchema.shape.todos,
  }),
  turnEvent(TurnEventKind.ArtifactPublished, {
    artifact: ArtifactDescriptorSchema,
  }),
  /** A mid-turn correction the provider accepted; the coordinator emits it. */
  turnEvent(TurnEventKind.SteerAccepted, {
    requestId: z.string(),
    text: z.string(),
    delivery: TurnSteerResponseSchema.shape.status,
  }),
  /**
   * A waiting prompt the runtime inserted here, under the message id its
   * history gives it: that of an earlier one where the runtime joined the two
   * into one message, whose whole text so far `text` then is. `promptId` is the id it waited under; the coordinator
   * adds `content`, what its sender sent, where the gateway handed it over.
   */
  turnEvent(TurnEventKind.PromptInserted, {
    promptId: z.string(),
    messageId: z.string(),
    text: z.string(),
    content: z.array(z.custom<PromptPart>()).readonly().optional(),
  }),
  /**
   * A child Session the turn spawned, as a patch: the first report of an id
   * announces it, before any event of its own, and an id is never reused. A
   * child spawned by a child is announced in that child's stream.
   */
  turnEvent(TurnEventKind.ChildSessionUpdated, {
    childSessionId: z.string().min(1),
    /** The tool call that spawned it. */
    toolCallId: z.string().min(1).optional(),
    title: z.string().optional(),
    description: z.string().optional(),
    status: z.enum(ChildSessionStatus).optional(),
    /** No foreground work waits on it, though no call says so by returning. */
    detached: z.boolean().optional(),
    /** The runtime stops this child's work alone. */
    cancellable: z.boolean().optional(),
    model: z.string().min(1).optional(),
    filesRead: z.array(z.string()).optional(),
    filesWritten: z.array(z.string()).optional(),
    durationMs: CountSchema.optional(),
    summary: z.string().optional(),
  }),
])
export type OwnTurnEvent = z.infer<typeof OwnTurnEventSchema>

export const TurnEventSchema = z.discriminatedUnion("kind", [
  ...OwnTurnEventSchema.options,
  /** One event of a child Session's own stream, under the child's id. */
  turnEvent(TurnEventKind.ChildSessionEvent, {
    childSessionId: z.string().min(1),
    event: OwnTurnEventSchema,
  }),
])
export type TurnEvent = z.infer<typeof TurnEventSchema>
export type TurnEventOf<Kind extends TurnEventKind> = Extract<
  TurnEvent,
  { kind: Kind }
>

/** A child Session's report or event, which its readers see as the child's. */
export type ChildTurnEvent = TurnEventOf<
  | typeof TurnEventKind.ChildSessionUpdated
  | typeof TurnEventKind.ChildSessionEvent
>

/** One step of a terminal a tool call runs. */
export type TerminalTurnEvent = TurnEventOf<typeof TurnEventKind.TerminalOutput>

/** A terminal's step as a restatement keeps it: all of it but its output. */
export function withoutOutput(event: TerminalTurnEvent): TerminalTurnEvent {
  const step = { ...event }
  delete step.data
  delete step.output
  return step
}

export function isChildTurnEvent(event: TurnEvent): event is ChildTurnEvent {
  return (
    event.kind === TurnEventKind.ChildSessionUpdated ||
    event.kind === TurnEventKind.ChildSessionEvent
  )
}

/** Rejects anything an adapter may have emitted that is not a turn event. */
export function isTurnEvent(candidate: unknown): candidate is TurnEvent {
  return TurnEventSchema.safeParse(candidate).success
}

/** A failure after which Send, Stop, steer, and replies must not be retried. */
export function isUncertainFailure(event: TurnEvent): boolean {
  return (
    event.kind === TurnEventKind.TurnFailed &&
    publicFailure(event, TURN_FAILURES)?.kind === "uncertain"
  )
}

/** How an uncertain turn ends once no recover confirmed it by its deadline. */
export const OUTCOME_UNKNOWN_CODE = "HGW_OUTCOME_UNKNOWN" as const

/**
 * An uncertain failure the turn may outlive: nothing observes it until a
 * recover confirms it or its deadline ends it. The deadline's own failure is
 * that end, not one more doubt.
 */
export function isUnobservedFailure(event: TurnEvent): boolean {
  return (
    isUncertainFailure(event) &&
    !(
      event.kind === TurnEventKind.TurnFailed &&
      event.code === OUTCOME_UNKNOWN_CODE
    )
  )
}

/**
 * The codes an adapter publishes when it stopped consuming a turn that may
 * still be alive in the provider. The turn is not over, so its journal outlives
 * the failure and the browser reconciles by redialing with the same turn id. A
 * reset is deliberately absent: that cursor can never be served again, so its
 * journal must not be retained.
 */
export const REDIALABLE_ERROR_CODES = [
  "HGW_SEND_UNCERTAIN",
  "HGW_INTERACTION_UNCERTAIN",
  "HGW_STOP_UNCERTAIN",
  "HGW_CONNECTION_INTERRUPTED",
] as const

export function isRedialableFailure(event: TurnEvent): boolean {
  return (
    event.kind === TurnEventKind.TurnFailed &&
    REDIALABLE_ERROR_CODES.some((code) => code === event.code)
  )
}

/** A final failure the turn reports before its provider turn has been stopped. */
export function isAwaitingStopFailure(event: TurnEvent): boolean {
  return event.kind === TurnEventKind.TurnFailed && event.awaitingStop === true
}

/** Requests a segment's terminal event leaves waiting, if any. */
export function pendingRequestsOf(event: TurnEvent): PendingRequest[] {
  return event.kind === TurnEventKind.TurnRequiresAction ? event.requests : []
}

/**
 * Workspace-wide execution events published by the coordinator's execution feed for
 * every Session it drives, independent of turn-stream subscribers. Timestamps
 * are RFC 3339 strings.
 */
export type ExecutionEvent = {
  agentId: string
  sessionId: string
  turnId: string
  occurredAt: string
} & (
  | { kind: "turn-started" | "turn-finished" | "turn-failed" }
  | {
      kind: "attention-requested"
      request: PendingRequest
      /** The principal that admitted the turn, when this gateway admitted it. */
      startedBy?: string
    }
  | { kind: "attention-resolved"; requestId: string }
)
