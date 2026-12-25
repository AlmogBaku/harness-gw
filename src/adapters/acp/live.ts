import type {
  ContentBlock,
  SessionUpdate,
  ToolCallUpdate,
} from "@agentclientprotocol/sdk/experimental/v2/unstable"

import {
  StopReason,
  TurnEventKind,
  type Cost,
  type OwnTurnEvent,
  type TerminalTurnEvent,
  type TokenUsage,
  type ToolDiff,
  type TurnEvent,
  type TurnEventOf,
} from "../../core/events"
import { projectTodos, TODO_STATUS_ALIASES } from "../todos"
import { modelSelectOf } from "./options"
import {
  blockText,
  childStatus,
  thoughtMessageId,
  type KnownUpdate,
  toolDiffsOf,
  toolNameOf,
  toolOutputOf,
} from "./transcript"

type ToolUpdate = Extract<KnownUpdate, { sessionUpdate: "tool_call_update" }>
type StateUpdate = Extract<KnownUpdate, { sessionUpdate: "state_update" }>

const STOP_REASONS: Readonly<Record<string, StopReason>> = {
  end_turn: StopReason.EndTurn,
  max_tokens: StopReason.MaxTokens,
  max_turn_requests: StopReason.MaxTurnRequests,
  refusal: StopReason.Refusal,
  cancelled: StopReason.Cancelled,
}

/** What the updates of one call said so far: each names only what changed. */
type Call = {
  args?: string
  /** The arguments its readers were last sent. */
  sent?: string
  diffs?: ToolDiff[]
  locations?: ReturnType<typeof locationsOf>
  finished?: TurnEventOf<typeof TurnEventKind.ToolCallFinished>
}

/** What one live turn has seen so far, for the events still to come. */
export class LiveTurn {
  /** Tool calls already started, by id. */
  readonly #calls = new Map<string, Call>()
  /** Terminal steps that arrived before the call that runs them. */
  readonly #early = new Map<string, TerminalTurnEvent[]>()
  /** Each terminal's bytes read as one text, across its chunks. */
  readonly #decoders = new Map<string, TextDecoder>()
  /** Child Sessions already announced. */
  readonly #children = new Set<string>()
  #cost: Cost | undefined

  /**
   * The events one update of the turn's own Session means. `ended` carries
   * the terminal event once the agent reports the turn idle.
   */
  own(update: SessionUpdate): { events: TurnEvent[]; ended?: TurnEvent } {
    if (update.sessionUpdate === "subagent_update") {
      const child = update as {
        sessionId: string
        title?: string | null
        description?: string | null
        capabilities?: { cancel?: unknown } | null
        state?: StateUpdate | null
      }
      this.#children.add(child.sessionId)
      const status = child.state ? childStatus(child.state) : undefined
      return {
        events: [
          {
            kind: TurnEventKind.ChildSessionUpdated,
            childSessionId: child.sessionId,
            ...(child.title ? { title: child.title } : {}),
            ...(child.description ? { description: child.description } : {}),
            ...(status ? { status } : {}),
            cancellable: Boolean(child.capabilities?.cancel),
          },
        ],
      }
    }
    if (update.sessionUpdate === "usage_update") {
      const cost = (update as { cost?: Cost | null }).cost
      if (cost) this.#cost = { amount: cost.amount, currency: cost.currency }
      return { events: [] }
    }
    if (update.sessionUpdate === "state_update")
      return this.#state(update as StateUpdate)
    return { events: this.#events(update) }
  }

  /** The events one update of a child Session the turn spawned means. */
  child(childSessionId: string, update: SessionUpdate): TurnEvent[] {
    const announce: TurnEvent[] = this.#children.has(childSessionId)
      ? []
      : [{ kind: TurnEventKind.ChildSessionUpdated, childSessionId }]
    this.#children.add(childSessionId)
    if (update.sessionUpdate === "state_update")
      return [
        ...announce,
        {
          kind: TurnEventKind.ChildSessionUpdated,
          childSessionId,
          status: childStatus(update as StateUpdate),
        },
      ]
    return [...announce, ...ofChild(childSessionId, this.#events(update))]
  }

  /**
   * An approval's tool call, applied as an update of it before the approval
   * shows, with its arguments and changes complete.
   */
  asked(call: ToolCallUpdate, childSessionId?: string): TurnEvent[] {
    const events = this.#tool(
      { ...call, sessionUpdate: "tool_call_update" },
      true
    )
    return childSessionId ? ofChild(childSessionId, events) : events
  }

  #state(update: StateUpdate): { events: TurnEvent[]; ended?: TurnEvent } {
    if (update.state !== "idle") return { events: [] }
    const idle = update as StateUpdate & {
      stopReason?: string | null
      usage?: Record<string, number | undefined> | null
      error?: { message?: string; code?: unknown } | null
    }
    if (idle.stopReason === "error") {
      const message = idle.error?.message
      return {
        events: [],
        ended: {
          kind: TurnEventKind.TurnFailed,
          ...(message ? { message } : {}),
          ...(typeof idle.error?.code === "string"
            ? { code: idle.error.code }
            : {}),
        },
      }
    }
    const usage = idle.usage ? tokenUsage(idle.usage) : undefined
    const stopReason = idle.stopReason
      ? STOP_REASONS[idle.stopReason]
      : undefined
    return {
      events: [],
      ended: {
        kind: TurnEventKind.TurnEnded,
        ...(stopReason ? { stopReason } : {}),
        ...(usage ? { usage: [usage] } : {}),
        ...(this.#cost ? { cost: this.#cost } : {}),
      },
    }
  }

  #events(received: SessionUpdate): TurnEvent[] {
    const update = received as KnownUpdate
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
        return text(TurnEventKind.MessageChunk, update.messageId, update)
      case "agent_thought_chunk":
        return text(
          TurnEventKind.ThoughtChunk,
          thoughtMessageId(update.messageId),
          update
        )
      case "tool_call_update":
        return this.#tool(update)
      case "terminal_update":
        return this.#terminal(update)
      case "terminal_output_chunk":
        return this.#terminalStep({
          kind: TurnEventKind.TerminalOutput,
          terminalId: update.terminalId,
          toolCallId: update.terminalId,
          data: this.#decoded(update.terminalId, update.data),
        })
      case "plan_update": {
        const plan = update.plan as { type?: string; entries?: unknown }
        const todos =
          plan.type === "items"
            ? projectTodos({ todos: plan.entries }, TODO_STATUS_ALIASES)
            : undefined
        return todos ? [{ kind: TurnEventKind.PlanUpdated, todos }] : []
      }
      case "plan_removed":
        return [{ kind: TurnEventKind.PlanUpdated, todos: [] }]
      case "compaction_update": {
        const compaction = update as {
          compactionId: string
          status: string
          summary?: ContentBlock[] | null
          error?: string | null
        }
        const status = COMPACTION_STATUS[compaction.status]
        if (!status) return []
        const summary = (compaction.summary ?? []).map(blockText).join("")
        return [
          {
            kind: TurnEventKind.CompactionUpdated,
            compactionId: compaction.compactionId,
            status,
            ...(summary ? { summary } : {}),
            ...(compaction.error ? { error: compaction.error } : {}),
          },
        ]
      }
      case "config_option_update": {
        // The agent changed a setting itself, as when it leaves plan mode;
        // the Session's followers read its settings again.
        const model = modelSelectOf(update.configOptions ?? [])
        return model
          ? [
              {
                kind: TurnEventKind.ModelChanged,
                modelId: String(model.currentValue),
              },
            ]
          : []
      }
      default:
        return []
    }
  }

  #tool(update: ToolUpdate, asking = false): TurnEvent[] {
    const events: TurnEvent[] = []
    const { toolCallId } = update
    const name = toolNameOf(update)
    const call = this.#calls.get(toolCallId) ?? {}
    if (!this.#calls.has(toolCallId)) {
      this.#calls.set(toolCallId, call)
      events.push({
        kind: TurnEventKind.ToolCallStarted,
        toolCallId: update.toolCallId,
        title: update.title || name || "Tool",
        ...(name ? { name } : {}),
        ...(update.kind
          ? {
              toolKind: update.kind as Extract<
                TurnEvent,
                { kind: "tool-call-started" }
              >["toolKind"],
            }
          : {}),
        ...(update.locations?.length ? { locations: locationsOf(update) } : {}),
        startedAt: new Date().toISOString(),
      })
      events.push(...(this.#early.get(update.toolCallId) ?? []))
      this.#early.delete(update.toolCallId)
    }
    if (typeof update.rawInput === "object" && update.rawInput !== null)
      call.args = JSON.stringify(update.rawInput)
    const diffs = toolDiffsOf(update)
    if (diffs.length) call.diffs = diffs
    if (update.locations?.length) call.locations = locationsOf(update)
    const settled = update.status === "completed" || update.status === "failed"
    // Arguments stream in as they are written, so they are complete, and
    // sent, only once the agent asks about the call or ends it.
    if (call.args && (asking || (settled && call.args !== call.sent))) {
      call.sent = call.args
      events.push(
        {
          kind: TurnEventKind.ToolCallInputChunk,
          toolCallId,
          delta: call.args,
        },
        {
          kind: TurnEventKind.ToolCallInputEnded,
          toolCallId,
          ...(call.diffs ? { diffs: call.diffs } : {}),
        }
      )
    }
    if (settled)
      call.finished = {
        kind: TurnEventKind.ToolCallFinished,
        toolCallId,
        output: toolOutputOf(update) ?? "",
        failed: update.status === "failed",
        completedAt: new Date().toISOString(),
        ...(name ? { name } : {}),
      }
    // A hook may report the final change after the call ended.
    if (call.finished && (settled || diffs.length || update.locations?.length))
      events.push({
        ...call.finished,
        ...(call.diffs ? { diffs: call.diffs } : {}),
        ...(call.locations ? { locations: call.locations } : {}),
      })
    return events
  }

  #terminal(update: SessionUpdate): TurnEvent[] {
    const terminal = update as {
      terminalId: string
      command?: string | null
      cwd?: string | null
      output?: { data?: string | null } | null
      exitStatus?: { exitCode?: number | null; signal?: string | null } | null
    }
    if (terminal.output) this.#decoders.delete(terminal.terminalId)
    const output = terminal.output?.data
      ? this.#decoded(terminal.terminalId, terminal.output.data)
      : undefined
    const exit = terminal.exitStatus
    // claude-agent-acp names a terminal after the call that runs it.
    return this.#terminalStep({
      kind: TurnEventKind.TerminalOutput,
      terminalId: terminal.terminalId,
      toolCallId: terminal.terminalId,
      ...(terminal.command ? { command: terminal.command } : {}),
      ...(terminal.cwd ? { cwd: terminal.cwd } : {}),
      ...(output ? { output } : {}),
      ...(exit
        ? {
            exit: {
              ...(typeof exit.exitCode === "number"
                ? { exitCode: exit.exitCode }
                : {}),
              ...(exit.signal ? { signal: exit.signal } : {}),
            },
          }
        : {}),
    })
  }

  /** Terminal bytes as text, a character split across two chunks kept whole. */
  #decoded(terminalId: string, data: string) {
    const decoder = this.#decoders.get(terminalId) ?? new TextDecoder()
    this.#decoders.set(terminalId, decoder)
    return decoder.decode(Buffer.from(data, "base64"), { stream: true })
  }

  /** Shows a terminal's step, or holds it for the call that runs it. */
  #terminalStep(step: TerminalTurnEvent): TurnEvent[] {
    if (this.#calls.has(step.toolCallId)) return [step]
    const early = this.#early.get(step.toolCallId) ?? []
    early.push(step)
    this.#early.set(step.toolCallId, early)
    return []
  }
}

const COMPACTION_STATUS: Readonly<
  Record<string, "started" | "completed" | "failed" | "cancelled">
> = {
  in_progress: "started",
  completed: "completed",
  failed: "failed",
  cancelled: "cancelled",
}

function ofChild(
  childSessionId: string,
  events: readonly TurnEvent[]
): TurnEvent[] {
  return events.map((event) => ({
    kind: TurnEventKind.ChildSessionEvent,
    childSessionId,
    event: event as OwnTurnEvent,
  }))
}

function text(
  kind: typeof TurnEventKind.MessageChunk | typeof TurnEventKind.ThoughtChunk,
  messageId: string,
  update: { content?: ContentBlock | null }
): TurnEvent[] {
  const value = blockText(update.content)
  return value ? [{ kind, messageId, text: value }] : []
}

function locationsOf(update: ToolUpdate) {
  return (update.locations ?? []).map(({ path, line }) => ({
    path,
    ...(typeof line === "number" ? { line } : {}),
  }))
}

function tokenUsage(
  usage: Record<string, number | undefined>
): TokenUsage | undefined {
  const count = (key: string) =>
    Number.isSafeInteger(usage[key]) && usage[key]! >= 0
      ? usage[key]
      : undefined
  const fields = {
    inputTokens: count("inputTokens"),
    outputTokens: count("outputTokens"),
    totalTokens: count("totalTokens"),
    reasoningTokens: count("thoughtTokens"),
    cachedInputTokens: count("cachedReadTokens"),
    cachedWriteTokens: count("cachedWriteTokens"),
  }
  const known = Object.entries(fields).filter(
    ([, value]) => value !== undefined
  )
  return known.length ? Object.fromEntries(known) : undefined
}
