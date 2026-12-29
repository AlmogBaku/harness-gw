import type {
  SessionUpdate,
  ToolCallContent,
  Usage,
} from "@agentclientprotocol/sdk/experimental/v2/unstable"

import {
  HGW_META_KEY,
  HgwArtifactDescriptorSchema,
} from "../../../protocol/acp"
import {
  isAwaitingStopFailure,
  isUnobservedFailure,
  sumTokenCounts,
  TurnEventKind,
  type TerminalTurnEvent,
  type TokenUsage,
  type TurnEvent,
  type TurnEventOf,
} from "../../core/events"
import {
  initialTranslateState,
  type AcpOutbound,
  type Built,
  type TranslateBackgroundTerminal,
  type TranslateContext,
  type TranslateTurnEvent,
  type TranslateState,
} from "../types"
import { pendingRequestToOutbound } from "./requests"
import {
  artifactOutbound,
  chunkOutbound,
  planUpdate,
  turnMeta,
  stateOutbound,
  compactionUpdate,
  turnError,
  TodosSchema,
  toolContentOutbound,
  ACP_STOP_REASON,
  diffContent,
  outputContent,
  textContent,
  toolOutbound,
  update,
} from "./updates"

/**
 * The message a patch hangs off. The adapter names every message where it is
 * born, the way its history names it too; the reducer only passes the id on.
 * A patch without an id of its own lands on its call's message, else on the
 * message the adapter last named, and a turn id always exists.
 */
function attachedTo(
  state: TranslateState,
  context: TranslateContext,
  toolCallId?: string
) {
  return (
    (toolCallId === undefined ? undefined : state.toolMessages[toolCallId]) ??
    state.messageId ??
    context.turnId
  )
}

function openArgs(
  state: TranslateState,
  toolCallId: string,
  argsText: string
): TranslateState {
  return {
    ...state,
    toolArgsText: { ...state.toolArgsText, [toolCallId]: argsText },
  }
}

function jsonOr(text: string, fallback: unknown): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return fallback
  }
}

type Step = { state: TranslateState; outbound: AcpOutbound[] }

/** An update whose ACP fields carry every fact but the turn it belongs to. */
function turnUpdate(context: TranslateContext, value: Built<SessionUpdate>) {
  return update({ ...value, _meta: { [HGW_META_KEY]: turnMeta(context) } })
}

/**
 * One ACP usage for the whole turn. ACP requires the input and output counts,
 * so a turn whose provider reported neither reports no usage rather than zeros.
 */
function turnUsage(entries: readonly TokenUsage[]): Usage | undefined {
  const counts = sumTokenCounts(entries)
  const { inputTokens, outputTokens } = counts
  if (inputTokens === undefined || outputTokens === undefined) return undefined
  return {
    inputTokens,
    outputTokens,
    totalTokens: counts.totalTokens ?? inputTokens + outputTokens,
    ...(counts.reasoningTokens === undefined
      ? {}
      : { thoughtTokens: counts.reasoningTokens }),
    ...(counts.cachedInputTokens === undefined
      ? {}
      : { cachedReadTokens: counts.cachedInputTokens }),
    ...(counts.cachedWriteTokens === undefined
      ? {}
      : { cachedWriteTokens: counts.cachedWriteTokens }),
  }
}

function chunkStep(
  state: TranslateState,
  context: TranslateContext,
  event: TurnEventOf<
    typeof TurnEventKind.MessageChunk | typeof TurnEventKind.ThoughtChunk
  >
): Step {
  const message = event.kind === TurnEventKind.MessageChunk
  return {
    // A thought is its own message, so only a reply names where patches go.
    state: message ? { ...state, messageId: event.messageId } : state,
    outbound: [
      chunkOutbound(
        context,
        message ? "agent_message_chunk" : "agent_thought_chunk",
        event.messageId,
        event.text
      ),
    ],
  }
}

function artifactStep(
  state: TranslateState,
  context: TranslateContext,
  event: TurnEventOf<typeof TurnEventKind.ArtifactPublished>
): Step {
  // Adapters are typed, not validated: the wire contract still refuses a
  // malformed descriptor, as it refuses malformed Todos below.
  const artifact = HgwArtifactDescriptorSchema.safeParse(event.artifact)
  if (!artifact.success) return { state, outbound: [] }
  // A link is message content, so it lands on the message the adapter last
  // named: the reply its MEDIA line streamed in, or the one its tool ran in.
  return {
    state,
    outbound: [
      artifactOutbound(
        context,
        "agent_message_chunk",
        attachedTo(state, context),
        artifact.data
      ),
    ],
  }
}

function steerStep(
  state: TranslateState,
  context: TranslateContext,
  event: TurnEventOf<typeof TurnEventKind.SteerAccepted>
): Step {
  // A provider that stores an accepted correction as a user turn at once
  // already showed it in the replayed history, so announcing it again would
  // show the same words twice. Acceptances arrive in the order history
  // recorded them, so counting them down is enough.
  if (context.steerAck === "in-history" && state.replayedCorrections > 0)
    return {
      state: { ...state, replayedCorrections: state.replayedCorrections - 1 },
      outbound: [],
    }
  return {
    state,
    outbound: [
      {
        kind: "steer-accepted",
        turnId: context.turnId,
        requestId: event.requestId,
        text: event.text,
        delivery: event.delivery,
      },
    ],
  }
}

function endedOutbound(
  context: TranslateContext,
  event: TurnEventOf<typeof TurnEventKind.TurnEnded>
): AcpOutbound[] {
  const outbound: AcpOutbound[] = []
  if (event.composerPrefill !== undefined)
    outbound.push({
      kind: "composer-prefill",
      turnId: context.turnId,
      text: event.composerPrefill,
    })
  const usage = event.usage && turnUsage(event.usage)
  outbound.push(
    stateOutbound(
      context,
      {
        state: "idle",
        stopReason: event.stopReason
          ? ACP_STOP_REASON[event.stopReason]
          : context.stopping
            ? "cancelled"
            : "end_turn",
        ...(usage ? { usage } : {}),
      },
      event.cost ? { cost: event.cost } : {}
    )
  )
  return outbound
}

function requiresActionOutbound(
  context: TranslateContext,
  event: TurnEventOf<typeof TurnEventKind.TurnRequiresAction>
): AcpOutbound[] {
  return [
    stateOutbound(context, { state: "requires_action" }),
    ...event.requests.map((request) => pendingRequestToOutbound(request)),
  ]
}

function failedOutbound(
  context: TranslateContext,
  event: TurnEventOf<typeof TurnEventKind.TurnFailed>
): AcpOutbound[] {
  const failure = {
    ...(event.code ? { code: event.code } : {}),
    ...(event.message !== undefined
      ? { message: event.message.slice(0, 4_096) }
      : {}),
    ...(event.provider ? { provider: event.provider } : {}),
    ...(event.model ? { model: event.model } : {}),
  }
  return [
    stateOutbound(
      context,
      // A turn held on a question no client here can answer waits all the
      // same: only Stop ends it. One nothing observes may run on.
      isAwaitingStopFailure(event)
        ? { state: "requires_action" }
        : isUnobservedFailure(event)
          ? { state: "unknown" }
          : {
              state: "idle",
              stopReason: "error",
              error: turnError(event.code),
            },
      failure
    ),
  ]
}

function toolStarted(
  state: TranslateState,
  context: TranslateContext,
  event: TurnEventOf<typeof TurnEventKind.ToolCallStarted>
): Step {
  const call = {
    toolCallId: event.toolCallId,
    title: event.title,
    status: "in_progress",
    ...(event.name ? { name: event.name } : {}),
    ...(event.toolKind ? { kind: event.toolKind } : {}),
    ...(event.locations ? { locations: event.locations } : {}),
  }
  const extra = {
    ...(event.startedAt ? { startedAt: event.startedAt } : {}),
    ...(event.app ? { app: {} } : {}),
  }
  const messageId = event.parentMessageId ?? attachedTo(state, context)
  const opened = openArgs(
    {
      ...state,
      messageId,
      toolMessages: { ...state.toolMessages, [event.toolCallId]: messageId },
    },
    event.toolCallId,
    ""
  )
  return {
    state: opened,
    outbound: [toolOutbound(context, messageId, call, extra)],
  }
}

function toolInputChunk(
  state: TranslateState,
  context: TranslateContext,
  event: TurnEventOf<typeof TurnEventKind.ToolCallInputChunk>
): Step {
  const argsText = (state.toolArgsText[event.toolCallId] ?? "") + event.delta
  const call = { toolCallId: event.toolCallId }
  return {
    state: openArgs(state, event.toolCallId, argsText),
    outbound: [
      toolOutbound(
        context,
        attachedTo(state, context, event.toolCallId),
        call,
        {
          argsTextDelta: event.delta,
        }
      ),
    ],
  }
}

/**
 * The terminals a call announced: content sent whole replaces everything
 * streamed into the call, so it restates them.
 */
function callTerminals(state: TranslateState, toolCallId: string) {
  return Object.entries(state.terminals).flatMap(
    ([terminalId, owner]): Built<ToolCallContent>[] =>
      owner === toolCallId ? [{ type: "terminal", terminalId }] : []
  )
}

function toolInputEnded(
  state: TranslateState,
  context: TranslateContext,
  event: TurnEventOf<typeof TurnEventKind.ToolCallInputEnded>
): Step {
  const { [event.toolCallId]: argsText = "", ...toolArgsText } =
    state.toolArgsText
  const call = {
    toolCallId: event.toolCallId,
    rawInput: jsonOr(argsText, { text: argsText }),
    ...(event.diffs?.length
      ? {
          content: [
            ...event.diffs.map(diffContent),
            ...callTerminals(state, event.toolCallId),
          ],
        }
      : {}),
  }
  return {
    state: { ...state, toolArgsText },
    outbound: [
      toolOutbound(
        context,
        attachedTo(state, context, event.toolCallId),
        call,
        { argsText }
      ),
    ],
  }
}

function toolFinished(
  state: TranslateState,
  context: TranslateContext,
  event: TurnEventOf<typeof TurnEventKind.ToolCallFinished>
): Step {
  const output = jsonOr(event.output, event.output)
  const call = {
    toolCallId: event.toolCallId,
    ...(event.name ? { title: event.name, name: event.name } : {}),
    status: event.failed ? "failed" : "completed",
    rawOutput: output,
    content: [
      outputContent(output),
      ...(event.diffs ?? []).map(diffContent),
      ...callTerminals(state, event.toolCallId),
    ],
    ...(event.locations ? { locations: event.locations } : {}),
  }
  const extra = {
    ...(event.completedAt ? { completedAt: event.completedAt } : {}),
    ...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }),
    ...(event.app ? { app: {} } : {}),
  }
  return {
    state,
    outbound: [
      toolOutbound(
        context,
        attachedTo(state, context, event.toolCallId),
        call,
        extra
      ),
    ],
  }
}

function toolOutputChunk(
  state: TranslateState,
  context: TranslateContext,
  event: TurnEventOf<typeof TurnEventKind.ToolCallOutputChunk>
): AcpOutbound[] {
  return [
    toolContentOutbound(
      context,
      attachedTo(state, context, event.toolCallId),
      event.toolCallId,
      textContent(event.text)
    ),
  ]
}

/** Text as ACP carries terminal bytes: its UTF-8 encoding, in base64. */
function terminalBytes(text: string) {
  return Buffer.from(text, "utf8").toString("base64")
}

/**
 * One step of a terminal as ACP's terminal updates: its command, working
 * directory and the latest output it holds, as ACP's replacement `output`
 * snapshot, where named or where `announces` asks for its first update; the
 * output it appends; and its exit. ACP carries terminal output as base64
 * bytes, so the adapter's text travels as its UTF-8 encoding.
 */
function terminalUpdates(
  context: TranslateContext,
  { terminalId, command, cwd, data, output, exit }: TerminalTurnEvent,
  announces: boolean
): Built<SessionUpdate>[] {
  const updates: Built<SessionUpdate>[] = []
  if (
    announces ||
    command !== undefined ||
    cwd !== undefined ||
    output !== undefined
  )
    updates.push({
      sessionUpdate: "terminal_update",
      terminalId,
      ...(command === undefined ? {} : { command }),
      ...(cwd === undefined ? {} : { cwd }),
      ...(output === undefined
        ? {}
        : { output: { data: terminalBytes(output) } }),
    })
  if (data)
    updates.push({
      sessionUpdate: "terminal_output_chunk",
      terminalId,
      data: terminalBytes(data),
    })
  if (exit)
    updates.push({
      sessionUpdate: "terminal_update",
      terminalId,
      exitStatus: exit,
    })
  return updates.map((value) => ({
    ...value,
    _meta: { [HGW_META_KEY]: turnMeta(context) },
  }))
}

/**
 * A terminal still running after its turn, as its terminal updates alone:
 * the call it belongs to already carries it. A step that neither appends
 * output nor ends it restates the terminal, as a `terminal_update` whatever
 * it names, so a list that names the terminal follows its announcement.
 */
export const translateBackgroundTerminal = ((event, context) =>
  terminalUpdates(
    context,
    event,
    event.data === undefined && event.exit === undefined
  )) satisfies TranslateBackgroundTerminal

/**
 * A terminal's first output announces it, both as ACP's terminal and as the
 * call's content; later output only appends.
 */
function terminalStep(
  state: TranslateState,
  context: TranslateContext,
  event: TerminalTurnEvent
): Step {
  const { terminalId } = event
  const first = state.terminals[terminalId] === undefined
  const outbound = terminalUpdates(context, event, first).map(update)
  // The update that announces it is followed by the call's content naming it.
  if (first)
    outbound.splice(
      1,
      0,
      toolContentOutbound(
        context,
        attachedTo(state, context, event.toolCallId),
        event.toolCallId,
        { type: "terminal", terminalId }
      )
    )
  return {
    state: first
      ? {
          ...state,
          terminals: { ...state.terminals, [terminalId]: event.toolCallId },
        }
      : state,
    outbound,
  }
}

/** ACP admits a summary only on a completed compaction, an error on a failed one. */
function compactionOutbound(
  context: TranslateContext,
  event: TurnEventOf<typeof TurnEventKind.CompactionUpdated>
): AcpOutbound[] {
  return [turnUpdate(context, compactionUpdate(event))]
}

function planOutbound(
  context: TranslateContext,
  event: TurnEventOf<typeof TurnEventKind.PlanUpdated>
): AcpOutbound[] {
  const todos = TodosSchema.safeParse(event.todos)
  return todos.success
    ? [update(planUpdate(todos.data, turnMeta(context)))]
    : []
}

export const translateTurnEvent = ((state, event: TurnEvent, context) => {
  switch (event.kind) {
    case TurnEventKind.TurnStarted:
      return {
        state,
        outbound: [
          stateOutbound(
            context,
            { state: "running" },
            event.startedAt ? { at: event.startedAt } : undefined
          ),
        ],
      }
    case TurnEventKind.MessageChunk:
    case TurnEventKind.ThoughtChunk:
      return chunkStep(state, context, event)
    case TurnEventKind.ToolCallStarted:
      return toolStarted(state, context, event)
    case TurnEventKind.ToolCallInputChunk:
      return toolInputChunk(state, context, event)
    case TurnEventKind.ToolCallInputEnded:
      return toolInputEnded(state, context, event)
    case TurnEventKind.ToolCallOutputChunk:
      return { state, outbound: toolOutputChunk(state, context, event) }
    case TurnEventKind.ToolCallFinished:
      return toolFinished(state, context, event)
    case TurnEventKind.TerminalOutput:
      return terminalStep(state, context, event)
    case TurnEventKind.CompactionUpdated:
      return { state, outbound: compactionOutbound(context, event) }
    case TurnEventKind.ModelChanged:
      return {
        state,
        outbound: [{ kind: "model-changed", modelId: event.modelId }],
      }
    // A child's reports and events reach its readers as the child's own,
    // under its id, never as the parent turn's.
    case TurnEventKind.ChildSessionUpdated:
    case TurnEventKind.ChildSessionEvent:
      return { state, outbound: [] }
    case TurnEventKind.PlanUpdated:
      return { state, outbound: planOutbound(context, event) }
    case TurnEventKind.ArtifactPublished:
      return artifactStep(state, context, event)
    case TurnEventKind.SteerAccepted:
      return steerStep(state, context, event)
    case TurnEventKind.PromptInserted:
      return {
        state,
        outbound: [
          {
            kind: "prompt-inserted",
            turnId: context.turnId,
            messageId: event.messageId,
            content: event.content ?? [{ kind: "text", text: event.text }],
          },
        ],
      }
    case TurnEventKind.TurnEnded:
      return {
        state: initialTranslateState,
        outbound: endedOutbound(context, event),
      }
    // A wait pauses the turn, so what the turn opened stays open.
    case TurnEventKind.TurnRequiresAction:
      return { state, outbound: requiresActionOutbound(context, event) }
    case TurnEventKind.TurnFailed:
      // A failure awaiting Stop reports on a run that is still going, so the
      // segment keeps its state until the run actually ends.
      return {
        state: isAwaitingStopFailure(event) ? state : initialTranslateState,
        outbound: failedOutbound(context, event),
      }
  }
}) satisfies TranslateTurnEvent
