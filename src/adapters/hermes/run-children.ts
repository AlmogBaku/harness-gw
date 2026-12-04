/**
 * The child Sessions a Hermes turn delegates to.
 *
 * `delegate_task` runs each child as a Session of its own, stored under its
 * own id. Hermes' gateway reports a child on its parent's stream only as
 * `subagent.*` frames, each carrying the child's `subagent_id` and stored id
 * (`tui_gateway/tool_progress.py` `_progress_subagent`): `subagent.start`
 * with its goal, `subagent.thinking`, `subagent.tool` and `subagent.progress`
 * as it works, and `subagent.complete` with its outcome and tokens. In an
 * `acp` Session a delegation runs in the background: the parent's turn ends
 * first, and the child's later frames name no admission.
 *
 * The child's own messages are never streamed: they are read from its
 * stored transcript (`session.transcript` with its `subagent_id`, through the
 * parent), on a short interval while it works, once more after it completed,
 * each row shown once.
 */
import {
  ChildSessionStatus,
  StopReason,
  TurnEventKind,
  type OwnTurnEvent,
  type TokenUsage,
  type TurnEventOf,
} from "../../core/events"
import type { HermesChildReport } from "./child-sessions"
import { publicReason } from "./native"
import { hermesRowMessageId } from "./history"
import { TURN_FAILURES } from "./run-failures"
import { boundedText, durationMs, stableNativeId } from "./run-frames"
import type {
  ActiveTurn,
  ChildEnding,
  ChildRun,
  ChildTranscript,
  TurnEngineHost,
} from "./run-state"
import {
  hermesToolKind,
  hermesToolLocations,
  projectHermesToolCall,
  projectHermesToolOutcome,
  publicPath,
} from "./tool-data"

type ChildPatch = Omit<
  TurnEventOf<typeof TurnEventKind.ChildSessionUpdated>,
  "kind"
>

/** The `subagent.*` frames that report a child the run follows. */
export const SUBAGENT_EVENTS: ReadonlySet<string> = new Set([
  "subagent.start",
  "subagent.thinking",
  "subagent.tool",
  "subagent.progress",
  "subagent.complete",
])

/** Hermes' lifecycle of a child (`SubagentStatus`), as the child's own state. */
const CHILD_STATUSES: Record<string, ChildSessionStatus> = {
  queued: ChildSessionStatus.Running,
  running: ChildSessionStatus.Running,
  completed: ChildSessionStatus.Idle,
  failed: ChildSessionStatus.Failed,
  error: ChildSessionStatus.Failed,
  timeout: ChildSessionStatus.Failed,
  interrupted: ChildSessionStatus.Cancelled,
}

/** How much of a goal's first line a child's title keeps. */
const MAX_TITLE_CHARS = 120

/**
 * How many pages one read of a child's transcript reads on before it waits
 * for the next; the next goes on from where it stopped.
 */
const MAX_TRANSCRIPT_PAGES = 8

function count(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined
}

function publicPaths(value: unknown) {
  return Array.isArray(value) ? value.filter(publicPath) : undefined
}

/** Drops what a report does not carry, so a patch restates only that. */
function present<T extends Record<string, unknown>>(fields: T) {
  return Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== undefined)
  ) as Partial<T>
}

/**
 * A child's goal as what it is shown by: the goal's first line as its title,
 * the whole goal as its description where it says more.
 */
function childTitles(goal: unknown) {
  const text = boundedText(goal)?.trim()
  if (!text) return {}
  const [line = ""] = text.split("\n", 1)
  const title =
    line.length > MAX_TITLE_CHARS
      ? `${line.slice(0, MAX_TITLE_CHARS - 1)}…`
      : line
  return { title, ...(title === text ? {} : { description: text }) }
}

/** What a `subagent.*` frame says of how its child stands. */
function childFacts(payload: Record<string, unknown>) {
  return present({
    status: CHILD_STATUSES[String(payload.status)],
    model: stableNativeId(payload.model),
    summary: boundedText(payload.summary),
    durationMs: durationMs(payload.duration_seconds),
    filesRead: publicPaths(payload.files_read),
    filesWritten: publicPaths(payload.files_written),
  })
}

/**
 * How Hermes completed a child, from its `subagent.complete`, as the report a
 * reload replays it with; a frame naming no stored id names no child.
 */
export function completedChild(
  payload: Record<string, unknown>
): HermesChildReport | undefined {
  const childSessionId = stableNativeId(payload.child_session_id)
  return childSessionId === undefined
    ? undefined
    : { childSessionId, ...childFacts(payload) }
}

/** The tokens a child spent, as the usage its own turn ends with. */
function childUsage(
  payload: Record<string, unknown>
): TokenUsage[] | undefined {
  const counts = present({
    inputTokens: count(payload.input_tokens),
    outputTokens: count(payload.output_tokens),
    reasoningTokens: count(payload.reasoning_tokens),
  })
  if (Object.keys(counts).length === 0) return undefined
  const model = stableNativeId(payload.model)
  return [{ ...(model ? { model } : {}), ...counts }]
}

/** The delegation still running last: Hermes runs children while it is open. */
function openDelegation(active: ActiveTurn) {
  let open: string | undefined
  for (const [toolCallId, tool] of active.tools)
    if (tool.name === "delegate_subagent" && !tool.ended) open = toolCallId
  return open
}

/**
 * Whether the run still follows its children: during its turn, and after it
 * as the Session's background activity.
 */
function following(active: ActiveTurn) {
  return !active.detached && (!active.terminal || active.background === true)
}

/** Whether Hermes still runs a child the turn spawned. */
export function childrenAtWork(active: ActiveTurn) {
  for (const child of active.children.values()) if (!child.done) return true
  return false
}

/**
 * Whether the run still follows a child: one at work, or one Hermes completed
 * whose transcript is read once more.
 */
export function followsChildren(active: ActiveTurn) {
  for (const child of active.children.values())
    if (!child.done || child.transcript?.ending) return true
  return false
}

/**
 * Whether a `subagent.*` frame is of this turn's: a child it spawned, or a
 * child's child, named by its `parent_id`.
 */
export function spawned(active: ActiveTurn, payload: Record<string, unknown>) {
  return [payload.subagent_id, payload.parent_id].some((value) => {
    const subagentId = stableNativeId(value)
    return subagentId !== undefined && active.children.has(subagentId)
  })
}

function childOf(active: ActiveTurn, childSessionId: string) {
  for (const child of active.children.values())
    if (child.childSessionId === childSessionId) return child
  return undefined
}

/**
 * One report of a child: on the turn for a child it spawned, in its parent's
 * stream for a child's child. Every report is also kept for a reload.
 */
function report(
  host: TurnEngineHost,
  active: ActiveTurn,
  child: ChildRun,
  patch: ChildPatch
) {
  // Whether a child stops alone is a fact of the live turn, not of its replay.
  const { cancellable, ...stored } = patch
  Object.assign(child.reported, stored)
  host.recordChild(active, stored, child.parent)
  const event = {
    kind: TurnEventKind.ChildSessionUpdated,
    ...stored,
    ...(cancellable === undefined ? {} : { cancellable }),
  } as const
  host.emit(
    active,
    child.parent === undefined
      ? event
      : {
          kind: TurnEventKind.ChildSessionEvent,
          childSessionId: child.parent,
          event,
        }
  )
}

/** One event of the child's own stream, which opens it. */
function emitOwn(
  host: TurnEngineHost,
  active: ActiveTurn,
  child: ChildRun,
  transcript: ChildTranscript,
  event: OwnTurnEvent
) {
  const own = (ownEvent: OwnTurnEvent) =>
    host.emit(active, {
      kind: TurnEventKind.ChildSessionEvent,
      childSessionId: child.childSessionId,
      event: ownEvent,
    })
  if (!transcript.started) {
    transcript.started = true
    own({ kind: TurnEventKind.TurnStarted })
  }
  own(event)
}

/**
 * The response a row of the child joins, numbered as history numbers it: a
 * prompt starts the count again, and prose after one of its calls finished,
 * or a row with none open, opens the next.
 */
function responseFor(transcript: ChildTranscript, prose: boolean) {
  const open = transcript.response
  if (open && !(prose && open.toolSince)) return open
  transcript.responses += 1
  const response = {
    id: `${transcript.base}-${transcript.responses}`,
    toolSince: false,
  }
  transcript.response = response
  return response
}

function showReply(
  host: TurnEngineHost,
  active: ActiveTurn,
  child: ChildRun,
  transcript: ChildTranscript,
  text: string
) {
  const { id } = responseFor(transcript, true)
  transcript.replied = true
  emitOwn(host, active, child, transcript, {
    kind: TurnEventKind.MessageChunk,
    messageId: id,
    text,
  })
}

/**
 * What names a transcript row on every page that holds it: a call's id, or a
 * message's author and the time it was written. Hermes writes rows at least
 * a microsecond apart and keeps that time when a compaction rewrites a row
 * under a new id, as its own display identity does (`append_messages`,
 * `_display_dedupe_key`, `persistence/sqlite/conversation/_store/messages.py`).
 */
function rowKey(row: Record<string, unknown>) {
  if (row.role === "tool") {
    const toolCallId = stableNativeId(row.tool_call_id)
    return toolCallId && `tool:${toolCallId}`
  }
  const { timestamp } = row
  if (typeof timestamp === "number" && Number.isFinite(timestamp))
    return `${String(row.role)}@${timestamp}`
  const rowId = count(row.row_id)
  return rowId === undefined ? undefined : `${String(row.role)}#${rowId}`
}

/**
 * One transcript row, as events of the child's own stream: a reply as its
 * message, a call, already finished when Hermes stores it, as the call. A
 * prompt is the goal the child was announced with, which a child's stream
 * has no event for, so it opens the count of responses and shows nothing.
 */
function showRow(
  host: TurnEngineHost,
  active: ActiveTurn,
  child: ChildRun,
  transcript: ChildTranscript,
  row: Record<string, unknown>
) {
  const key = rowKey(row)
  if (key === undefined || transcript.shown.has(key)) return
  transcript.shown.add(key)
  switch (row.role) {
    case "user": {
      const rowId = count(row.row_id)
      if (rowId !== undefined) transcript.base = hermesRowMessageId(rowId)
      transcript.responses = 0
      transcript.response = undefined
      return
    }
    case "assistant": {
      const text = boundedText(row.text)
      if (text) showReply(host, active, child, transcript, text)
      return
    }
    case "tool": {
      const toolCallId = stableNativeId(row.tool_call_id)
      const nativeName = stableNativeId(row.name)
      if (!toolCallId || !nativeName) return
      const response = responseFor(transcript, false)
      response.toolSince = true
      const { toolName, args } = projectHermesToolCall(nativeName, row.args)
      const locations = hermesToolLocations(toolName, args)
      // Hermes keeps a call's result on its row only for a few tools.
      const outcome =
        row.content === undefined
          ? { isError: false, result: { status: "completed" } }
          : projectHermesToolOutcome(toolName, row.content)
      for (const event of [
        {
          kind: TurnEventKind.ToolCallStarted,
          toolCallId,
          title: toolName,
          name: toolName,
          toolKind: hermesToolKind(toolName),
          ...(locations ? { locations } : {}),
          parentMessageId: response.id,
        },
        {
          kind: TurnEventKind.ToolCallInputChunk,
          toolCallId,
          delta: JSON.stringify(args),
        },
        { kind: TurnEventKind.ToolCallInputEnded, toolCallId },
        {
          kind: TurnEventKind.ToolCallFinished,
          toolCallId,
          output: JSON.stringify(outcome.result),
          failed: outcome.isError,
        },
      ] as const)
        emitOwn(host, active, child, transcript, event)
    }
  }
}

/** Whether the child's transcript is still read. */
function reading(active: ActiveTurn, transcript: ChildTranscript) {
  return following(active) && !transcript.ended
}

/**
 * Reads the child's transcript on from its cursor until a page is empty, as
 * Hermes asks a poller to, and shows each row new to the stream. A read that
 * began after Hermes completed the child is its last: the stream ends with
 * it. Otherwise the next read goes out after `childReadMs`, or at once for a
 * child Hermes completed while this one was out.
 */
async function readTranscript(
  host: TurnEngineHost,
  active: ActiveTurn,
  child: ChildRun
) {
  const transcript = child.transcript!
  host.clock.clearTimeout(transcript.timer)
  transcript.timer = undefined
  transcript.reading = true
  const last = transcript.ending
  try {
    for (let page = 0; page < MAX_TRANSCRIPT_PAGES; page += 1) {
      const { rows, cursor } = await host.native.childTranscript(
        active.scope,
        child.subagentId,
        transcript.cursor
      )
      if (!reading(active, transcript)) return
      transcript.failing = false
      transcript.cursor = cursor ?? transcript.cursor
      for (const row of rows) showRow(host, active, child, transcript, row)
      if (rows.length === 0) break
    }
  } catch (error) {
    // The next read tries again; a child it cannot read still ends as
    // Hermes reports it.
    if (!transcript.failing)
      host.log.warn(
        { reason: publicReason(error) },
        "hermes.child.transcript_failed"
      )
    transcript.failing = true
  } finally {
    transcript.reading = false
  }
  if (!reading(active, transcript)) return
  if (last) return conclude(host, active, child, last)
  if (transcript.ending) return read(host, active, child)
  transcript.timer = host.clock.setTimeout(
    () => read(host, active, child),
    host.childReadMs
  )
}

/** Reads the child's transcript now, as `readTranscript` reads it. */
function read(host: TurnEngineHost, active: ActiveTurn, child: ChildRun) {
  readTranscript(host, active, child).catch((error: unknown) =>
    host.log.warn(
      { reason: publicReason(error) },
      "hermes.child.transcript_failed"
    )
  )
}

/**
 * Ends the child's own stream once, as Hermes completed it: only
 * `subagent.complete` says how, and with what tokens. A child whose
 * transcript showed no reply replies with the summary Hermes completed it
 * with, and one that showed nothing and has nothing to say has no stream.
 */
function endStream(
  host: TurnEngineHost,
  active: ActiveTurn,
  child: ChildRun,
  { facts, usage }: ChildEnding
) {
  const { transcript } = child
  if (!transcript || transcript.ended) return
  transcript.ended = true
  transcript.ending = undefined
  host.clock.clearTimeout(transcript.timer)
  transcript.timer = undefined
  if (!transcript.started && !usage && !facts.summary) return
  if (!transcript.replied && facts.summary)
    showReply(host, active, child, transcript, facts.summary)
  if (facts.status === ChildSessionStatus.Failed) {
    const { code, message } = TURN_FAILURES.turnFailed
    emitOwn(host, active, child, transcript, {
      kind: TurnEventKind.TurnFailed,
      code,
      message,
    })
    return
  }
  emitOwn(host, active, child, transcript, {
    kind: TurnEventKind.TurnEnded,
    stopReason:
      facts.status === ChildSessionStatus.Cancelled
        ? StopReason.Cancelled
        : StopReason.EndTurn,
    ...(usage ? { usage } : {}),
  })
}

/** Reports the child as Hermes completed it, and ends its stream. */
function conclude(
  host: TurnEngineHost,
  active: ActiveTurn,
  child: ChildRun,
  ending: ChildEnding
) {
  report(host, active, child, {
    childSessionId: child.childSessionId,
    ...ending.facts,
  })
  endStream(host, active, child, ending)
  host.childEnded(active)
}

/**
 * A `subagent.*` frame on the parent's stream. The first report of a child
 * announces it, under Hermes' stored id of the child, before anything of its
 * own; a report naming no stored id names no child. A child's progress
 * reports what changed of it, and its completion ends it.
 */
export function acceptSubagent(
  host: TurnEngineHost,
  active: ActiveTurn,
  type: string,
  payload: Record<string, unknown>
) {
  const subagentId = stableNativeId(payload.subagent_id)
  const childSessionId = stableNativeId(payload.child_session_id)
  if (!subagentId || !childSessionId) return
  const known = active.children.get(subagentId)
  const child =
    known ?? announce(host, active, subagentId, childSessionId, payload)
  if (child?.childSessionId !== childSessionId) return
  if (type === "subagent.complete") complete(host, active, child, payload)
  else if (known) progress(host, active, child, payload)
}

function announce(
  host: TurnEngineHost,
  active: ActiveTurn,
  subagentId: string,
  childSessionId: string,
  payload: Record<string, unknown>
) {
  // A child's id is its own: never another child's, nor its Session's.
  if (
    childSessionId === active.scope.providerSessionId ||
    childOf(active, childSessionId)
  )
    return undefined
  // Hermes counts a child the turn spawned as depth 0; a deeper one belongs to
  // the child named by `parent_id`, announced in that child's stream.
  const nested = (count(payload.depth) ?? 0) > 0
  const parent = nested
    ? active.children.get(stableNativeId(payload.parent_id) ?? "")
    : undefined
  if (nested && !parent) return undefined
  const child: ChildRun = {
    childSessionId,
    subagentId,
    ...(parent ? { parent: parent.childSessionId } : {}),
    done: false,
    reported: {},
  }
  active.children.set(subagentId, child)
  const toolCallId = parent ? undefined : openDelegation(active)
  const { model } = childFacts(payload)
  report(host, active, child, {
    childSessionId,
    ...(toolCallId ? { toolCallId } : {}),
    ...childTitles(payload.goal),
    status: ChildSessionStatus.Running,
    // `subagent.interrupt` stops a child the turn spawned, and its own
    // children with it, so only the first stops alone.
    cancellable: !parent,
    ...(model ? { model } : {}),
  })
  // Only a child the turn spawned is read: a child's child shows only as its
  // parent's report.
  if (parent) return child
  child.transcript = {
    shown: new Set(),
    base: childSessionId,
    responses: 0,
    started: false,
    replied: false,
    reading: false,
    failing: false,
    ended: false,
  }
  read(host, active, child)
  return child
}

/** A child's progress, as a report of what it changed of the child. */
function progress(
  host: TurnEngineHost,
  active: ActiveTurn,
  child: ChildRun,
  payload: Record<string, unknown>
) {
  if (child.done) return
  const changed = Object.entries(childFacts(payload)).filter(
    ([field, value]) =>
      JSON.stringify(child.reported[field]) !== JSON.stringify(value)
  )
  if (changed.length > 0)
    report(host, active, child, {
      childSessionId: child.childSessionId,
      ...Object.fromEntries(changed),
    })
}

/**
 * Hermes completed the child. Its last rows were stored before, so its
 * transcript is read once more, after any read still out, and the child ends
 * with that read; a child's child, which nothing reads, ends at once.
 */
function complete(
  host: TurnEngineHost,
  active: ActiveTurn,
  child: ChildRun,
  payload: Record<string, unknown>
) {
  if (child.done) return
  child.done = true
  const facts = childFacts(payload)
  const usage = childUsage(payload)
  const ending = { facts, ...(usage ? { usage } : {}) }
  const { transcript } = child
  if (!transcript || transcript.ended) {
    conclude(host, active, child, ending)
    return
  }
  transcript.ending = ending
  if (!transcript.reading) read(host, active, child)
}

/**
 * Stops the work of one child the turn spawned through `subagent.interrupt`
 * on the parent's live Session; the child's completion confirms it. A child's
 * child stops with its parent, and one already over has nothing to stop.
 */
export async function stopChild(
  host: TurnEngineHost,
  active: ActiveTurn,
  childSessionId: string
) {
  const child = childOf(active, childSessionId)
  if (!child || child.parent !== undefined || child.done) return
  await host.native.interruptChild(active.scope, child.subagentId)
}

/**
 * Reading stops with the turn: a child Hermes completed whose last read is
 * still out ends with what was read of it.
 */
export function concludeChildren(host: TurnEngineHost, active: ActiveTurn) {
  for (const child of active.children.values())
    if (child.transcript?.ending)
      conclude(host, active, child, child.transcript.ending)
}

/**
 * The turn ends with children still at work, as a parent stop that reaches no
 * background child leaves them: nothing follows them past it, so each is
 * reported as ACP's unknown state, with nothing left here to stop it by.
 */
export function abandonChildren(host: TurnEngineHost, active: ActiveTurn) {
  concludeChildren(host, active)
  for (const child of active.children.values()) {
    if (child.done) continue
    child.done = true
    report(host, active, child, {
      childSessionId: child.childSessionId,
      status: ChildSessionStatus.Unknown,
      cancellable: false,
    })
  }
}

/**
 * Reports each child the turn spawned that outlives it, with its state, to the
 * Session that follows it on. Hermes' children ask a client nothing, so each
 * at work is running.
 */
export function restateChildren(host: TurnEngineHost, active: ActiveTurn) {
  for (const child of active.children.values())
    if (!child.done && child.parent === undefined)
      report(host, active, child, {
        childSessionId: child.childSessionId,
        status: ChildSessionStatus.Running,
      })
}

/** Cancels every read the run has waiting: nothing shows its rows any more. */
export function releaseChildren(host: TurnEngineHost, active: ActiveTurn) {
  for (const { transcript } of active.children.values()) {
    if (!transcript) continue
    host.clock.clearTimeout(transcript.timer)
    transcript.timer = undefined
  }
}
