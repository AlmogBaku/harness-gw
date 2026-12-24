import type {
  ContentBlock,
  SessionUpdate,
} from "@agentclientprotocol/sdk/experimental/v2/unstable"

import {
  StopReason,
  TurnEventKind,
  type Cost,
  type OwnTurnEvent,
  type TerminalTurnEvent,
  type TokenUsage,
  type TurnEvent,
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

/** What one live turn has seen so far, for the events still to come. */
export class LiveTurn {
  /** Tool calls already started, by id. */
  readonly #calls = new Set<string>()
  /** Terminal steps that arrived before the call that runs them. */
  readonly #early = new Map<string, TerminalTurnEvent[]>()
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
    return [
      ...announce,
      ...this.#events(update).map((event): TurnEvent => ({
        kind: TurnEventKind.ChildSessionEvent,
        childSessionId,
        event: event as OwnTurnEvent,
      })),
    ]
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

  #tool(update: ToolUpdate): TurnEvent[] {
    const events: TurnEvent[] = []
    const name = toolNameOf(update)
    if (!this.#calls.has(update.toolCallId)) {
      this.#calls.add(update.toolCallId)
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
    if (update.status === "completed" || update.status === "failed") {
      const args =
        typeof update.rawInput === "object" && update.rawInput !== null
          ? JSON.stringify(update.rawInput)
          : undefined
      if (args)
        events.push(
          {
            kind: TurnEventKind.ToolCallInputChunk,
            toolCallId: update.toolCallId,
            delta: args,
          },
          {
            kind: TurnEventKind.ToolCallInputEnded,
            toolCallId: update.toolCallId,
          }
        )
      const diffs = toolDiffsOf(update)
      events.push({
        kind: TurnEventKind.ToolCallFinished,
        toolCallId: update.toolCallId,
        output: toolOutputOf(update) ?? "",
        failed: update.status === "failed",
        ...(diffs.length ? { diffs } : {}),
        ...(update.locations?.length ? { locations: locationsOf(update) } : {}),
        completedAt: new Date().toISOString(),
        ...(name ? { name } : {}),
      })
    }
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
    const data = terminal.output?.data
      ? Buffer.from(terminal.output.data, "base64").toString("utf8")
      : undefined
    const exit = terminal.exitStatus
    // claude-agent-acp names a terminal after the call that runs it.
    const step: TerminalTurnEvent = {
      kind: TurnEventKind.TerminalOutput,
      terminalId: terminal.terminalId,
      toolCallId: terminal.terminalId,
      ...(terminal.command ? { command: terminal.command } : {}),
      ...(terminal.cwd ? { cwd: terminal.cwd } : {}),
      ...(data ? { data } : {}),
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
    }
    if (this.#calls.has(terminal.terminalId)) return [step]
    const early = this.#early.get(terminal.terminalId) ?? []
    early.push(step)
    this.#early.set(terminal.terminalId, early)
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
