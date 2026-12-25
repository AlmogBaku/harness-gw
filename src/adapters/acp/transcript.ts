import type {
  BackgroundWork,
  ContentBlock,
  SessionUpdate,
  ToolCallContent,
  UnknownVariant,
} from "@agentclientprotocol/sdk/experimental/v2/unstable"

import type {
  SessionChildActivityMessage,
  SessionCompactionActivityMessage,
  SessionHistoryResponse,
  ToolDiff,
} from "../../../protocol"
import { ChildSessionStatus } from "../../core/events"
import { canonicalAosToolName } from "../../core/aos-tool-names"
import { validIdentifier } from "../../core/identifier"
import { attach } from "./attachments"
import { projectTodos, TODO_STATUS_ALIASES, type Todo } from "../todos"

export type SessionMessage = SessionHistoryResponse["messages"][number] & {
  role: "user" | "assistant" | "system"
}
type MessagePart = SessionMessage["content"][number]
/** A message, a compaction or a child, in the order the Session holds them. */
export type HistoryEntry =
  | SessionMessage
  | SessionCompactionActivityMessage
  | SessionChildActivityMessage
/** A state as a child's own update and its announcement both carry it. */
type ChildState = { state: string; stopReason?: unknown }
type ToolCallPart = Extract<MessagePart, { type: "tool-call" }>

/** The updates ACP names: one of a kind this SDK does not know matches no case. */
export type KnownUpdate = Exclude<
  SessionUpdate,
  UnknownVariant<{ [key: string]: unknown; sessionUpdate: string }>
>
type ToolUpdate = Extract<KnownUpdate, { sessionUpdate: "tool_call_update" }>

/**
 * A reasoning message's id. ACP gives a thought the id of the Claude message
 * it belongs to, which its reply shares, and a reader keys both by id: the
 * thought is a message of its own, live and stored alike.
 */
export function thoughtMessageId(messageId: string) {
  return `${messageId}:thought`
}

/** How far a child's work has got, by its last state. */
export function childStatus(state: ChildState): ChildSessionStatus {
  if (state.state === "running") return ChildSessionStatus.Running
  if (state.state === "requires_action")
    return ChildSessionStatus.WaitingForInput
  if (state.state !== "idle") return ChildSessionStatus.Unknown
  const stopReason = (state as { stopReason?: string | null }).stopReason
  if (stopReason === "cancelled") return ChildSessionStatus.Cancelled
  if (stopReason === "error") return ChildSessionStatus.Failed
  return ChildSessionStatus.Idle
}

/** The work a state lists as running with no foreground turn waiting on it. */
export function backgroundOf(state: object): readonly BackgroundWork[] {
  return (state as { background?: BackgroundWork[] | null }).background ?? []
}

/** The id a list of background work names a child or a terminal by. */
export function workId(item: BackgroundWork) {
  const { sessionId, terminalId } = item as {
    sessionId?: string
    terminalId?: string
  }
  return sessionId ?? terminalId ?? ""
}

/** The text of a content block, or nothing for one that holds none. */
export function blockText(block: ContentBlock | undefined | null): string {
  const text = block as { type?: string; text?: unknown } | null | undefined
  return text?.type === "text" && typeof text.text === "string" ? text.text : ""
}

/** The canonical name a tool call is shown and stored under. */
export function toolNameOf(update: Pick<ToolUpdate, "name" | "title">) {
  const raw = update.name ?? undefined
  const name = raw ? (canonicalAosToolName(raw) ?? raw) : undefined
  return name && validIdentifier(name) ? name : undefined
}

/** A tool call's whole result as text: its content, else its raw output. */
export function toolOutputOf(update: ToolUpdate): string | undefined {
  const text = (update.content ?? [])
    .flatMap((item: ToolCallContent) =>
      item.type === "content" ? [blockText(item.content as ContentBlock)] : []
    )
    .join("")
  if (text) return text
  const raw: unknown = update.rawOutput
  if (raw === undefined || raw === null) return undefined
  return typeof raw === "string" ? raw : JSON.stringify(raw)
}

/** The files a call changed, as the gateway's diff shape carries them. */
export function toolDiffsOf(update: ToolUpdate): ToolDiff[] {
  return (update.content ?? []).flatMap((item: ToolCallContent): ToolDiff[] => {
    if (item.type !== "diff") return []
    const diff = item as {
      changes?: { operation: string; path: string; oldPath?: string }[]
      patch?: { format?: string; text?: string }
    }
    const changes = (diff.changes ?? []).flatMap(
      (change): ToolDiff["changes"] =>
        ["add", "delete", "modify"].includes(change.operation)
          ? [
              {
                operation: change.operation as "add" | "delete" | "modify",
                path: change.path,
              },
            ]
          : ["move", "copy"].includes(change.operation) && change.oldPath
            ? [
                {
                  operation: change.operation as "move" | "copy",
                  oldPath: change.oldPath,
                  path: change.path,
                },
              ]
            : []
    )
    if (changes.length === 0) return []
    const patch =
      diff.patch?.format === "git_patch" ? diff.patch.text : undefined
    return [{ changes, ...(patch ? { patch } : {}) }]
  })
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

/**
 * One Session's conversation as the agent stored it, built from the ACP
 * updates a replay or a live turn sends, in order. The same rules name every
 * message live and stored, so a reload shows the ids the live turn showed.
 */
export class Transcript {
  readonly #messages: HistoryEntry[] = []
  readonly #byId = new Map<string, SessionMessage>()
  readonly #calls = new Map<string, ToolCallPart>()
  /** The whole MCP result of each call with a view, when the agent sent it. */
  readonly #appResults = new Map<string, unknown>()
  /** The rewind cursor before each user message, as the agent reported it. */
  readonly #rewinds = new Map<string, string>()
  /** Tool calls of the current reply that no message has named yet. */
  #unplaced: ToolCallPart[] = []
  /** The reply that the next tool call joins. */
  #reply: SessionMessage | undefined
  #todos: Todo[] | undefined
  /** Each child Session's announcement, by the child's id. */
  readonly #children = new Map<string, SessionChildActivityMessage>()

  /** Applies one update; `at` stamps a message the update starts. */
  apply(received: SessionUpdate, at: string) {
    // Rewind cursors are newer than the pinned SDK's update kinds.
    if ((received.sessionUpdate as string) === "cursor_update") {
      this.#cursor(received)
      return
    }
    const update = received as KnownUpdate
    switch (update.sessionUpdate) {
      case "user_message":
      case "user_message_chunk":
        this.#user(update.messageId, update, at)
        return
      case "agent_message":
      case "agent_message_chunk":
        this.#text(update.messageId, "text", update, at)
        return
      case "agent_thought":
      case "agent_thought_chunk":
        this.#text(thoughtMessageId(update.messageId), "reasoning", update, at)
        return
      case "tool_call_update":
        this.#appResult(update)
        this.#tool(update, at)
        return
      case "plan_update": {
        const plan = update.plan as { type?: string; entries?: unknown }
        if (plan.type === "items")
          this.#todos = projectTodos(
            { todos: plan.entries },
            TODO_STATUS_ALIASES
          )
        return
      }
      case "plan_removed":
        this.#todos = undefined
        return
      case "compaction_update":
        if (update.status === "completed") this.#compaction(update)
        return
      case "subagent_update":
        this.#child(update)
        return
    }
  }

  #appResult({ toolCallId, _meta }: ToolUpdate) {
    const app = record((_meta as Record<string, unknown> | null)?.mcpApp)
    if (app?.toolResult) this.#appResults.set(toolCallId, app.toolResult)
  }

  appResult(toolCallId: string) {
    return this.#appResults.get(toolCallId)
  }

  #cursor(update: unknown) {
    const cursor = update as {
      cursorId?: string
      capabilities?: { rewind?: unknown }
      anchor?: { type?: string; messageId?: string; position?: string }
    }
    const { anchor } = cursor
    if (
      cursor.cursorId &&
      cursor.capabilities?.rewind &&
      anchor?.type === "user_message" &&
      anchor.position === "before" &&
      anchor.messageId
    )
      this.#rewinds.set(anchor.messageId, cursor.cursorId)
  }

  /** Marks the user message as one the running turn took in. */
  corrected(messageId: string) {
    const message = this.#byId.get(messageId)
    if (message) message.correction = true
  }

  /** The cursor that rewinds to just before the user message `messageId`. */
  rewindCursor(messageId: string): string | undefined {
    return this.#byId.get(messageId)?.role === "user"
      ? this.#rewinds.get(messageId)
      : undefined
  }

  /** Whether the user message `messageId` attached an image or a file. */
  attached(messageId: string) {
    const message = this.#byId.get(messageId)
    return Boolean(
      message?.attachments ||
      message?.content.some(({ type }) => type === "image")
    )
  }

  /**
   * Drops the user message `cursorId` rewinds before, and everything after
   * it, as the agent's own `session_rewound` did.
   */
  rewound(cursorId: string) {
    const messageId = [...this.#rewinds].find(([, id]) => id === cursorId)?.[0]
    const index = this.#messages.findIndex(({ id }) => id === messageId)
    if (index < 0) return
    for (const message of this.#messages.splice(index)) {
      this.#byId.delete(message.id)
      this.#rewinds.delete(message.id)
      if (message.role === "activity") {
        if (message.activityType === "CHILD_SESSION")
          this.#children.delete(message.content.childSessionId)
        continue
      }
      for (const part of message.content)
        if (part.type === "tool-call") this.#calls.delete(part.toolCallId)
    }
    this.#unplaced = []
    this.#reply = undefined
  }

  /** Every message, chronological, with the reply's unplaced calls last. */
  messages(): HistoryEntry[] {
    if (this.#unplaced.length === 0) return [...this.#messages]
    const first = this.#unplaced[0]!
    return [
      ...this.#messages,
      {
        id: `${first.toolCallId}:calls`,
        role: "assistant",
        content: [...this.#unplaced],
        createdAt: first.startedAt ?? new Date(0).toISOString(),
      },
    ]
  }

  /** The Session's current Todo list, when the agent reported one. */
  todos(): Todo[] | undefined {
    return this.#todos
  }

  #child(update: {
    sessionId: string
    title?: string | null
    description?: string | null
    state?: ChildState | null
  }) {
    let row = this.#children.get(update.sessionId)
    if (!row) {
      row = {
        id: `${update.sessionId}:child`,
        role: "activity",
        activityType: "CHILD_SESSION",
        content: { childSessionId: update.sessionId },
      }
      this.#children.set(update.sessionId, row)
      this.#messages.push(row)
    }
    if (update.title) row.content.title = update.title
    if (update.description) row.content.description = update.description
    if (update.state) row.content.status = childStatus(update.state)
  }

  #compaction(update: {
    compactionId: string
    summary?: ContentBlock[] | null
  }) {
    const { compactionId } = update
    if (this.#messages.some(({ id }) => id === compactionId)) return
    const summary = (update.summary ?? []).map(blockText).join("")
    this.#messages.push({
      id: compactionId,
      role: "activity",
      activityType: "COMPACTION",
      content: { compactionId, ...(summary ? { summary } : {}) },
    })
    this.#reply = undefined
  }

  #message(id: string, role: "user" | "assistant", at: string) {
    let message = this.#byId.get(id)
    if (!message) {
      message = { id, role, content: [], createdAt: at }
      this.#messages.push(message)
      this.#byId.set(id, message)
    }
    return message
  }

  #user(
    messageId: string,
    update: { content?: ContentBlock | ContentBlock[] | null },
    at: string
  ) {
    const message = this.#message(messageId, "user", at)
    // A user message with content replaces it; a chunk extends it.
    if (Array.isArray(update.content)) {
      message.content = []
      delete message.attachments
    }
    const blocks = Array.isArray(update.content)
      ? update.content
      : update.content
        ? [update.content]
        : []
    for (const block of blocks)
      if (!attach(message, block)) appendText(message, "text", blockText(block))
    this.#reply = undefined
    this.#unplaced = []
  }

  #text(
    id: string,
    type: "text" | "reasoning",
    update: { content?: ContentBlock | ContentBlock[] | null },
    at: string
  ) {
    const message = this.#message(id, "assistant", at)
    if (Array.isArray(update.content)) {
      message.content = message.content.filter((part) => part.type !== type)
    }
    const blocks = Array.isArray(update.content)
      ? update.content
      : update.content
        ? [update.content]
        : []
    appendText(message, type, blocks.map(blockText).join(""))
    if (type !== "text") return
    this.#reply = message
    if (this.#unplaced.length > 0) {
      message.content.unshift(...this.#unplaced)
      this.#unplaced = []
    }
  }

  #tool(update: ToolUpdate, at: string) {
    let part = this.#calls.get(update.toolCallId)
    if (!part) {
      part = {
        type: "tool-call",
        toolCallId: update.toolCallId,
        toolName: toolNameOf(update) ?? "tool",
        args: {},
        argsText: "{}",
        startedAt: at,
      }
      this.#calls.set(update.toolCallId, part)
      if (this.#reply) this.#reply.content.push(part)
      else this.#unplaced.push(part)
    }
    const name = toolNameOf(update)
    if (name) part.toolName = name
    if (update.kind) part.kind = update.kind as ToolCallPart["kind"]
    const args = record(update.rawInput)
    if (args) {
      part.args = args as ToolCallPart["args"]
      part.argsText = JSON.stringify(args)
    }
    if (update.locations?.length)
      part.locations = update.locations.map(({ path, line }) => ({
        path,
        ...(typeof line === "number" ? { line } : {}),
      }))
    const diffs = toolDiffsOf(update)
    if (diffs.length) part.diffs = diffs
    if (update.status === "completed" || update.status === "failed") {
      const output = toolOutputOf(update)
      if (output !== undefined) part.result = output
      part.isError = update.status === "failed"
      part.completedAt = at
    }
  }
}

function appendText(
  message: SessionMessage,
  type: "text" | "reasoning",
  text: string
) {
  if (!text) return
  const last = message.content.at(-1)
  if (last?.type === type) last.text += text
  else message.content.push({ type, text })
}
