import type { SessionPlatform } from "../protocol"

/**
 * The workspace shapes the client hands its caller: Agents, Sessions, Todos,
 * activity, questions, and the composer's model and usage. A UI built on the
 * client reads these, and proves its own types still match them.
 */

export type AgentVisibility = "visible" | "hidden"

/** Fields an operator changes on an Agent; `avatar: null` clears it. */
export type AgentUpdate = {
  visibility?: AgentVisibility
  avatar?: string | null
  /** Mutes the Agent's notifications, or with `false` unmutes them. */
  muted?: boolean
  /**
   * Moves the Agent to this place in the operator's order, a non-negative
   * integer, lower first. A reorder is one update per Agent that moves.
   */
  position?: number
  /**
   * Replaces the Agent's description, trimmed, at most 4096 characters; an
   * empty string clears it. Where `descriptionEditable` is true.
   */
  description?: string
  /**
   * Replaces the Agent's display name, one trimmed line of 1 to 256
   * characters; its id never changes. Where `displayNameEditable` is true.
   */
  displayName?: string
  /**
   * Archives the Agent, or with `false` unarchives it, alone in its update.
   * Where `archiveEditable` is true; an archive never deletes the Agent or
   * touches its Sessions.
   */
  archived?: boolean
}

/** Actionable Agent update refusals; all other failures remain ordinary Errors. */
export class AgentUpdateError extends Error {
  constructor(
    readonly code: "unsupported" | "conflict",
    message: string
  ) {
    super(message)
    this.name = "AgentUpdateError"
  }
}

/**
 * The ACP connection is gone for a request: it has ended, no transport is open
 * to send on, or a transport closed under a request it does not send again.
 * `cause` holds what that transport closed with, which a failed socket leaves
 * a DOM `Event`. Gateway refusals and timeouts reject as they come.
 */
export class AcpConnectionClosedError extends Error {
  constructor(message = "The ACP connection closed", options?: ErrorOptions) {
    super(message, options)
    this.name = "AcpConnectionClosedError"
  }
}

/**
 * The gateway speaks another major version of the hgw wire than this client,
 * so the connection ended for good: no retry changes the gateway's version.
 * Which side is older says which one to update.
 */
export class HgwVersionMismatchError extends Error {
  constructor(
    /**
     * What the gateway's `initialize` announced, when it is a
     * `major.minor.patch` version; undefined for anything else, which only a
     * gateway older than 1.0.0 sends.
     */
    readonly gatewayVersion: string | undefined,
    readonly clientVersion: string
  ) {
    super(
      `The gateway speaks hgw ${gatewayVersion ?? "of an unknown version"}; this client speaks ${clientVersion}, and the majors differ`
    )
    this.name = "HgwVersionMismatchError"
  }
}

export type SessionStatus =
  | "idle"
  | "running"
  | "waiting-for-input"
  | "failed"
  | "unknown"

export type ActivityBase = {
  id: string
  agentId: string
  sessionId: string
  occurredAt: string
  /** Re-sent on connect from what the gateway already held. */
  replayed?: true
}

export type WorkspaceActivityEvent =
  | (ActivityBase & { type: "turn-started"; turnId: string })
  | (ActivityBase & {
      type: "turn-finished" | "turn-failed"
      turnId: string
    })
  | (ActivityBase & {
      type: "attention-requested"
      attentionKind: "question" | "permission"
      requestId: string
      /** One masked line of what is asked; absent when nothing can be shown. */
      requestText?: string
      /** How many further questions the request asks. */
      requestMore?: number
    })
  | (ActivityBase & { type: "attention-resolved"; requestId: string })

export type SessionMetadata = {
  sessionId: string
  agentId: string
  updatedAt: string
  status: SessionStatus
  /** Provider archival state; absent until a provider read reports it. */
  archived?: boolean
  /** Provider read state; absent when the runtime does not track it. */
  unread?: boolean
  /** Provider pin; absent when the runtime does not track it. */
  pinned?: boolean
  /** Provider creation time; absent when the runtime does not report it. */
  createdAt?: string
  /** External platform the Session came from; absent for AOS-native Sessions. */
  platform?: SessionPlatform
}

/** One Session a search matched, as its row cache now holds it. */
export type SessionSearchResult = Pick<
  SessionMetadata,
  "sessionId" | "agentId" | "updatedAt"
> & {
  /** The provider's title, or empty when it reports none. */
  title: string
}

/** Which Session actions the selected runtime declares it performs. */
export type SessionActionCapabilities = {
  rename: boolean
  archive: boolean
  delete: boolean
  pin: boolean
  unread: boolean
}

export type TodoStatus = "pending" | "active" | "completed" | "failed"

export type TodoItem = {
  id: string
  label: string
  status: TodoStatus
}

export type SessionCreationOptions = {
  title: string
}

export type RuntimeQuestionOption = {
  label: string
  /** Opaque provider value; absent options submit their rendered label. */
  value?: string
  description?: string
}

export type RuntimeQuestion = {
  /** Provider-stable item identity for batched interaction responses. */
  id?: string
  /** The provider's short label, when it has one; the browser numbers it when not. */
  header?: string
  prompt: string
  options: readonly RuntimeQuestionOption[]
  multiple?: boolean
  custom?: boolean
}

export type RuntimeQuestionRequest = {
  kind: "question"
  requestId: string
  sessionId: string
  questions: readonly RuntimeQuestion[]
  /** Non-actionable native requests remain inspectable after expiry/recovery. */
  status?: "expired" | "recovered"
}

export type RuntimeQuestionResponse = {
  kind: "question"
  answers: string[][]
}

/** Snapshots are immutable and stable until subscribe signals a change. */
export type RuntimeInteractionAdapter = {
  respond(
    request: RuntimeQuestionRequest,
    response: RuntimeQuestionResponse
  ): Promise<void>
  reject(request: RuntimeQuestionRequest): Promise<void>
  dismiss?(request: RuntimeQuestionRequest): void
  getPending(sessionId: string): RuntimeQuestionRequest | undefined
  subscribe(
    sessionId: string,
    listener: () => void,
    onError?: (error: Error) => void
  ): () => void
}

/**
 * What the last settled turn used, in raw tokens, as the provider reported it.
 * Every count is optional: a provider reports only what it measures.
 */
export type ComposerTurnUsage = {
  readonly inputTokens?: number | undefined
  readonly outputTokens?: number | undefined
  readonly thoughtTokens?: number | undefined
  readonly cachedReadTokens?: number | undefined
  readonly cachedWriteTokens?: number | undefined
  readonly totalTokens?: number | undefined
}

/** The model and reasoning effort the provider says the Session is on. */
export type ComposerModelCurrent = {
  readonly selectedId: string
  readonly effortId?: string | undefined
}

/**
 * A provider-side model change the composer follows as it happens, for
 * example after a slash command or another client switched the Session.
 * `current` returns the same reference until the next change replaces it,
 * which is what `useSyncExternalStore` requires.
 */
export type ComposerModelFeed = {
  readonly current: () => ComposerModelCurrent | undefined
  readonly subscribe: (listener: () => void) => () => void
}

export type { SessionPlatform }

/** An attachment as the client stages it: its bytes as a data URL. */
export type StagedAttachment = {
  type: "image" | "file"
  dataUrl: string
  filename?: string
  mimeType: string
}
