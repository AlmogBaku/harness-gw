import { createHash } from "node:crypto"

import type {
  SessionChildActivityMessage,
  SessionCompactionActivityMessage,
  SessionMessage,
} from "../../../protocol"
import type { McpToolNameResolver } from "../../core/aos-tool-names"
import { StopReason } from "../../core/events"
import type { SessionNotice } from "../../core/member"
import type { JsonValue } from "../json-value"
import {
  isRecord as isNativeRecord,
  nativeId,
  parseJson,
  rowText,
  timestamp,
  timestampMs,
  trimmedText,
  utf8BytesWithin,
} from "./native"
import {
  extensionMediaType,
  projectHermesAttachedImages,
  projectHermesMediaText,
  type HermesMediaOptions,
} from "./media-artifacts"
import { isSetupEnvelopeRow } from "./guest-setup"
import { nativeFailure, publicTurnFailure } from "./run-failures"
import { classifyHermesRow } from "./scaffolding"
import {
  canonicalToolName,
  hermesToolDiffs,
  hermesToolKind,
  hermesToolLocations,
  projectHermesToolCall,
  projectHermesToolOutcome,
} from "./tool-data"

type JsonRecord = Record<string, JsonValue>
type MessagePart = SessionMessage["content"][number]
function isRecord(value: unknown): value is JsonRecord {
  return isNativeRecord(value)
}

/**
 * A strict, unbounded JSON copy of a stored row. Not `publicJsonValue`: its
 * size limits would drop the image data URLs a row's content carries.
 */
function jsonValue(value: unknown): JsonValue | undefined {
  if (value === null || typeof value === "boolean" || typeof value === "string")
    return value
  if (typeof value === "number")
    return Number.isFinite(value) ? value : undefined
  if (Array.isArray(value)) {
    const values = value.map(jsonValue)
    return values.some((item) => item === undefined)
      ? undefined
      : (values as JsonValue[])
  }
  if (!isRecord(value)) return undefined
  const output: JsonRecord = {}
  for (const [key, item] of Object.entries(value)) {
    const projected = jsonValue(item)
    if (projected === undefined) return undefined
    output[key] = projected
  }
  return output
}

/**
 * Row content parser: unlike `native.parseJson` this projects the decoded value
 * into the strict `JsonValue` the public history shape accepts, and keeps the
 * raw string when a row's content is not JSON at all.
 */
function parseRowJson(value: unknown): JsonValue | undefined {
  if (typeof value !== "string") return jsonValue(value)
  try {
    return jsonValue(JSON.parse(value) as unknown)
  } catch {
    return value
  }
}

function imageSource(value: unknown) {
  const image = isRecord(value) ? value.url : value
  if (typeof image !== "string") return undefined
  return /^(?:data:image\/(?:png|jpeg|gif|webp|bmp);base64,|\/api\/v1\/)/u.test(
    image
  )
    ? image
    : undefined
}

const HERMES_CONTEXT_MARKER =
  /(?:^|\n)--- (?:Attached Context|Context Warnings) ---[^\n]*(?:\n|$)/u
const HERMES_FILE_REFERENCE =
  /^@file:(?:`([^`\r\n]+)`|"([^"\r\n]+)"|'([^'\r\n]+)'|(\S+))$/u
const SAFE_MIME =
  /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*$/u

function safeAttachmentName(reference: string) {
  const path = reference.match(HERMES_FILE_REFERENCE)?.slice(1).find(Boolean)
  const name = path?.split(/[\\/]/u).at(-1)
  const hasControlCharacter = [...(name ?? "")].some((character) => {
    const code = character.charCodeAt(0)
    return code < 32 || code === 127
  })
  return name &&
    utf8BytesWithin(name, 255) !== undefined &&
    !hasControlCharacter &&
    name !== "." &&
    name !== ".."
    ? name
    : undefined
}

/**
 * The type Hermes' expansion of a reference names: a file it shows only on
 * disk leads with it (`📎 @file:… (application/pdf, 12 KB)`, `agent/
 * context_references.py` `_binary_reference_block`); one it inlines names
 * only its size (`📄 @file:… (7 tokens)`, `_read_file_reference`), and reads as
 * its extension's type, where the adapter knows one.
 */
function attachmentMime(context: string, reference: string, name: string) {
  const line = context
    .split(/\r?\n/u)
    .find((candidate) => candidate.includes(reference))
  const mime = line
    ?.slice(line.indexOf(reference) + reference.length)
    .match(/^\s+\(([^,\s()]+),/u)?.[1]
  return mime && SAFE_MIME.test(mime) ? mime : extensionMediaType(name)
}

/**
 * A sent row's prose, the files it attached and the `@file:` lines that
 * attached them: a send appends Hermes' own `ref_text` of each `file.attach`
 * after the prose (`gateway/session_ancillary.py` `attach_file`), and Hermes
 * expands each into the context block it stores after them.
 */
function projectHermesFileReferences(text: string, messageId: string) {
  const marker = text.match(HERMES_CONTEXT_MARKER)
  if (!marker || marker.index === undefined) return { text, references: [] }
  const context = text.slice(marker.index)
  const lines = text.slice(0, marker.index).trimEnd().split(/\r?\n/u)
  const references: string[] = []
  while (lines.length > 0) {
    const candidate = lines.at(-1)?.trim() ?? ""
    if (!HERMES_FILE_REFERENCE.test(candidate)) break
    references.unshift(candidate)
    lines.pop()
  }
  const attachments = references.flatMap((reference, index) => {
    const name = safeAttachmentName(reference)
    if (!name) return []
    const contentType = attachmentMime(context, reference, name)
    return [
      {
        id: `${messageId}:attachment:${index}`,
        type: "file" as const,
        name,
        ...(contentType ? { contentType } : {}),
        status: { type: "complete" as const },
        content: [],
      },
    ]
  })
  return { text: lines.join("\n").trim(), attachments, references }
}

/**
 * What a durable user row shows: the prose the operator wrote, the files they
 * referenced, and the images they attached. Hermes persists both kinds as
 * directive text, so neither survives as prose — an attached image becomes the
 * same opaque artifact part a published one travels as.
 */
function projectHermesUserContent(text: string, messageId: string) {
  const attached = projectHermesAttachedImages(text)
  return {
    ...projectHermesFileReferences(attached.text, messageId),
    artifacts: attached.artifacts.map(({ descriptor }) => ({
      type: "data" as const,
      name: "hgw.artifact",
      data: descriptor,
    })),
  }
}

/** A user prompt's text as history shows it once Hermes stored it. */
export function hermesPromptText(text: string) {
  const shown = classifyHermesRow({ role: "user" }, text).text
  return projectHermesUserContent(shown, "").text
}

/**
 * How a stored assistant row's model call finished, where it ends a turn. A
 * `tool_calls` row, or one a stop gate reopened, leaves the turn running.
 */
const STOP_REASONS: Record<string, StopReason> = {
  stop: StopReason.EndTurn,
  length: StopReason.MaxTokens,
  content_filter: StopReason.Refusal,
  // A reply the operator stopped keeps its partial text under this reason
  // (`agent/turn_api_call.py`).
  interrupted: StopReason.Cancelled,
}

/**
 * The boundary rows `agent/turn_failure_copy.py` has Hermes append when a turn
 * ends with no assistant reply of its own. Hermes writes them for a stopped
 * turn and a failed one alike; an untyped one names no error, so a turn it
 * closes reads as stopped once reloaded.
 */
const FAILED_TURN_NOTICES: readonly string[] = [
  "Your request was not processed. Send it again if you still want me to carry it out.",
  "This turn did not complete. Some actions may already have run; verify their effects before resending.",
]

/** `messages.display_kind` of the boundary row a failed turn closes with. */
const FAILED_TURN_DISPLAY_KIND = "failed_turn"

/**
 * How a message restores whose turn Hermes closed with a failed-turn row that
 * names its error (`agent/conversation_loop.py` `_failed_turn_display_metadata`:
 * `error` and `error_surface`), as a retained failed turn restored on the old
 * wire. Hermes writes the same row, with no error, for a turn stopped or lost
 * before any reply, which reads as stopped.
 */
function failedTurnOutcome(value: JsonRecord) {
  const metadata = isRecord(value.display_metadata)
    ? value.display_metadata
    : parseJson(value.display_metadata)
  if (
    !isRecord(metadata) ||
    (metadata.error === undefined && metadata.error_surface === undefined)
  )
    return undefined
  return failureOutcome(metadata)
}

/**
 * A restored failure as the turn-failure catalogue names what Hermes stored
 * of it, its own error text, if any, after the headline.
 */
function failureOutcome(metadata: Record<string, unknown>) {
  const { code, message } = publicTurnFailure(nativeFailure(metadata))
  return {
    status: {
      type: "incomplete" as const,
      reason: "error" as const,
      error: message,
    },
    turnErrorCode: code,
  }
}

/**
 * Hermes' own note on a turn it stopped: "Operation interrupted: waiting for
 * model response (…)" (`agent/turn_api_call.py`), one naming an API error
 * (`agent/turn_api_error.py`), or a bare "Operation interrupted.". Hermes calls
 * it cancellation metadata, not prose, and keeps it off its own surfaces
 * (`gateway/run.py`, `acp_adapter/server.py`).
 */
export function isInterruptNotice(text: string): boolean {
  return text.trim().startsWith("Operation interrupted")
}

/**
 * The row Hermes appends when a stopped turn's tail is a tool result:
 * `agent/message_sanitization.py` `close_interrupted_tool_sequence` writes the
 * turn's interrupt notice as an assistant row with no model call behind it, so
 * no `finish_reason`. A failed-turn notice closes a turn the same way. Either
 * is Hermes' record that the turn ended early, not assistant prose.
 */
function isInterruptMarker(value: JsonRecord, text: string): boolean {
  return (
    value.finish_reason == null &&
    !(Array.isArray(value.tool_calls) && value.tool_calls.length > 0) &&
    (isInterruptNotice(text) || FAILED_TURN_NOTICES.includes(text.trim()))
  )
}

/**
 * The id history gives the message a durable row opens, where Hermes' gateway
 * did not send it: a row the old dashboard wrote, or one before any prompt.
 */
export function hermesRowMessageId(rowId: number) {
  return `hermes-row-${rowId}`
}

/** An admission id usable as an id component as it is: a send's own token. */
const PLAIN_ADMISSION = /^[A-Za-z0-9_-]{1,128}$/u

/**
 * The id of the message a gateway send made, live and in history: its
 * admission's. Hermes stamps the admission on the prompt's row
 * (`platform_message_id`) and keeps it when a compaction rewrites the row
 * under a new id, so it is the prompt's one stable identity. A turn Hermes
 * starts on its own names a structured admission (a JSON array such as
 * `["async_delegation","deleg_…",""]`), which stands as its SHA-256 digest:
 * well formed, and the same live and in history.
 */
export function hermesAdmissionMessageId(admissionId: string) {
  const component = PLAIN_ADMISSION.test(admissionId)
    ? admissionId
    : `h${createHash("sha256").update(admissionId).digest("hex").slice(0, 32)}`
  return `hermes-admission-${component}`
}

/**
 * The id of a turn's `count`-th compaction, named after the message its turn
 * opened with. Hermes names neither the compaction nor the summary carrier it
 * stores while the turn runs, but a send's admission names its turn from the
 * start, so live and history agree on this one where they agree on the turn's
 * messages.
 */
export function hermesCompactionId(turnBase: string, count: number) {
  return `${turnBase}:compaction:${count}`
}

/**
 * The id of the `count`-th correction steered into a turn a gateway send
 * opened. Hermes names no correction, and a compaction moves its row, so it
 * is named after its turn and its place in it.
 */
export function hermesCorrectionId(turnBase: string, count: number) {
  return `${turnBase}:correction:${count}`
}

/** The admission Hermes' gateway sent a stored row as, if it did. */
function rowAdmission(value: JsonRecord) {
  return nativeId(value.platform_message_id, 256)
}

/** A row a compaction or a rewind took out of the live transcript. */
function inactiveRow(value: JsonRecord) {
  return value.active === 0 || value.active === false
}

/** The stored row id of a durable row, if it carries one. */
function storedRowId(value: JsonRecord) {
  const positive = (rowId: unknown) =>
    typeof rowId === "number" && Number.isSafeInteger(rowId) && rowId > 0
      ? rowId
      : undefined
  return positive(value.row_id ?? value._row_id) ?? positive(value.id)
}

/**
 * The row each admission's message is read from: the prompt a gateway send
 * stored, its live copy over one a compaction archived. Any other row naming
 * the same admission keeps its own row's id, so no two messages share one.
 */
function admissionRows(rows: readonly unknown[]) {
  const owners = new Map<string, number>()
  rows.forEach((value, index) => {
    if (
      !isRecord(value) ||
      trimmedText(value.role) !== "user" ||
      value._compressed_summary === true
    )
      return
    const admission = rowAdmission(value)
    if (!admission) return
    const { kind } = classifyHermesRow(
      value,
      rowText(value, parseRowJson(value.content))
    )
    if (kind !== "prompt" && kind !== "automation") return
    const owner = owners.get(admission)
    const kept = owner === undefined ? undefined : rows[owner]
    if (
      owner === undefined ||
      (isRecord(kept) && inactiveRow(kept) && !inactiveRow(value))
    )
      owners.set(admission, index)
  })
  return owners
}

/** A stored row of Session activity the projection places among messages. */
export type HermesActivityMessage =
  | SessionCompactionActivityMessage
  | SessionChildActivityMessage

/** What the projection makes of durable rows: messages and activity. */
export type HermesHistoryMessage = SessionMessage | HermesActivityMessage

/**
 * The messages with each activity row placed after the `before` messages that
 * preceded it, in the order the rows were read.
 */
function interleaved(
  messages: readonly SessionMessage[],
  activities: readonly { before: number; message: HermesActivityMessage }[]
): HermesHistoryMessage[] {
  // A row read later can still belong after an earlier message, as a call of
  // a reply its later rows continue does; the sort is stable.
  const ordered = [...activities].sort((a, b) => a.before - b.before)
  const placed: HermesHistoryMessage[] = []
  let next = 0
  messages.forEach((message, index) => {
    while (next < ordered.length && ordered[next]!.before <= index)
      placed.push(ordered[next++]!.message)
    placed.push(message)
  })
  for (; next < ordered.length; next += 1) placed.push(ordered[next]!.message)
  return placed
}

/**
 * The index of the oldest row that opens a turn: the first user row the
 * projection opens a turn at, prompt or automation. `-1` when the rows hold no
 * turn start.
 */
export function hermesTurnStart(rows: readonly unknown[]) {
  return rows.findIndex((value) => {
    if (!isRecord(value) || trimmedText(value.role) !== "user") return false
    const { kind } = classifyHermesRow(
      value,
      rowText(value, parseRowJson(value.content))
    )
    return kind === "prompt" || kind === "automation"
  })
}

/**
 * The indexes of the rows an invited Session's setup reply spans: everything
 * after its envelope, up to the next user row Hermes shows, is the Agent's
 * reply to the instruction, which no reader is shown. The dashboard planted
 * no reply a reader sees, so a Session it planted keeps its first real
 * answer. Only an `invited` Session has a setup: anywhere else a row that
 * reads as an envelope is a message somebody sent, and its reply is theirs.
 */
export function hermesSetupReply(rows: readonly unknown[], invited: boolean) {
  const reply = new Set<number>()
  if (!invited) return reply
  let open = false
  rows.forEach((value, index) => {
    if (!isRecord(value)) return
    if (trimmedText(value.role) !== "user") {
      if (open) reply.add(index)
    } else if (isSetupEnvelopeRow(value)) open = true
    // A hidden row neither ends the reply nor opens anything.
    else if (
      classifyHermesRow(value, rowText(value, parseRowJson(value.content)))
        .kind !== "skip"
    )
      open = false
  })
  return reply
}

/** The notice a turn's first reply leads with, if it has one. */
function leadOf(
  opening: { notice?: SessionNotice } | undefined
): MessagePart[] {
  const notice = opening?.notice
  return notice ? [{ type: "data", name: "hgw-notice", data: notice }] : []
}

/**
 * A reply `session.branch` copied into its fork: Hermes copies a reply's text
 * alone, without the calls or the `finish_reason` of the model call that made
 * it (`tui_gateway/methods_session.py` `_BRANCH_COPY_FIELDS`), so nothing but
 * the row itself bounds the response it was.
 */
function isCopiedReply(value: JsonRecord, prose: boolean) {
  return (
    prose &&
    value.finish_reason == null &&
    !(Array.isArray(value.tool_calls) && value.tool_calls.length > 0)
  )
}

/**
 * Converts provider-native durable rows into the strict public history shape.
 * `branched`: the rows are a fork's, whose copied replies each stand alone.
 * `children`: the child Sessions a call spawned, each placed after the message
 * that made the call. `rowIds` is filled with the live row each user message
 * is read from, by message id: the row a rewind of it names. `fileReferences`
 * is filled with the `@file:` lines each user message attached files by, as
 * a resend of it carries them again. `invited`: the rows are an invited
 * Session's, whose setup reply no reader is shown (`hermesSetupReply`).
 * `steeredId` names the id a correction was shown under live, by its turn, its
 * text, and how many of the turn's earlier corrections read the same.
 */
export function projectHermesHistory(
  rows: readonly unknown[],
  resolve?: McpToolNameResolver,
  media: HermesMediaOptions = {},
  {
    branched = false,
    children,
    rowIds,
    fileReferences,
    invited = false,
    steeredId,
  }: {
    branched?: boolean
    children?: (toolCallId: string) => readonly SessionChildActivityMessage[]
    rowIds?: Map<string, number>
    fileReferences?: Map<string, readonly string[]>
    invited?: boolean
    steeredId?: (
      turnBase: string,
      text: string,
      occurrence: number
    ) => string | undefined
  } = {}
): HermesHistoryMessage[] {
  const admitted = admissionRows(rows)
  const setupReply = hermesSetupReply(rows, invited)
  const messages: SessionMessage[] = []
  /** Activity rows, each after the messages that preceded it. */
  const activities: { before: number; message: HermesActivityMessage }[] = []
  const calls = new Map<string, { messageIndex: number; partIndex: number }>()
  /** The newest row time each merged message was built from, in epoch ms. */
  const completions = new Map<number, number>()
  /**
   * The turn the rows are in: the prompt its model responses number from, as
   * live numbers them, and how many it opened. Rows before any prompt keep
   * their own row ids.
   */
  let turn: {
    base?: string
    /** A gateway send opened it, so its base is the send's admission. */
    admitted?: true
    responses: number
    index: number
    /** The summary carriers read since the turn opened. */
    compactions: number
    /** The texts of the corrections steered into it so far. */
    corrections: string[]
  } = { responses: 0, index: -1, compactions: 0, corrections: [] }
  /** The model response the next assistant row may continue. */
  let response: number | undefined
  /** A call finished since that response opened. */
  let toolSince = false
  /** The automation whose turn, or share of one, no reply has opened yet. */
  let automated: { notice?: SessionNotice } | undefined

  /** A message spans every row that patched into it, so its end is their newest. */
  function contributed(messageIndex: number, row: JsonRecord) {
    const ms = timestampMs(row.timestamp ?? row.created_at)
    if (ms === undefined) return
    const newest = completions.get(messageIndex)
    if (newest === undefined || ms > newest) completions.set(messageIndex, ms)
  }

  rows.forEach((value, index) => {
    if (!isRecord(value) || setupReply.has(index)) return
    const role = trimmedText(value.role)
    if (role === "tool") {
      if (trimmedText(value.display_kind)) return
      const toolCallId = trimmedText(value.tool_call_id ?? value.toolCallId)
      const target = toolCallId ? calls.get(toolCallId) : undefined
      if (!toolCallId || !target) return
      const message = messages[target.messageIndex]
      const part = message?.content[target.partIndex]
      if (
        !message ||
        message.role !== "assistant" ||
        part?.type !== "tool-call"
      )
        return
      const resultToolName = trimmedText(value.tool_name ?? value.toolName)
      const toolName = resultToolName
        ? canonicalToolName(resultToolName, resolve)
        : part.toolName
      const outcome = projectHermesToolOutcome(
        toolName,
        value.content ?? value.result,
        value.is_error === true
      )
      const diffs = outcome.isError
        ? undefined
        : hermesToolDiffs(toolName, value.content ?? value.result)
      const content = [...message.content]
      content[target.partIndex] = {
        ...part,
        ...(resultToolName ? { toolName, kind: hermesToolKind(toolName) } : {}),
        // A Hermes that hosts views keeps a view's call on its tool row.
        ...(isRecord(value.display_metadata) &&
        isRecord(value.display_metadata.mcp_app)
          ? { app: true as const }
          : {}),
        result: outcome.result,
        ...(outcome.isError ? { isError: true } : {}),
        ...(diffs ? { diffs } : {}),
      }
      messages[target.messageIndex] = { ...message, content }
      contributed(target.messageIndex, value)
      toolSince = true
      return
    }

    if (role !== "user" && role !== "assistant" && role !== "system") return
    const rowId = storedRowId(value)
    const admission = role === "user" ? rowAdmission(value) : undefined
    const sent = admission !== undefined && admitted.get(admission) === index
    const rowMessageId = sent
      ? hermesAdmissionMessageId(admission)
      : rowId !== undefined
        ? hermesRowMessageId(rowId)
        : (trimmedText(value.id) ?? `hermes-history-${index}`)
    // A summary carrier is where Hermes compacted the context: it is stored as
    // that compaction, with no summary because no live compaction carries one,
    // and whatever the carrier still shows follows it.
    if (value._compressed_summary === true) {
      turn.compactions += 1
      const compactionId =
        turn.base === undefined
          ? rowMessageId
          : hermesCompactionId(turn.base, turn.compactions)
      activities.push({
        before: messages.length,
        message: {
          // A compaction rewrites the carrier's row, so a turn a send opened
          // names it as its own, as it names the turn's other messages.
          id: turn.admitted ? compactionId : rowMessageId,
          role: "activity",
          activityType: "COMPACTION",
          content: { compactionId },
        },
      })
    }
    const rawContent = parseRowJson(value.content)
    // `rowText` only reads Hermes' display projection on a persisted compaction
    // carrier, so provider-only fields cannot replace a Session's durable
    // transcript content. The artifact reader derives a row's text the same way,
    // so an attachment it resolves is the one the operator was shown.
    // An invited Session's envelope reads as it was sent, whether Hermes
    // stored it hidden (a gateway send) or not (the dashboard's plant); who
    // sees it is the reader's rule.
    const envelope = invited && role === "user" && isSetupEnvelopeRow(value)
    // The boundary Hermes closes a turn with that ended without a reply, a
    // killed one included (`agent/turn_failure_copy.py`
    // `FAILED_TURN_DISPLAY_KIND`): no prose of the model's, but the turn's
    // failure where it names one, which a reload shows as the live turn's
    // was shown, and its Stop where it names none.
    const failedTurn =
      role === "assistant" && value.display_kind === FAILED_TURN_DISPLAY_KIND
    const row =
      envelope || failedTurn
        ? { kind: "prompt" as const, text: rowText(value, rawContent) }
        : classifyHermesRow(value, rowText(value, rawContent))
    // A hidden row neither splits the reply around it nor shifts its id.
    if (row.kind === "skip") return
    const text = row.text
    const failure = failedTurn ? failedTurnOutcome(value) : undefined
    const interrupted =
      role === "assistant" &&
      (failedTurn ? !failure : isInterruptMarker(value, text))
    const boundary = interrupted || failedTurn
    const correction = row.kind === "correction"
    if (role !== "assistant") {
      response = undefined
      if (role === "user" && !correction) {
        turn = {
          base: rowMessageId,
          ...(sent ? { admitted: true as const } : {}),
          responses: 0,
          index,
          compactions: 0,
          corrections: [],
        }
        toolSince = false
        automated = undefined
      }
    }
    // A correction of a turn a send opened is named as live showed it, else
    // after that turn.
    let messageId = rowMessageId
    if (correction && turn.admitted && turn.base !== undefined) {
      const said = text.trim()
      const same = turn.corrections.filter((earlier) => earlier === said)
      const count = turn.corrections.push(said)
      messageId =
        steeredId?.(turn.base, said, same.length) ??
        hermesCorrectionId(turn.base, count)
    }
    // An automation row opens its turn but shows nothing of its own: the
    // turn's first message opens it in the thread, led by its notice.
    if (row.kind === "automation") {
      automated = row.notice ? { notice: row.notice } : {}
      return
    }
    // A prompt Hermes ran together with its own notifications shows only what
    // the person sent; the reply leads with the notice of the rest.
    if (role === "user" && "notice" in row && row.notice)
      automated = { notice: row.notice }
    const userContent =
      role === "user" ? projectHermesUserContent(text, messageId) : undefined
    const assistantContent =
      role === "assistant" && !boundary
        ? projectHermesMediaText(text, media)
        : undefined
    const visibleText = boundary
      ? ""
      : (assistantContent?.text ?? userContent?.text ?? text)
    const reasoning =
      role === "assistant"
        ? (trimmedText(value.reasoning_content) ?? trimmedText(value.reasoning))
        : undefined
    // A model response is known by what it streams, as live knows it: prose
    // or thought after one of its calls finished is the next response.
    const prose = Boolean(
      reasoning || visibleText || assistantContent?.artifacts.length
    )
    const previousAssistant =
      role === "assistant" &&
      response !== undefined &&
      !(toolSince && prose) &&
      !(branched && isCopiedReply(value, prose))
        ? messages[response]
        : undefined
    let id = messageId
    /** The automation turn this row's first new message opens. */
    let opening =
      role === "assistant" && !previousAssistant ? automated : undefined
    if (opening) automated = undefined
    if (role === "assistant" && !previousAssistant) {
      turn.responses += 1
      toolSince = false
      if (turn.base !== undefined) id = `${turn.base}-${turn.responses}`
      // A thought is its own message, ahead of the response it leads to.
      if (reasoning) {
        messages.push({
          id: `${id}-thought`,
          role,
          content: [...leadOf(opening), { type: "reasoning", text: reasoning }],
          createdAt: timestamp(value.timestamp ?? value.created_at, index),
          ...(opening ? { opensTurn: true as const } : {}),
        })
        opening = undefined
      }
    } else if (reasoning && previousAssistant) {
      // Live keeps thought only ahead of a response's prose.
      const thought = messages[response! - 1]
      if (
        thought?.id === `${previousAssistant.id}-thought` &&
        !previousAssistant.content.some((part) => part.type === "text")
      )
        messages[response! - 1] = {
          ...thought,
          content: [...thought.content, { type: "reasoning", text: reasoning }],
        }
    }
    const messageIndex = previousAssistant ? response! : messages.length
    if (role === "assistant") response = messageIndex
    const content = previousAssistant
      ? [...previousAssistant.content]
      : leadOf(opening)
    if (visibleText) content.push({ type: "text", text: visibleText })
    // Live publishes a MEDIA line's artifact as the line streams past, once per
    // reference however many rows of the turn repeat it.
    for (const { descriptor } of assistantContent?.artifacts ?? [])
      if (
        !content.some(
          (part) =>
            part.type === "data" &&
            isRecord(part.data) &&
            part.data.id === descriptor.id
        )
      )
        content.push({ type: "data", name: "hgw.artifact", data: descriptor })
    // A row that persisted its image's directive as well as its bytes shows the
    // directive's Artifact, the one its live echo showed; the inline copy would
    // only repeat it.
    const artifacts = userContent?.artifacts ?? []
    for (const artifact of artifacts) content.push(artifact)
    if (role === "user" && artifacts.length === 0 && Array.isArray(rawContent))
      for (const part of rawContent) {
        const image =
          isRecord(part) && part.type === "image_url"
            ? imageSource(part.image_url)
            : undefined
        if (image) content.push({ type: "image", image })
      }
    if (role === "assistant" && Array.isArray(value.tool_calls)) {
      for (const rawCall of value.tool_calls) {
        if (!isRecord(rawCall)) continue
        const fn = isRecord(rawCall.function) ? rawCall.function : undefined
        const toolCallId = trimmedText(rawCall.id)
        const nativeToolName = fn && trimmedText(fn.name)
        if (!toolCallId || !nativeToolName) continue
        const { toolName, args } = projectHermesToolCall(
          nativeToolName,
          fn?.arguments,
          resolve
        )
        const partIndex = content.length
        const locations = hermesToolLocations(toolName, args)
        content.push({
          type: "tool-call",
          toolCallId,
          toolName,
          args,
          argsText: JSON.stringify(args),
          kind: hermesToolKind(toolName),
          ...(locations ? { locations } : {}),
        })
        calls.set(toolCallId, { messageIndex, partIndex })
        for (const child of children?.(toolCallId) ?? [])
          activities.push({ before: messageIndex + 1, message: child })
      }
    }
    // Only an assistant message spans more than one row, so only its end is
    // worth recording: every other role completed where it was created.
    if (role === "assistant") contributed(messageIndex, value)
    // A message's newest row says how it stopped. Only a turn Hermes stored
    // the error of failed: one it closed with none, stopped or killed before
    // it showed anything included, was stopped. Hermes' notice is its record
    // of the end, never the Agent's words.
    const stopReason = failure
      ? undefined
      : interrupted
        ? StopReason.Cancelled
        : role === "assistant"
          ? STOP_REASONS[String(value.finish_reason)]
          : undefined
    if (previousAssistant) {
      const merged: SessionMessage = {
        ...previousAssistant,
        content,
        ...failure,
      }
      if (stopReason) merged.stopReason = stopReason
      else delete merged.stopReason
      messages[messageIndex] = merged
    } else {
      // The live row a rewind of this message takes back from.
      if (role === "user" && rowId !== undefined && !inactiveRow(value))
        rowIds?.set(id, rowId)
      if (userContent?.references.length)
        fileReferences?.set(id, userContent.references)
      messages.push({
        id,
        role,
        content,
        createdAt: timestamp(value.timestamp ?? value.created_at, index),
        ...(stopReason ? { stopReason } : {}),
        ...(userContent?.attachments?.length
          ? { attachments: userContent.attachments }
          : {}),
        // The same turn the journal acknowledges as `aos.steer.accepted`: the
        // flag lets a from-start replay announce it once.
        ...(correction ? { correction: true as const } : {}),
        ...(opening ? { opensTurn: true as const } : {}),
        ...failure,
      })
    }
  })
  // Stamped last because the rows that finish an assistant turn arrive after the
  // row that opened it.
  const stamped = messages.map((message, index) => {
    const ms = completions.get(index)
    return ms === undefined
      ? message
      : { ...message, completedAt: new Date(ms).toISOString() }
  })
  return interleaved(stamped, activities)
}

/** Every raw tool name the rows carry, so their MCP names load before projection. */
export function hermesHistoryToolNames(rows: readonly unknown[]) {
  const names = new Set<string>()
  for (const row of rows) {
    if (!isRecord(row)) continue
    const resultName = trimmedText(row.tool_name ?? row.toolName)
    if (resultName) names.add(resultName)
    if (!Array.isArray(row.tool_calls)) continue
    for (const call of row.tool_calls) {
      const name =
        isRecord(call) && isRecord(call.function)
          ? trimmedText(call.function.name)
          : undefined
      if (name) names.add(name)
    }
  }
  return names
}
