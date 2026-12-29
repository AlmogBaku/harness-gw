import type { z } from "zod"

import type {
  AgentCatalogResponse,
  AgentUpdatePatch,
  AgentUpdateResponse,
  SessionContextResponse,
  SessionHistoryResponse,
  SessionModelsResponse,
  SessionModelUpdateRequest,
  SessionWorkspaceCapabilitiesResponseSchema,
  TurnSteerResponse,
} from "../../protocol"
import type {
  ChildTurnEvent,
  PendingRequest,
  RequestReply,
  TerminalTurnEvent,
  TurnEvent,
} from "./events"
import type { ProviderSessionId } from "./ids"
import type { SessionPatch, SessionScope, WaitingPrompt } from "./runtime"
import type { SessionExecutionState, TurnQuota } from "./session-coordinator"
import type { SessionRow } from "./session-rows"

/**
 * The typed seam between a transport and the Channel. Nothing here names a
 * wire: a transport decodes its frames into these types and encodes them back.
 */

/**
 * One part of a user prompt: text, or a link to an attachment batch the
 * browser staged. Only the fields a browser itself writes are kept, so nothing
 * else a sender put on a prompt reaches another member.
 */
export type PromptPart =
  | { kind: "text"; text: string }
  | { kind: "attachment"; uri: string; name: string; mimeType?: string }

/** Whitespace, and the invisible characters `trim` keeps. */
const PADDING = /[\s\u200B\u2060\uFEFF]/gu

/**
 * Whether a send carries no text of its own, however padded. One that names a
 * rewound turn is a Retry, which sends that turn's own text again; every layer
 * reads a Retry by this alone, so none takes padding for an Edit.
 */
export function isBlankText(text: string | undefined) {
  return text === undefined || text.replace(PADDING, "") === ""
}

/** A prompt's text parts joined the way the normalized wire carries a turn. */
export function promptText(prompt: readonly PromptPart[]) {
  return prompt
    .flatMap((part) => (part.kind === "text" ? [part.text] : []))
    .join("\n")
}

/** What one Session's workspace offers, as the normalized route reports it. */
export type WorkspaceCapabilities = z.infer<
  typeof SessionWorkspaceCapabilitiesResponseSchema
>

/** Which kind of member a principal is. */
export type Role = "operator" | "guest"

/** Who a member acts as. The coordinator knows its turns by `id`. */
export type Principal = {
  id: string
  role: Role
}

/**
 * One coordinator subscription as a member reads it. An encoder keys the
 * state it carries between the stream's events by this object, so a stream
 * still draining never mixes into the one after it. `dropped` turns true once
 * a restart replaced the stream, and nothing more of it is owed.
 */
export type TurnStream = {
  readonly turnId: string
  /** Steer acknowledgements the history this stream follows already carried. */
  readonly replayedCorrections: number
  readonly dropped: boolean
}

/**
 * A status the runtime announces about a Session, during a turn or none, such
 * as a heartbeat or a loop wakeup. Live only: never stored or replayed.
 */
export type SessionNotice = {
  severity: "info" | "warning" | "error"
  title: string
  description?: string
  /** The provider's own status kind, such as `heartbeat`. */
  kind?: string
}

/**
 * One piece of a Session's background work, as ACP lists it: a child Session
 * still running, or the terminal of a process still running, once no
 * foreground work waits on it.
 */
export type BackgroundWork =
  | { kind: "child"; childSessionId: string }
  | { kind: "terminal"; terminalId: string }

/**
 * Everything a member is shown of one Session. Every consumer switches over
 * `kind` exhaustively. A `background` list is the Session's background work as
 * this member was shown it, each item announced first: every state the event
 * reports carries it, and a member that is not told the list gets none.
 */
export type SessionEvent =
  | {
      kind: "turn"
      stream: TurnStream
      sequence: number
      event: TurnEvent
      /** Stop was acknowledged for this stream and the provider has not settled. */
      stopping: boolean
      /**
       * Buffered before a view being rebuilt joined: its past state is no
       * longer the turn's, which the view is told once caught up.
       */
      replayed?: true
      background?: readonly BackgroundWork[]
    }
  /**
   * One report or event of a child Session a turn spawned, addressed to the
   * child's own id, so a layer that passes only its Session's events drops
   * it. A report goes out on `parentSessionId`, which owns the child; the
   * child's own events under its id. It shares the turn's sequence.
   */
  | {
      kind: "child"
      parentSessionId: string
      stream: TurnStream
      sequence: number
      event: ChildTurnEvent
      replayed?: true
      /**
       * The child outlived the turn that spawned it, which `stream` names:
       * this event reaches the member while no turn of the parent runs, so
       * it is no position in that turn's stream.
       */
      background?: true
    }
  /**
   * One step of a terminal still running after the turn that started it,
   * which `stream` names, ended: no position in that turn's stream.
   */
  | { kind: "terminal"; stream: TurnStream; event: TerminalTurnEvent }
  /**
   * The whole transcript of a child Session a history page named, addressed
   * to the child's own id as its live events are. It follows the page whose
   * row announced the child, and is part of an `older` page as that page is.
   */
  | {
      kind: "child-history"
      parentSessionId: string
      childSessionId: string
      page: SessionHistoryResponse
      older?: { cursor: string; offset: number }
    }
  /** A user prompt: another member's, or this member's own echo. */
  | {
      kind: "prompt"
      messageId: string
      content: readonly PromptPart[]
      own: boolean
    }
  /**
   * A history page. A from-start replay carries the cursor this member has
   * reached; an `older` page is one the member asked for by its cursor.
   */
  | {
      kind: "history"
      page: SessionHistoryResponse
      sequence: number
      older?: { cursor: string; offset: number }
    }
  /**
   * The replay a resume asked for is complete, as ACP's `replay_complete`
   * says: of the Session, or of one `child` the replay announced, addressed
   * to the child's own id as its events are. Only replayed history comes
   * before it, and an `older` page's is part of that page.
   */
  | {
      kind: "replay-complete"
      child?: { parentSessionId: string; childSessionId: string }
      older?: { cursor: string; offset: number }
    }
  | { kind: "request-asked"; request: PendingRequest; startedBy?: string }
  | { kind: "request-withdrawn"; requestId: string }
  /** The answers this member just gave, as the member was shown them. */
  | { kind: "question-answered"; request: PendingRequest; answers: string[][] }
  /** The Session's execution, reported outside a turn stream. */
  | {
      kind: "execution"
      state: SessionExecutionState
      turnId?: string
      sequence: number
      /** The running turn waits on a prompt only Stop ends. */
      awaitingStop?: true
      /** When the live turn began, as its stream's first state dated it. */
      startedAt?: string
      background?: readonly BackgroundWork[]
      /**
       * Says again the state the member's stream last showed it, where it
       * was shown one, rather than this one, which the stream may not have
       * reached yet: a close no event it holds back may overtake.
       */
      repeats?: true
    }
  /**
   * The Session's background work changed: the state the member was last
   * shown, said again with this list, which is no move of its own.
   */
  | { kind: "background"; background: readonly BackgroundWork[] }
  | { kind: "usage"; usage: SessionContextResponse }
  | { kind: "model"; models: SessionModelsResponse }
  /** The Session's row, whose status is the one its live execution overlays. */
  | { kind: "session-info"; row: SessionRow }
  | { kind: "commands"; capabilities: WorkspaceCapabilities }
  /** Every prompt the runtime holds behind running work, whoever sent it. */
  | {
      kind: "waiting"
      waiting: readonly (WaitingPrompt & { clientId?: string })[]
    }
  /** A status the runtime announced. Live only: never stored or replayed. */
  | { kind: "notice"; notice: SessionNotice }
  /** A failure that has no request to answer. */
  | { kind: "error"; cause: unknown }

/**
 * One workspace event about a Session the member may observe: a turn's start
 * and end, a request for attention and its resolution, and a change of read
 * state. It carries ids, times, and kinds; a request for attention also
 * carries one masked line of what it asks.
 */
export type Activity = {
  agentId: string
  sessionId: string
  occurredAt: string
  /** Re-sent on connect from what the gateway already holds. */
  replayed?: true
} & (
  | {
      type: "turn-started" | "turn-finished" | "turn-failed"
      turnId: string
    }
  | {
      type: "attention-requested"
      requestId: string
      attentionKind: "question" | "permission"
      requestText?: string
      requestMore?: number
    }
  | { type: "attention-resolved"; requestId: string }
  | { type: "unread-changed"; unread: boolean }
)

/** What a member is shown of the workspace, outside any one Session. */
export type WorkspaceEvent =
  /** The Session list changed and must be read again. */
  { kind: "catalog-invalidated" } | { kind: "activity"; activity: Activity }

/**
 * One member event: a Session's, addressed by the Session's public id, or the
 * workspace's.
 */
export type MemberEvent =
  | ({ sessionId: string } & SessionEvent)
  | WorkspaceEvent

/** Where a member's events leave the Channel, implemented by the transport. */
export type MemberConnection = {
  /** Resolves once the event is written; rejects when it cannot be. */
  send(event: MemberEvent): Promise<void>
  /** Whether the connection's credential still holds. */
  live(): boolean
  /**
   * Closes the connection, one of whose members its Session left behind, as
   * a reader that fell behind: its client reconnects and resumes.
   */
  fellBehind(): void
}

/**
 * What a middleware may do beyond shaping an event. `decline` refuses one
 * request this member was asked, as the layer decided; the Channel runs it
 * once the request was delivered, while the Session still holds it.
 */
export type MemberAct = {
  decline(requestId: string): void
}

/**
 * The Session a member addresses. A fresh invitation names its Session before
 * the runtime holds one, so it has no provider Session until its first Send.
 */
export type MemberScope = Omit<SessionScope, "providerSessionId"> & {
  providerSessionId?: ProviderSessionId
}

export function hasSession(scope: MemberScope): scope is SessionScope {
  return scope.providerSessionId !== undefined
}

/**
 * Everything a member may ask of its Sessions, by kind. A `scope` names the
 * Session outside this connection's own catalog, as a middleware resolved it.
 */
export type MemberCommands = {
  resume: {
    sessionId: string
    agentId?: string
    scope?: MemberScope
    /** Replay the Session's history before following it. */
    fromStart: boolean
    /**
     * Follow the live turn from where the member's view already reaches,
     * `turnId` and `after`; a resume that names no position replays nothing
     * and follows only what the turn streams next.
     */
    positioned: boolean
    turnId?: string
    after?: number
  }
  "older-page": { sessionId: string; cursor: string }
  send: {
    sessionId: string
    scope?: SessionScope
    content: readonly PromptPart[]
    text: string
    /** The message an Edit or Retry replaces. */
    rewindSourceId?: string
    attachmentStageId?: string
    /** A client id names a send its client may repeat. */
    clientId?: string
    /** The cap a middleware counts this turn under, beside the global one. */
    quota?: TurnQuota
  }
  steer: {
    sessionId: string
    scope?: SessionScope
    requestId: string
    text: string
  }
  /** Takes back one waiting prompt, whoever sent it. */
  withdraw: { sessionId: string; promptId: string }
  /** Hands one waiting prompt to the running work. */
  "steer-waiting": { sessionId: string; promptId: string }
  stop: { sessionId: string }
  /**
   * `stopsBackground` stops the Session's background work beside its turn, as
   * ACP's close does; a guest's close stops none, since a guest can neither
   * see the operator's background work nor stop it.
   */
  close: { sessionId: string; stopsBackground: boolean }
  /** One reply to a request the member was asked, with the answers it saw. */
  answer: {
    sessionId: string
    request: PendingRequest
    reply: RequestReply
    answers?: string[][]
  }
  focus: { sessionId: string | null; foreground: boolean; idle: boolean }
  list: { agentId?: string; offset: number }
  /** The Sessions a query matches, across every Agent or the one named. */
  search: { agentId?: string; query: string }
  /** A client id names a create its client may repeat. */
  new: { agentId: string; title?: string; clientId?: string }
  fork: { sessionId: string }
  delete: { sessionId: string }
  /** `{ unread: false }` marks the Session read. */
  update: { sessionId: string; patch: SessionPatch }
  /** `write` is absent when the option is not one the Session has. */
  "set-config": { sessionId: string; write?: SessionModelUpdateRequest }
  agents: Record<string, never>
  "update-agent": {
    agentId: string
    patch: AgentUpdatePatch
    revision: string
  }
}

export type CommandKind = keyof MemberCommands

/**
 * The readings a setup answer carries, as the member's stack shows them: one
 * its stack hides, or none the gateway holds, is absent.
 */
export type MemberSetup = {
  models?: SessionModelsResponse
  capabilities?: WorkspaceCapabilities
}

/** What each command answers, before a transport encodes it. */
export type CommandResults = {
  resume: {
    /** The page the resume replayed, from its start or to rebuild the view. */
    history?: SessionHistoryResponse
    setup: MemberSetup
  }
  "older-page": { page: SessionHistoryResponse; setup: MemberSetup }
  send: { messageId: string }
  steer: TurnSteerResponse
  withdraw: { status: "withdrawn" | "inserted" }
  "steer-waiting": void
  stop: void
  close: void
  answer: void
  focus: void
  list: { rows: readonly SessionRow[]; nextOffset?: number }
  search: { rows: readonly SessionRow[] }
  new: { sessionId: string; setup: MemberSetup }
  fork: { sessionId: string; setup: MemberSetup }
  delete: void
  update: void
  "set-config": { models: SessionModelsResponse }
  agents: AgentCatalogResponse
  "update-agent": AgentUpdateResponse
}

/** Runs the command further down the stack, ending at its execution. */
export type CommandNext<K extends CommandKind> = (
  command: MemberCommands[K]
) => Promise<CommandResults[K]>

/** One middleware's handling of one command kind. */
export type CommandStep<K extends CommandKind> = (
  command: MemberCommands[K],
  next: CommandNext<K>
) => Promise<CommandResults[K]>

/**
 * One layer of a member's stack. Commands pass the stack in order and events
 * come back through it in reverse. A layer may refuse a command, rewrite it,
 * answer it itself, or pass it on; it returns an event, a rewritten one, or
 * nothing to hide it.
 */
export type Middleware = {
  /**
   * Whether the member may run this kind of command at all. Checked before a
   * transport decodes the frame, so a refused kind is refused however it is
   * spelled.
   */
  admits?(kind: CommandKind): boolean
  commands?: { [K in CommandKind]?: CommandStep<K> }
  event?(event: MemberEvent, act: MemberAct): MemberEvent | undefined
}

/**
 * Proves a switch named every kind: a kind added later fails to compile until
 * someone decides what it does. One that arrives anyway at run time is
 * dropped.
 */
export function unhandledKind(kind: never): undefined {
  void kind
  return undefined
}

/** Why a middleware refused a command, in words a transport maps to its wire. */
export type CommandRefusal = "invalid" | "not-found" | "authentication-required"

export class CommandRefusedError extends Error {
  /** `hint` says what a valid command looks like, for an operator client. */
  constructor(
    readonly refusal: CommandRefusal,
    readonly hint?: string
  ) {
    super(`The command was refused: ${refusal}`)
    this.name = "CommandRefusedError"
  }
}

export function admits(stack: readonly Middleware[], kind: CommandKind) {
  return stack.every((layer) => layer.admits?.(kind) ?? true)
}

/** Runs one command down the stack to `execute`, its terminal step. */
export function runCommand<K extends CommandKind>(
  stack: readonly Middleware[],
  kind: K,
  command: MemberCommands[K],
  execute: CommandNext<K>
): Promise<CommandResults[K]> {
  const from =
    (index: number): CommandNext<K> =>
    (current) => {
      const layer = stack[index]
      if (!layer) return execute(current)
      const step = layer.commands?.[kind] as CommandStep<K> | undefined
      return step ? step(current, from(index + 1)) : from(index + 1)(current)
    }
  return from(0)(command)
}

/** Runs one event up the stack; `undefined` means a layer hid it. */
export function runEvents(
  stack: readonly Middleware[],
  event: MemberEvent,
  act: MemberAct
): MemberEvent | undefined {
  let shown: MemberEvent | undefined = event
  for (const layer of [...stack].reverse()) {
    if (!shown) return undefined
    if (layer.event) shown = layer.event(shown, act)
  }
  return shown
}

export type Member = {
  principal: Principal
  /** The member's stack, outermost first; the operator's is empty. */
  middleware: readonly Middleware[]
  connection: MemberConnection
}

/**
 * Shows a member one workspace event through its stack. A workspace event
 * names no Session, so it carries no request a layer could decline.
 */
export function showWorkspace(member: Member, event: WorkspaceEvent) {
  let shown: ReturnType<typeof runEvents>
  try {
    shown = runEvents(member.middleware, event, { decline: () => undefined })
  } catch (cause) {
    // As for a Session event: a stack that throws costs this event alone.
    return Promise.reject(cause)
  }
  return shown ? member.connection.send(shown) : Promise.resolve()
}
