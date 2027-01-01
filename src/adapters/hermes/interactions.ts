/**
 * Hermes' gateway asks the user on the Session's own stream: a
 * `clarify.request` or `approval.request` event opens a prompt, every
 * `session.resume` answer lists the prompts still open in `prompts`, and a
 * `clarify.settled` or `approval.settled` event ends one, whoever answered it
 * (`gateway/session_pending_controls.py`). This module owns those events and
 * listings for every Session the registry binds, projects a prompt into the
 * pending request the browser already renders, keyed by its Session and its
 * `prompt_id`, and answers it with `clarify.respond` or `approval.respond` on
 * the prompt's own execution generation.
 *
 * The prompts Hermes still sends as server→client requests (`sudo`, `secret`,
 * `vault.*`) are claimed and never answered, as is every other request: the
 * prompt belongs to whichever Hermes renderer raised it, and `-32601` would
 * cancel it, on every reconnect, because `open_requests` re-deliver it. A
 * prompt AOS cannot show is not answered either: the turn is told it waits on
 * it, as on a held request, until Hermes ends it. A prompt reaches the one
 * asked in the words Hermes wrote.
 *
 * A `manage_connections` call asks through a card of Hermes' own instead: a
 * `connection.request` event opens it, a resume answer lists it as
 * `pending_connection`, `connection.respond` answers it, and the settled
 * `connection.update` ends it. A change to an MCP server that only needs a yes
 * or no is asked as an approval. Any other card (a sign-in, an API key, an app
 * to choose) is declined at once, since Hermes would hold the turn for its ten
 * minutes on a card no one here can see.
 */
import { createHash } from "node:crypto"

import { INTERACTION_PROTOCOL } from "../../../protocol"
import {
  MAX_ANSWER_STRING_BYTES,
  MAX_QUESTION_TEXT_BYTES,
} from "../../core/limits"
import {
  PendingRequestKind,
  ReplyStatus,
  type PendingQuestion,
  type PendingRequest,
} from "../../core/events"

import {
  isFenceRefusal,
  isSessionGone,
  isUnattached,
} from "./attachment-registry"
import {
  HermesRpcRejectedError,
  HermesUnavailableError,
  type HermesLog,
  type ServerRequest,
} from "./gateway"
import {
  boundedJsonShape,
  isRecord,
  nativeId,
  publicReason,
  sessionKey,
  sessionParams,
  utf8BytesWithin,
} from "./native"

/**
 * The turn scope an interaction belongs to. The public `sessionId` travels
 * with it for the caller's benefit; interactions themselves are Session-scoped,
 * because a Hermes Session carries exactly one thread.
 */
export type HermesInteractionScope = {
  agentId: string
  providerSessionId: string
  sessionId: string
}

/**
 * The gateway surface interactions own. Answering is a call on the socket the
 * Session is attached to, so liveness is part of the contract: a write onto a
 * dead socket is swallowed and would report an answer Hermes never received.
 */
export type HermesInteractionTransport = {
  subscribeRequests(
    handler: (request: ServerRequest) => boolean | void
  ): () => void
  subscribeEvents(listener: (event: unknown) => void): () => void
  connected(): boolean
  request(
    method: string,
    params: Readonly<Record<string, unknown>>,
    options?: { timeoutMs?: number }
  ): Promise<unknown>
}

/**
 * The binding surface. A frame names its Session by Hermes' id alone, so only
 * the registry can say which durable Session (and therefore which user) it
 * belongs to. Every resume answer of a bound Session reaches `reconcile`
 * before `ensure` resolves.
 */
export type HermesInteractionAttachments = {
  ensure(
    scope: HermesInteractionScope,
    options?: { refresh?: boolean }
  ): Promise<{ running: boolean }>
  retain(scope: HermesInteractionScope, reason: string): Promise<() => void>
  scopeFor(sessionId: string): HermesInteractionScope | undefined
  /** Moves the Session's numbers by a respond's receipt or refusal. */
  updateNumbers(scope: HermesInteractionScope, reported: unknown): void
  /** Hermes refused the binding: the next `ensure` resumes the Session. */
  invalidate(scope: HermesInteractionScope): void
}

// ---------------------------------------------------------------------------
// Upstream contract shapes
// ---------------------------------------------------------------------------

/*
 * The shapes the gateway lists and takes, copied from
 * `tui_gateway/contracts/canonical_sessions.py` (`CanonicalPendingPrompt`,
 * `CanonicalApprovalParams`) and `gateway/session_controls.py` (`respond`,
 * `respond_clarify`) of Hermes v0.23.6. Hermes owns the wire, so every field
 * is validated before use; the declarations only name the upstream field set.
 *
 * Copyright (c) 2025 Nous Research, MIT License; see
 * `vendor/hermes-shared/LICENSE`.
 */

/** One open prompt, as an event carries it and `prompts` lists it. */
type GatewayPrompt = {
  kind: "approval" | "clarify"
  prompt_id: string
  execution_generation: number
  choices: string[]
  command?: string | null
  description?: string | null
  /** A file-edit approval's proposal: `{tool_name, path, old_text, new_text, arguments, paths}`. */
  edit?: Record<string, unknown> | null
  question?: string | null
  multi_select?: boolean | null
  timeout_s?: number | null
}

/** A prompt as received: its upstream fields, none of them validated yet. */
type NativePrompt = { [Field in keyof GatewayPrompt]?: unknown }

/**
 * What a respond carries beside `session_id`, `execution_generation` and
 * `prompt_id`; Hermes refuses any other key. An empty answer skips the
 * question.
 */
type RespondAnswer = { answer: string } | { choice: ApprovalChoice }

/** The `result` of a `connection.respond` (`ConnectionAnswer`). */
type ConnectionAnswer = {
  targets: Array<{ name: string; status: "approved" | "skipped" }>
  /**
   * Ends the card whatever its targets came to: one that failed would
   * otherwise wait for a Try again this gateway does not offer.
   */
  settled_by: "continue"
}

// ---------------------------------------------------------------------------
// Public surface
// ---------------------------------------------------------------------------

const APPROVAL_CHOICES = ["once", "session", "always", "deny"] as const
type ApprovalChoice = (typeof APPROVAL_CHOICES)[number]

/** The events that open and end a prompt. */
const PROMPT_EVENTS = new Set([
  "clarify.request",
  "approval.request",
  "clarify.settled",
  "approval.settled",
])

/** The events that open a connection card and report on it. */
const CONNECTION_EVENTS = new Set(["connection.request", "connection.update"])

/** Ends a connection card with nothing connected. */
export const DECLINED_CONNECTION: ConnectionAnswer = {
  targets: [],
  settled_by: "continue",
}

/** What each change to an MCP server that needs only a yes or no is called. */
const CONNECTION_CHANGES: ReadonlyMap<unknown, string> = new Map([
  ["install", "Add"],
  ["enable", "Turn on"],
  ["disable", "Turn off"],
  ["remove", "Remove"],
])

/**
 * Hermes answers a `connection.respond` once it has connected to the server and
 * listed its tools, for which it waits up to 30 seconds itself.
 */
const CONNECTION_ANSWER_MS = 60_000

/**
 * The prompts Hermes still sends as server→client requests and blocks its
 * turn on, which the gateway holds unrendered: the turn waits on them all the
 * same.
 */
const HELD_METHODS = new Set([
  "sudo",
  "secret",
  "vault.unlock_prompt",
  "vault.save_login",
  "vault.code",
])

/**
 * A question is never cut shorter than its words: one prompt is bounded at
 * 512 KiB, and a larger one is held back. The form bounds no answer, so only
 * the ACP frame that carries one bounds it, and `maxStringBytes` names the
 * protocol's largest value. A file-edit approval shows the start of the text
 * it proposes, up to `maxEditPreviewChars`.
 */
export const HERMES_INTERACTION_LIMITS = Object.freeze({
  maxNativePayloadBytes: MAX_QUESTION_TEXT_BYTES,
  maxDepth: 8,
  maxQuestions: 32,
  maxChoicesPerQuestion: 64,
  maxStringBytes: MAX_ANSWER_STRING_BYTES,
  maxPending: 64,
  maxEditPreviewChars: 2_000,
})

/**
 * How long an answer Hermes could not take waits before it is sent again: about
 * as long as the turn engine waits before reading a quiet turn as lost, so a
 * held answer usually lands first.
 */
const ANSWER_RETRY_MS = 1_000

/** Bound for the per-method log: Hermes chooses both method and volume. */
const MAX_LOGGED_METHODS = 32
const MAX_LOGGED_METHOD_CHARS = 64

export class HermesInteractionPublicError extends Error {
  constructor(
    readonly code:
      | "HGW_INVALID_INTERACTION"
      | "HGW_INTERACTION_NOT_FOUND"
      | "HGW_LIMIT_EXCEEDED"
      | "HGW_PROVIDER_INVALID_RESPONSE"
      | "HGW_PROVIDER_UNAVAILABLE"
  ) {
    super(
      code === "HGW_PROVIDER_INVALID_RESPONSE"
        ? "Hermes returned invalid interaction data"
        : code === "HGW_PROVIDER_UNAVAILABLE"
          ? "Hermes is temporarily unavailable"
          : code === "HGW_INTERACTION_NOT_FOUND"
            ? "Interaction not found"
            : code === "HGW_LIMIT_EXCEEDED"
              ? "Interaction limit exceeded"
              : "Invalid interaction response"
    )
    this.name = "HermesInteractionPublicError"
  }
}

type Question = {
  question: string
  choices: string[] | null
  multiple: boolean
}

/**
 * Where on its Session's stream Hermes last listed a prompt: the event that
 * raised it, or the snapshot a resume answered with.
 */
type Listing = { epoch?: string; seq?: number }

type PendingInteraction = {
  scope: HermesInteractionScope
  /** Hermes' `prompt_id`, which is also the public request id. */
  id: string
  sequence: number
  pendingRequest: PendingRequest
  listed: Listing
  delivery?: Delivery
} & NativeKind

/** What answering each kind of prompt takes. */
type NativeKind =
  | ({ kind: "approval"; choices: ApprovalChoice[] } & Raised)
  | ({ kind: "clarify"; question: Question } & Raised)
  | { kind: "connection"; targets: string[] }

/** The execution a prompt was raised in, which its respond names. */
type Raised = { executionGeneration: number }

/**
 * An answer given and not yet taken by Hermes. From then on its prompt is
 * answered for every reader, so nothing asks it again.
 */
type Delivery = {
  answer: RespondAnswer | { result: ConnectionAnswer }
  /** A digest of the reply, telling a repeat from a changed answer. */
  fingerprint: string
  /** A send is in progress, its binding check included. */
  sending: boolean
  /** The respond call is out: Hermes may be taking the answer now. */
  dispatched: boolean
  /** Hermes could not take it once, so its outcome is worth a log line. */
  waited: boolean
  /** The next send of an answer Hermes could not take. */
  retry?: ReturnType<typeof setTimeout>
}

/** A projected prompt, before it is remembered. */
type ProjectedInteraction = { pendingRequest: PendingRequest } & NativeKind

/**
 * What one send learnt: Hermes took the answer, no longer holds the prompt,
 * may have taken it, or was never reached.
 */
type Settlement = "ok" | "expired" | "uncertain" | "unsent"

export type HermesInteractionResult = {
  /**
   * `expired`: Hermes no longer holds this prompt open. It timed out, ended
   * with its execution, or was answered elsewhere; Hermes does not say which,
   * so neither does the gateway. `held`: Hermes could not take the answer yet;
   * it is sent again until Hermes takes it or stops holding the prompt.
   */
  status: "resolved" | "expired" | "already-resolved" | "held"
}

export type HermesInteractionResumeSnapshot = {
  running: boolean
  status: "waiting-for-input" | "running" | "idle"
  requests?: PendingRequest[]
}

export type HermesPendingRequestListener = (request: PendingRequest) => void

type PendingRequestSubscriber = {
  requested: HermesPendingRequestListener
  /** The turn waits on a prompt AOS holds unrendered. */
  held?: () => void
}

// ---------------------------------------------------------------------------
// Native validation and public projection
// ---------------------------------------------------------------------------

function validString(
  value: unknown,
  max: number = HERMES_INTERACTION_LIMITS.maxNativePayloadBytes
) {
  return typeof value === "string" &&
    value.trim() &&
    utf8BytesWithin(value, max) !== undefined
    ? value.trim()
    : undefined
}

function nativeText(
  value: unknown,
  max: number = HERMES_INTERACTION_LIMITS.maxNativePayloadBytes,
  allowEmpty = false
) {
  return typeof value === "string" &&
    utf8BytesWithin(value, max) !== undefined &&
    (allowEmpty || value.length > 0)
    ? value
    : undefined
}

function boundedJson(value: unknown) {
  const seen = new Set<object>()
  const visit = (item: unknown, depth: number): boolean => {
    if (depth > HERMES_INTERACTION_LIMITS.maxDepth) return false
    if (
      item === null ||
      typeof item === "boolean" ||
      (typeof item === "number" && Number.isFinite(item))
    )
      return true
    if (typeof item === "string")
      return (
        utf8BytesWithin(
          item,
          HERMES_INTERACTION_LIMITS.maxNativePayloadBytes
        ) !== undefined
      )
    if (typeof item !== "object" || seen.has(item)) return false
    seen.add(item)
    const values = Array.isArray(item) ? item : Object.values(item)
    const valid = values.every((entry) => visit(entry, depth + 1))
    seen.delete(item)
    return valid
  }
  if (!visit(value, 0)) return false
  try {
    return (
      utf8BytesWithin(
        JSON.stringify(value),
        HERMES_INTERACTION_LIMITS.maxNativePayloadBytes
      ) !== undefined
    )
  } catch {
    return false
  }
}

/** The public code of an interaction failure, else only its class. */
export function interactionReason(error: unknown) {
  return error instanceof HermesInteractionPublicError
    ? error.code
    : publicReason(error)
}

/**
 * Approval words the operator reads whole, or none: words that cannot be shown
 * hold the prompt back rather than ask approval for what goes unseen.
 */
function approvalText(value: unknown) {
  if (value === undefined || value === null) return undefined
  if (typeof value === "string" && !value.trim()) return undefined
  return validString(value) ?? invalidNative()
}

/** A prompt field AOS cannot use: the whole prompt is held back. */
function invalidNative(): never {
  throw new HermesInteractionPublicError("HGW_PROVIDER_INVALID_RESPONSE")
}

function parseChoices(value: unknown): string[] | null | undefined {
  if (value === undefined || value === null) return null
  if (
    !Array.isArray(value) ||
    value.length > HERMES_INTERACTION_LIMITS.maxChoicesPerQuestion
  )
    return undefined
  const choices = value.map((choice) =>
    nativeText(choice, HERMES_INTERACTION_LIMITS.maxNativePayloadBytes, true)
  )
  if (choices.some((choice) => choice === undefined)) return undefined
  const normalized = choices as string[]
  return new Set(normalized).size === normalized.length ? normalized : undefined
}

/**
 * `clarify` carries only the question's words, never a short label: naming the
 * whole question as a label is what put a paragraph in a tab. Every question
 * takes free text, because Hermes always offers it beside the choices it lists
 * (`MAX_CHOICES` in `tools/clarify_tool.py`: "the UI always appends an Other
 * (type your answer) row").
 */
function pendingQuestion(question: Question): PendingQuestion {
  return {
    text: question.question,
    choices: (question.choices ?? []).filter((choice) => choice.trim()),
    multiple: question.multiple,
    custom: true,
  }
}

/**
 * Project a validated prompt as the existing question or permission request.
 * A clarify call of several questions arrives as one prompt per question.
 */
function promptInteraction(
  id: string,
  prompt: NativePrompt
): ProjectedInteraction {
  const generation = prompt.execution_generation
  if (
    !Number.isSafeInteger(generation) ||
    (generation as number) < 0 ||
    !boundedJson(prompt)
  )
    invalidNative()
  const executionGeneration = generation as number
  if (prompt.kind === "clarify")
    return { executionGeneration, ...questionInteraction(id, prompt) }
  if (prompt.kind === "approval")
    return { executionGeneration, ...approvalInteraction(id, prompt) }
  return invalidNative()
}

type Projection<Kind extends "approval" | "clarify"> = Omit<
  Extract<ProjectedInteraction, { kind: Kind }>,
  "executionGeneration"
>

function questionInteraction(
  id: string,
  prompt: NativePrompt
): Projection<"clarify"> {
  const question = nativeText(prompt.question)
  const choices = parseChoices(prompt.choices)
  if (
    !question ||
    choices === undefined ||
    (prompt.multi_select !== undefined &&
      prompt.multi_select !== null &&
      typeof prompt.multi_select !== "boolean")
  )
    invalidNative()
  const parsed = { question, choices, multiple: prompt.multi_select === true }
  return {
    kind: "clarify",
    question: parsed,
    pendingRequest: {
      requestId: id,
      kind: PendingRequestKind.Elicitation,
      message: question,
      questions: [pendingQuestion(parsed)],
    },
  }
}

/** The choices Hermes offers that AOS knows, once each. */
function approvalChoices(value: unknown): ApprovalChoice[] {
  if (!Array.isArray(value)) invalidNative()
  return value.filter(
    (choice, index): choice is ApprovalChoice =>
      APPROVAL_CHOICES.includes(choice as ApprovalChoice) &&
      value.indexOf(choice) === index
  )
}

/**
 * The file-edit proposal an approval carries: the path it writes and the start
 * of the text it proposes, which the approval shows beside its words, so a
 * write is not approved unseen.
 */
function editProposal(value: unknown) {
  if (value === undefined || value === null) return undefined
  if (!isRecord(value)) invalidNative()
  const path =
    value.path === undefined || value.path === null
      ? undefined
      : (validString(value.path) ?? invalidNative())
  const text = value.new_text
  if (text !== undefined && text !== null && typeof text !== "string")
    invalidNative()
  const characters = text ? Array.from(text) : []
  const preview =
    characters.length > HERMES_INTERACTION_LIMITS.maxEditPreviewChars
      ? `${characters.slice(0, HERMES_INTERACTION_LIMITS.maxEditPreviewChars).join("")}…`
      : text || undefined
  return { path, preview }
}

function approvalInteraction(
  id: string,
  prompt: NativePrompt
): Projection<"approval"> {
  // As with `clarify`, `title` is the label and the message the words: Hermes
  // names the operation in `command` and explains it in `description`.
  const command = approvalText(prompt.command)
  const description = approvalText(prompt.description)
  const edit = editProposal(prompt.edit)
  const choices = approvalChoices(prompt.choices)
  if (choices.length === 0) invalidNative()
  const title = command ?? edit?.path
  const words =
    description ?? title ?? "Hermes is requesting permission to continue."
  return {
    kind: "approval",
    choices,
    pendingRequest: {
      requestId: id,
      kind: PendingRequestKind.Permission,
      message: edit?.preview ? `${words}\n\n${edit.preview}` : words,
      responseSchema: {
        type: "string",
        enum: choices,
        ...(title !== undefined && title !== words ? { title } : {}),
      },
    },
  }
}

/** One line per thing a change to an MCP server runs, reaches or replaces. */
function connectionDetails(target: Record<string, unknown>) {
  const launch = target.launch ?? {}
  if (!isRecord(launch)) invalidNative()
  const address = approvalText(launch.target)
  const previous = approvalText(launch.previous_target)
  const folder = approvalText(launch.cwd)
  const variables = launch.env ?? []
  if (!Array.isArray(variables)) invalidNative()
  const names = variables.map((name) => approvalText(name) ?? invalidNative())
  return [
    approvalText(target.detail),
    address &&
      `${launch.kind === "stdio" ? "Runs" : "Connects to"}: ${address}`,
    previous && `Instead of: ${previous}`,
    folder && `In: ${folder}`,
    names.length > 0 && `With the variables: ${names.join(", ")}`,
  ].filter((line) => typeof line === "string" && line)
}

/** Whether an open card's one remaining question is a yes or no. */
function needsOnlyConsent(target: unknown): target is Record<string, unknown> {
  return (
    isRecord(target) &&
    target.kind === "mcp" &&
    CONNECTION_CHANGES.has(target.action) &&
    !(
      Array.isArray(target.required_env) &&
      target.required_env.some((field) => !isRecord(field) || field.required)
    )
  )
}

/** A connection card as an approval; `undefined` for one that needs more. */
function connectionInteraction(
  id: string,
  card: Record<string, unknown>
): ProjectedInteraction | undefined {
  const { targets } = card
  if (
    !Array.isArray(targets) ||
    targets.length === 0 ||
    !boundedJson(targets) ||
    !targets.every(needsOnlyConsent)
  )
    return undefined
  const names = targets.map(({ name }) => validString(name) ?? invalidNative())
  const title = targets
    .map(
      ({ action }, index) =>
        `${CONNECTION_CHANGES.get(action)} MCP server: ${names[index]}`
    )
    .join("\n")
  return {
    kind: "connection",
    targets: names,
    pendingRequest: {
      requestId: id,
      kind: PendingRequestKind.Permission,
      message: targets.flatMap(connectionDetails).join("\n") || title,
      responseSchema: { type: "string", enum: ["once", "deny"], title },
    },
  }
}

function count(value: unknown) {
  return Number.isSafeInteger(value) && (value as number) >= 0
    ? (value as number)
    : undefined
}

function listing(epoch: unknown, seq: unknown): Listing {
  return { epoch: nativeId(epoch, 256), seq: count(seq) }
}

/**
 * The prompt was raised on the stream after the snapshot a resume answered
 * with, so that snapshot could not have listed it.
 */
function raisedSince(listed: Listing, snapshot: Listing) {
  return (
    listed.seq !== undefined &&
    snapshot.seq !== undefined &&
    listed.epoch === snapshot.epoch &&
    listed.seq > snapshot.seq
  )
}

// ---------------------------------------------------------------------------
// Public response validation
// ---------------------------------------------------------------------------

/**
 * A Hermes Session carries exactly one thread, so every interaction key is the
 * Session key retainers, listeners and resumes already use: keying a pending
 * request by the public `sessionId` as well would let one of the two release
 * the other's binding.
 */
function sameSession(
  left: HermesInteractionScope,
  right: HermesInteractionScope
) {
  return sessionKey(left) === sessionKey(right)
}

function interactionKey(scope: HermesInteractionScope, id: string) {
  return `${sessionKey(scope)}\u0000${id}`
}

const REPLY_FIELDS = new Set(["requestId", "status", "payload"])

function strictReply(value: unknown) {
  if (!isRecord(value))
    throw new HermesInteractionPublicError("HGW_INVALID_INTERACTION")
  if (Object.keys(value).some((key) => !REPLY_FIELDS.has(key)))
    throw new HermesInteractionPublicError("HGW_INVALID_INTERACTION")
  const requestId = validString(value.requestId, 256)
  if (
    !requestId ||
    (value.status !== ReplyStatus.Resolved &&
      value.status !== ReplyStatus.Cancelled)
  )
    throw new HermesInteractionPublicError("HGW_INVALID_INTERACTION")
  if (!boundedJsonShape(value))
    throw new HermesInteractionPublicError("HGW_LIMIT_EXCEEDED")
  return {
    requestId,
    status: value.status as ReplyStatus,
    payload: value.payload,
  }
}

type ValidReply = ReturnType<typeof strictReply>

/** A repeat of an answer is told from a changed one by digest, not by copy. */
function replyFingerprint(reply: ValidReply) {
  return createHash("sha256")
    .update(JSON.stringify([reply.status, reply.payload ?? null]))
    .digest("hex")
}

/** The native values the one public answer of a question stands for. */
function answerValues(value: unknown, question: Question) {
  if (!isRecord(value) || Object.keys(value).some((key) => key !== "answers"))
    throw new HermesInteractionPublicError("HGW_INVALID_INTERACTION")
  const [candidate, ...rest] = Array.isArray(value.answers) ? value.answers : []
  if (
    rest.length > 0 ||
    !Array.isArray(candidate) ||
    candidate.some((answer) => typeof answer !== "string")
  )
    throw new HermesInteractionPublicError("HGW_INVALID_INTERACTION")
  // The form takes any text, and a multi-select any of its choices beside
  // typed text; a value given twice is one answer.
  const answers = [...new Set(candidate as string[])]
  if (!question.multiple && answers.length > 1)
    throw new HermesInteractionPublicError("HGW_INVALID_INTERACTION")
  // A choice reaches the browser as Hermes wrote it, so every answer is
  // already its native value; one that is none of the choices is the user's
  // own text, which Hermes always offers beside them (`MAX_CHOICES` in
  // `tools/clarify_tool.py`: "the UI always appends an Other row").
  return answers
}

/**
 * The `clarify.respond` answer for one validated public answer. A multi-select
 * answer is a JSON array: Hermes reads it back through `_clean_answer`
 * (`tools/clarify_tool.py`), so dropping the encoding would answer with a
 * single value and discard the rest of the selection. Hermes' own
 * cancellation is an empty answer, which skips the question.
 */
function questionAnswer(
  interaction: Extract<PendingInteraction, { kind: "clarify" }>,
  reply: ValidReply
): RespondAnswer {
  if (reply.status === ReplyStatus.Cancelled) return { answer: "" }
  const { question } = interaction
  const values = answerValues(reply.payload, question)
  return {
    answer: question.multiple ? JSON.stringify(values) : (values[0] ?? ""),
  }
}

/** The `approval.respond` choice for one validated public choice. */
function approvalAnswer(
  interaction: Extract<PendingInteraction, { kind: "approval" }>,
  reply: ValidReply
): RespondAnswer {
  const choice = reply.status === ReplyStatus.Cancelled ? "deny" : reply.payload
  if (
    typeof choice !== "string" ||
    !interaction.choices.includes(choice as ApprovalChoice)
  )
    throw new HermesInteractionPublicError("HGW_INVALID_INTERACTION")
  return { choice: choice as ApprovalChoice }
}

/** The `connection.respond` result for one validated public choice. */
function connectionAnswer(
  interaction: Extract<PendingInteraction, { kind: "connection" }>,
  reply: ValidReply
): { result: ConnectionAnswer } {
  const choice = reply.status === ReplyStatus.Cancelled ? "deny" : reply.payload
  if (choice !== "once" && choice !== "deny")
    throw new HermesInteractionPublicError("HGW_INVALID_INTERACTION")
  const status = choice === "once" ? "approved" : "skipped"
  return {
    result: {
      targets: interaction.targets.map((name) => ({ name, status })),
      settled_by: "continue",
    },
  }
}

function nativeAnswer(interaction: PendingInteraction, reply: ValidReply) {
  switch (interaction.kind) {
    case "approval":
      return approvalAnswer(interaction, reply)
    case "clarify":
      return questionAnswer(interaction, reply)
    case "connection":
      return connectionAnswer(interaction, reply)
  }
}

/** Hermes holds no such card any more (`ConnectorErrorReason`). */
function isCardGone(error: unknown) {
  return (
    error instanceof HermesRpcRejectedError &&
    error.reason === "UNKNOWN_OPERATION"
  )
}

/** The params that name a connection card: its Session owns it. */
function connectionParams(scope: HermesInteractionScope, id: string) {
  const { session_id, profile } = sessionParams(scope)
  return { owner: { type: "session", session_id }, op_id: id, profile }
}

// ---------------------------------------------------------------------------
// HermesInteractions
// ---------------------------------------------------------------------------

export class HermesInteractions {
  readonly #pending = new Map<string, PendingInteraction>()
  /** Prompts that ended here, which Hermes never opens again. */
  readonly #completed = new Map<
    string,
    { fingerprint?: string; result: HermesInteractionResult }
  >()
  readonly #listeners = new Map<string, Set<PendingRequestSubscriber>>()
  /**
   * One attachment retainer per Session with something pending: Hermes may not
   * have the Session released under a prompt that is still waiting.
   */
  readonly #retainers = new Map<string, Promise<() => void>>()
  /**
   * Sessions with a `resume()` in flight, by depth. What its own resume lists
   * rides the snapshot it returns to the caller, so it notifies no listener;
   * every other prompt (an event, a heal's listing) is the first the turn
   * hears of it and must be notified.
   */
  readonly #resuming = new Map<string, number>()
  readonly #loggedMethods = new Set<string>()
  /**
   * Prompts answered without an acknowledgement. Hermes may have taken one, so
   * a prompt that later ends was ended by that answer rather than by another
   * user's.
   */
  readonly #unacknowledged = new Set<string>()
  readonly #stopRequests: () => void
  readonly #stopEvents: () => void
  readonly #log: HermesLog | undefined
  readonly #answerRetryMs: number
  #sequence = 0
  #closed = false

  constructor(
    private readonly transport: HermesInteractionTransport,
    private readonly attachments: HermesInteractionAttachments,
    options: { log?: HermesLog; answerRetryMs?: number } = {}
  ) {
    this.#log = options.log
    this.#answerRetryMs = options.answerRetryMs ?? ANSWER_RETRY_MS
    this.#stopRequests = transport.subscribeRequests((request) =>
      this.#deliver(request)
    )
    this.#stopEvents = transport.subscribeEvents((event) =>
      this.#observe(event)
    )
  }

  /** Release both gateway subscriptions, every held answer and retainer. */
  close() {
    this.#closed = true
    for (const { delivery } of this.#pending.values())
      clearTimeout(delivery?.retry)
    this.#stopRequests()
    this.#stopEvents()
    this.#listeners.clear()
    for (const held of [...this.#retainers.values()])
      held
        .then((release) => release())
        .catch((err: unknown) =>
          this.#log?.warn({ err }, "hermes.interactions.release_failed")
        )
    this.#retainers.clear()
  }

  /** An answer to one of this Session's prompts is still on its way to Hermes. */
  answering(scope: HermesInteractionScope) {
    return [...this.#pending.values()].some(
      (interaction) =>
        sameSession(interaction.scope, scope) && interaction.delivery
    )
  }

  /** Every prompt still waiting for this Session's answer, oldest first. */
  pending(scope: HermesInteractionScope) {
    return [...this.#pending.values()]
      .filter(
        (interaction) =>
          sameSession(interaction.scope, scope) && !interaction.delivery
      )
      .sort((left, right) => left.sequence - right.sequence)
      .map(({ pendingRequest }) => pendingRequest)
  }

  /**
   * Notify the turn observing this Session of every prompt raised, and through
   * `held` of each prompt it waits on that the gateway holds unrendered.
   */
  subscribePendingRequests(
    scope: HermesInteractionScope,
    listener: HermesPendingRequestListener,
    held?: () => void
  ) {
    const key = sessionKey(scope)
    const listeners = this.#listeners.get(key) ?? new Set()
    this.#listeners.set(key, listeners)
    const subscriber = { requested: listener, ...(held ? { held } : {}) }
    listeners.add(subscriber)
    return () => {
      listeners.delete(subscriber)
      if (listeners.size === 0) this.#listeners.delete(key)
    }
  }

  async respond(
    scope: HermesInteractionScope,
    candidate: unknown
  ): Promise<HermesInteractionResult> {
    const reply = strictReply(candidate)
    const key = interactionKey(scope, reply.requestId)
    const fingerprint = replyFingerprint(reply)
    const completed = this.#completed.get(key)
    if (completed) {
      if (
        completed.fingerprint !== undefined &&
        completed.fingerprint !== fingerprint
      )
        throw new HermesInteractionPublicError("HGW_INVALID_INTERACTION")
      return completed.result
    }
    const interaction = this.#pending.get(key)
    if (!interaction)
      throw new HermesInteractionPublicError("HGW_INTERACTION_NOT_FOUND")
    if (
      interaction.delivery &&
      interaction.delivery.fingerprint !== fingerprint
    )
      throw new HermesInteractionPublicError("HGW_INVALID_INTERACTION")
    interaction.delivery ??= {
      answer: nativeAnswer(interaction, reply),
      fingerprint,
      sending: false,
      dispatched: false,
      waited: false,
    }
    return this.#send(key, interaction, interaction.delivery)
  }

  /**
   * Answer every prompt one turn waits on. Reconciling first teaches a gateway
   * that restarted the prompts Hermes still holds; when Hermes cannot be
   * reached for that, a prompt known here is answered all the same, and held
   * until Hermes can take it.
   */
  async answer(scope: HermesInteractionScope, replies: readonly unknown[]) {
    try {
      await this.resume(scope)
    } catch (err) {
      this.#log?.warn(
        { reason: interactionReason(err) },
        "hermes.interactions.answer_unreconciled"
      )
    }
    return Promise.all(replies.map((reply) => this.respond(scope, reply)))
  }

  /**
   * Bring this Session's prompts to what one resume (or create) answer of it
   * lists in `prompts`: a prompt listed and not known here is raised, a known
   * one stays as it is, and one no longer listed has ended, unless it was
   * raised after the snapshot the answer was written from. An answer that
   * lists nothing at all says nothing.
   */
  reconcile(scope: HermesInteractionScope, answer: unknown) {
    if (this.#closed || !isRecord(answer) || !Array.isArray(answer.prompts))
      return
    const snapshot = listing(answer.replay_epoch, answer.last_sequence)
    const listed = new Set<string>()
    for (const prompt of answer.prompts) {
      const id = isRecord(prompt) ? nativeId(prompt.prompt_id, 256) : undefined
      if (id) listed.add(id)
      this.#present(scope, prompt, snapshot)
    }
    const card = answer.pending_connection
    if (isRecord(card)) {
      const id = nativeId(card.op_id, 256)
      if (id) listed.add(id)
      this.#presentConnection(scope, card, snapshot)
    }
    for (const [key, interaction] of [...this.#pending])
      if (
        sameSession(interaction.scope, scope) &&
        !listed.has(interaction.id) &&
        !raisedSince(interaction.listed, snapshot)
      )
        this.#end(key, interaction)
    this.#release(scope)
  }

  /**
   * Give Hermes the answer. One it cannot take now is kept and goes again when
   * Hermes lists its prompt again or after `answerRetryMs`, until Hermes takes
   * it or stops holding the prompt.
   */
  async #send(
    key: string,
    interaction: PendingInteraction,
    delivery: Delivery
  ): Promise<HermesInteractionResult> {
    // A write onto a dead socket is swallowed, and would report an answer
    // Hermes never received.
    if (delivery.sending || !this.transport.connected())
      return this.#keep(key, interaction, delivery)
    delivery.sending = true
    let settlement: Settlement
    try {
      settlement = await this.#answer(key, interaction, delivery)
    } catch (error) {
      // Hermes takes no answer at all, so the prompt is open to answer again.
      this.#undeliver(interaction)
      throw error
    } finally {
      delivery.sending = false
    }
    // A settle or a resume ended the prompt meanwhile; what Hermes said of
    // this answer is the exact outcome when it said anything.
    if (this.#pending.get(key) !== interaction) {
      if (settlement === "ok" || settlement === "expired")
        this.#complete(
          key,
          { status: settlement === "ok" ? "resolved" : "expired" },
          delivery.fingerprint
        )
      return this.#completed.get(key)?.result ?? { status: "expired" }
    }
    if (settlement === "uncertain" || settlement === "unsent")
      return this.#keep(key, interaction, delivery)
    // An answer of this gateway's own that lost its acknowledgement is what
    // settled a prompt Hermes now calls settled.
    const answered = this.#unacknowledged.delete(key)
    const status =
      settlement === "ok"
        ? "resolved"
        : answered
          ? "already-resolved"
          : "expired"
    if (status === "expired") this.#lose(interaction)
    this.#drop(key)
    this.#complete(key, { status }, delivery.fingerprint)
    this.#release(interaction.scope)
    return { status }
  }

  /** Keep the answer for a later send; Hermes' own deadline bounds the wait. */
  #keep(
    key: string,
    interaction: PendingInteraction,
    delivery: Delivery
  ): HermesInteractionResult {
    if (!delivery.waited) {
      delivery.waited = true
      this.#log?.warn(
        { kind: interaction.kind },
        "hermes.interactions.answer_held"
      )
    }
    if (!delivery.retry && !this.#closed) {
      const retry = setTimeout(() => {
        delivery.retry = undefined
        if (
          this.#pending.get(key) === interaction &&
          interaction.delivery === delivery
        )
          this.#resend(key, interaction, delivery)
      }, this.#answerRetryMs)
      // A retry is housekeeping, never a reason to keep the process alive.
      if (typeof retry !== "number") retry.unref()
      delivery.retry = retry
    }
    return { status: "held" }
  }

  #resend(key: string, interaction: PendingInteraction, delivery: Delivery) {
    this.#send(key, interaction, delivery).catch((err: unknown) =>
      this.#log?.warn(
        { reason: interactionReason(err) },
        "hermes.interactions.answer_failed"
      )
    )
  }

  /** An answer that waited ends untaken: Hermes went on without it. */
  #lose(interaction: PendingInteraction) {
    if (interaction.delivery?.waited)
      this.#log?.warn(
        { kind: interaction.kind },
        "hermes.interactions.held_answer_expired"
      )
  }

  /** Stop delivering a prompt's answer, with any send still scheduled. */
  #undeliver(interaction: PendingInteraction) {
    clearTimeout(interaction.delivery?.retry)
    interaction.delivery = undefined
  }

  /** Forget a prompt nothing answers any more. */
  #drop(key: string) {
    const interaction = this.#pending.get(key)
    if (interaction) this.#undeliver(interaction)
    this.#pending.delete(key)
  }

  /**
   * Answer one open prompt and report what Hermes did with it. Hermes takes an
   * answer only from a viewer of the Session, so the binding is checked first;
   * `{status: "already_resolved"}` means Hermes no longer holds the prompt, for
   * a reason it does not report.
   */
  async #answer(
    key: string,
    interaction: PendingInteraction,
    delivery: Delivery
  ): Promise<Settlement> {
    const { scope } = interaction
    try {
      await this.attachments.ensure(scope)
    } catch {
      return "unsent"
    }
    let receipt: unknown
    delivery.dispatched = true
    try {
      receipt = await (interaction.kind === "connection"
        ? this.transport.request(
            "connection.respond",
            {
              ...connectionParams(scope, interaction.id),
              ...delivery.answer,
            },
            { timeoutMs: CONNECTION_ANSWER_MS }
          )
        : this.transport.request(`${interaction.kind}.respond`, {
            execution_generation: interaction.executionGeneration,
            prompt_id: interaction.id,
            ...delivery.answer,
            ...sessionParams(scope),
          }))
    } catch (error) {
      return this.#refused(key, interaction, error)
    } finally {
      delivery.dispatched = false
    }
    this.attachments.updateNumbers(scope, receipt)
    const status = isRecord(receipt) ? receipt.status : undefined
    if (status === (interaction.kind === "connection" ? "ok" : "resolved"))
      return "ok"
    if (status === "already_resolved") return "expired"
    // A result the contract does not describe says nothing about the answer.
    return this.#unacknowledge(key)
  }

  /**
   * What a failed respond says of its answer. A refusal is Hermes' word that
   * it took nothing: the prompt ended with its execution (`stale_generation`)
   * or its Session, or this socket holds no viewer of the Session, which the
   * next send resumes first. Any other refusal leaves the prompt open to
   * answer again. A lost acknowledgement may have been taken.
   */
  #refused(
    key: string,
    interaction: PendingInteraction,
    error: unknown
  ): Settlement {
    const { scope } = interaction
    if (!(error instanceof HermesRpcRejectedError))
      return error instanceof HermesUnavailableError
        ? "unsent"
        : this.#unacknowledge(key)
    // The card settled before the answer reached it.
    if (interaction.kind === "connection" && isCardGone(error)) return "expired"
    if (isFenceRefusal(error)) {
      this.attachments.updateNumbers(scope, error.data)
      return "expired"
    }
    if (isSessionGone(error) || isUnattached(error)) {
      this.attachments.invalidate(scope)
      return isUnattached(error) ? "unsent" : "expired"
    }
    this.#logMethod(
      "hermes.interactions.answer_refused",
      error.reason ?? "unknown",
      "reason"
    )
    throw new HermesInteractionPublicError("HGW_PROVIDER_UNAVAILABLE")
  }

  /** Remember an answer whose fate is unknown, and report it as such. */
  #unacknowledge(key: string) {
    this.#unacknowledged.add(key)
    while (this.#unacknowledged.size > HERMES_INTERACTION_LIMITS.maxPending) {
      const oldest = this.#unacknowledged.keys().next().value
      if (oldest === undefined) break
      this.#unacknowledged.delete(oldest)
    }
    return "uncertain" as const
  }

  /**
   * Reconcile this Session against Hermes and report what is waiting on it. The
   * refreshed binding is the registry's single-flight `session.resume`, whose
   * answer reaches `reconcile` before it resolves: Hermes lists exactly what is
   * still open, so a prompt it no longer lists is expired here.
   */
  async resume(
    scope: HermesInteractionScope
  ): Promise<HermesInteractionResumeSnapshot> {
    const key = sessionKey(scope)
    this.#resuming.set(key, (this.#resuming.get(key) ?? 0) + 1)
    try {
      let attachment: { running: boolean }
      try {
        attachment = await this.attachments.ensure(scope, { refresh: true })
      } catch {
        throw new HermesInteractionPublicError("HGW_PROVIDER_UNAVAILABLE")
      }
      const requests = this.pending(scope)
      return {
        running: attachment.running,
        status: requests.length
          ? ("waiting-for-input" as const)
          : attachment.running
            ? ("running" as const)
            : ("idle" as const),
        ...(requests.length ? { requests } : {}),
      }
    } finally {
      const depth = (this.#resuming.get(key) ?? 1) - 1
      if (depth > 0) this.#resuming.set(key, depth)
      else this.#resuming.delete(key)
    }
  }

  capabilities() {
    return {
      approvals: {
        status: "available" as const,
        protocol: INTERACTION_PROTOCOL,
        scope: "turn" as const,
        choices: [
          { value: "once" as const, scope: "request" as const },
          { value: "session" as const, scope: "session" as const },
          { value: "always" as const, scope: "agent" as const },
          { value: "deny" as const, scope: "request" as const },
        ],
        maxPending: HERMES_INTERACTION_LIMITS.maxPending,
      },
      questions: {
        status: "available" as const,
        protocol: INTERACTION_PROTOCOL,
        scope: "turn" as const,
        answerModes: ["single", "multiple", "free-text"] as const,
        cancellation: "native-empty-answer" as const,
        maxQuestions: HERMES_INTERACTION_LIMITS.maxQuestions,
        maxChoicesPerQuestion: HERMES_INTERACTION_LIMITS.maxChoicesPerQuestion,
        maxAnswerValuesPerQuestion: "complete-request" as const,
        maxStringBytes: HERMES_INTERACTION_LIMITS.maxStringBytes,
      },
      reactions: {
        status: "unavailable" as const,
        reason: "native-reaction-operation-unavailable" as const,
      },
    }
  }

  // -------------------------------------------------------------------------
  // Prompts
  // -------------------------------------------------------------------------

  /** One prompt event of a Session the registry binds. */
  #observe(event: unknown) {
    if (
      !isRecord(event) ||
      typeof event.type !== "string" ||
      !(PROMPT_EVENTS.has(event.type) || CONNECTION_EVENTS.has(event.type)) ||
      !isRecord(event.payload)
    )
      return
    const sessionId = nativeId(event.session_id, 256)
    const scope = sessionId ? this.attachments.scopeFor(sessionId) : undefined
    if (!scope) return
    if (event.type.endsWith(".settled"))
      return this.#settled(scope, event.payload.prompt_id)
    if (event.type === "connection.update") {
      if (event.payload.settled === true)
        this.#settled(scope, event.payload.op_id)
      return
    }
    const listed = listing(event.replay_epoch, event.seq)
    if (event.type === "connection.request")
      return this.#presentConnection(scope, event.payload, listed)
    this.#present(scope, event.payload, listed)
  }

  /** Remember one prompt Hermes lists and raise it exactly once. */
  #present(scope: HermesInteractionScope, prompt: unknown, listed: Listing) {
    const kind =
      isRecord(prompt) &&
      (prompt.kind === "clarify" || prompt.kind === "approval")
        ? prompt.kind
        : "prompt"
    const id = isRecord(prompt) ? nativeId(prompt.prompt_id, 256) : undefined
    if (!isRecord(prompt) || !id) return this.#unusable(scope, kind)
    this.#raise(scope, id, kind, listed, () => promptInteraction(id, prompt))
  }

  /**
   * Ask for the one yes or no a connection card waits on, or decline a card
   * that needs more. A card whose targets all left `pending` was answered, and
   * Hermes is carrying the answer out.
   */
  #presentConnection(
    scope: HermesInteractionScope,
    card: Record<string, unknown>,
    listed: Listing
  ) {
    const id = nativeId(card.op_id, 256)
    if (!id) return this.#unusable(scope, "connection")
    let projected: ProjectedInteraction | undefined
    try {
      projected = connectionInteraction(id, card)
    } catch {
      projected = undefined
    }
    if (!projected) {
      this.#declineConnection(scope, id)
      return
    }
    const asked = projected
    const { targets } = card
    if (
      Array.isArray(targets) &&
      targets.some((target) => isRecord(target) && target.state === "pending")
    )
      this.#raise(scope, id, "connection", listed, () => asked)
  }

  /** End a card no one here can see, so the Agent hears of it at once. */
  #declineConnection(scope: HermesInteractionScope, id: string) {
    this.#logMethod(
      "hermes.interactions.connection_declined",
      "connection",
      "kind"
    )
    this.transport
      .request("connection.respond", {
        ...connectionParams(scope, id),
        result: DECLINED_CONNECTION,
      })
      .catch((error: unknown) => {
        if (isCardGone(error)) return
        this.#log?.warn(
          { reason: interactionReason(error) },
          "hermes.interactions.connection_decline_failed"
        )
        this.#each(scope, ({ held }) => held?.())
      })
  }

  #raise(
    scope: HermesInteractionScope,
    id: string,
    kind: string,
    listed: Listing,
    project: () => ProjectedInteraction
  ) {
    const key = interactionKey(scope, id)
    const existing = this.#pending.get(key)
    if (existing) {
      // Listed again: the card is already up, so the turn is not notified,
      // and Hermes still waits on it, so an answer it could not take goes now.
      existing.listed = listed
      if (existing.delivery) this.#resend(key, existing, existing.delivery)
      return
    }
    // Hermes never opens a prompt again: one listed after it ended here was
    // listed from a snapshot older than its end.
    if (this.#completed.has(key)) return
    // The gateway being full is its own limit, never a reason to answer a
    // prompt a shared Session's other renderer may still answer; the next
    // resume lists what is still open.
    if (this.#pending.size >= HERMES_INTERACTION_LIMITS.maxPending) {
      this.#logMethod("hermes.interactions.prompt_unanswered", kind, "kind")
      return
    }
    let projected: ProjectedInteraction
    try {
      projected = project()
    } catch {
      // Ended here at once, so a later listing does not hold the turn twice.
      this.#complete(key, { status: "expired" })
      return this.#unusable(scope, kind)
    }
    this.#pending.set(key, {
      ...projected,
      scope,
      id,
      sequence: ++this.#sequence,
      listed,
    })
    this.#retain(scope)
    if (!this.#resuming.has(sessionKey(scope)))
      this.#notify(scope, projected.pendingRequest)
  }

  /** Hermes ended a prompt, whoever answered it. */
  #settled(scope: HermesInteractionScope, promptId: unknown) {
    const id = nativeId(promptId, 256)
    const key = id && interactionKey(scope, id)
    const interaction = key ? this.#pending.get(key) : undefined
    // An answer of this gateway's own in flight learns its own outcome.
    if (!key || !interaction || interaction.delivery?.dispatched) return
    this.#end(key, interaction)
    this.#release(scope)
  }

  /**
   * Hermes no longer holds the prompt open: it timed out, ended with its
   * execution, or was answered, by another viewer or by an answer of this
   * gateway's own that may have been taken.
   */
  #end(key: string, interaction: PendingInteraction) {
    const answered =
      this.#unacknowledged.delete(key) ||
      interaction.delivery?.dispatched === true
    if (!answered) this.#lose(interaction)
    this.#drop(key)
    this.#complete(key, { status: answered ? "already-resolved" : "expired" })
  }

  /** A prompt AOS cannot show: the turn waits on it unanswered. */
  #unusable(scope: HermesInteractionScope, kind: string) {
    this.#logMethod("hermes.interactions.prompt_unusable", kind, "kind")
    this.#each(scope, ({ held }) => held?.())
  }

  /** Hold the binding of a Session with a pending prompt open. */
  #retain(scope: HermesInteractionScope) {
    const key = sessionKey(scope)
    if (this.#retainers.has(key)) return
    this.#retainers.set(
      key,
      this.attachments.retain(scope, "interaction").catch(() => () => undefined)
    )
  }

  /** Release it once nothing waits on that Session any more. */
  #release(scope: HermesInteractionScope) {
    const key = sessionKey(scope)
    const held = this.#retainers.get(key)
    if (
      !held ||
      [...this.#pending.values()].some((interaction) =>
        sameSession(interaction.scope, scope)
      )
    )
      return
    this.#retainers.delete(key)
    held
      .then((release) => release())
      .catch((err: unknown) =>
        this.#log?.warn({ err }, "hermes.interactions.release_failed")
      )
  }

  #notify(scope: HermesInteractionScope, request: PendingRequest) {
    this.#each(scope, ({ requested }) => requested(request))
  }

  #each(
    scope: HermesInteractionScope,
    notify: (subscriber: PendingRequestSubscriber) => void
  ) {
    for (const subscriber of [
      ...(this.#listeners.get(sessionKey(scope)) ?? []),
    ])
      try {
        notify(subscriber)
      } catch (error) {
        this.#log?.warn(
          {
            reason: publicReason(error),
          },
          "hermes.interactions.listener_failed"
        )
      }
  }

  // -------------------------------------------------------------------------
  // Server requests
  // -------------------------------------------------------------------------

  /**
   * The one `subscribeRequests` handler. Every request is claimed and none is
   * answered: returning `false` would have the vendored channel answer
   * `-32601`, which cancels the prompt, and whichever renderer raised it may
   * still answer it. A held prompt tells the Session's turn it waits.
   */
  #deliver(request: ServerRequest): true {
    if (HELD_METHODS.has(request.method)) {
      const sessionId = nativeId(request.params.session_id, 256)
      const scope = sessionId && this.attachments.scopeFor(sessionId)
      if (scope) this.#each(scope, ({ held }) => held?.())
    }
    this.#logMethod("hermes.interactions.request_unanswered", request.method)
    return true
  }

  /**
   * Log one line per distinct event and value, truncated and bounded: Hermes
   * chooses the values and their volume, and one line must not hide another.
   */
  #logMethod(
    event: string,
    value: string,
    field: "method" | "kind" | "reason" = "method"
  ) {
    const name = value.slice(0, MAX_LOGGED_METHOD_CHARS)
    const key = `${event}\u0000${name}`
    if (
      this.#loggedMethods.has(key) ||
      this.#loggedMethods.size >= MAX_LOGGED_METHODS
    )
      return
    this.#loggedMethods.add(key)
    this.#log?.warn({ [field]: name }, event)
  }

  #complete(
    key: string,
    result: HermesInteractionResult,
    fingerprint?: string
  ) {
    this.#completed.set(key, {
      ...(fingerprint === undefined ? {} : { fingerprint }),
      result:
        result.status === "resolved" ? { status: "already-resolved" } : result,
    })
    while (this.#completed.size > HERMES_INTERACTION_LIMITS.maxPending * 2) {
      const oldest = this.#completed.keys().next().value
      if (oldest === undefined) break
      this.#completed.delete(oldest)
    }
  }
}
