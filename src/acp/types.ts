import type {
  AgentApp,
  AuthMethod,
  CreateElicitationRequest,
  CreateElicitationResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionConfigOption,
  SessionUpdate,
} from "@agentclientprotocol/sdk/experimental/v2/unstable"
import type { z } from "zod"

import type { Clock, Logger } from "../../lifecycle"
import type {
  SessionHistoryResponse,
  SessionModelsResponse,
  SessionWorkspaceCapabilitiesResponseSchema,
} from "../../protocol"
import type { Built, HgwExtensions } from "../../protocol/acp"
import type { Catalog } from "../core/catalog"
import type {
  ExecutionEvent,
  PendingRequest,
  RequestReply,
  TurnEvent,
  TurnEventKind,
  TurnEventOf,
} from "../core/events"
import type { PublicFailure } from "../core/failures"
import type {
  ServerAttachmentStages,
  ServerRuntimeTranslation,
} from "../core/runtime"
import type { PresenceRegistry } from "../push/presence"
import type { Channels } from "../core/channel"
import type { Activity, Member, PromptPart } from "../core/member"

export type WorkspaceCapabilities = z.infer<
  typeof SessionWorkspaceCapabilitiesResponseSchema
>

/** What the gateway knows about one accepted WebSocket connection. */
type AcpConnectionBase = {
  connectionId: string
  principalId: string
  /**
   * The Agent this connection's address names, whose Sessions alone it
   * lists, creates and resumes; absent on the shared address.
   */
  agentId?: string
  /**
   * The runtime's classifier of a failure's kind, a function of the failure
   * alone. The connection reaches a provider only through the catalog and the
   * channels.
   */
  publicError(cause: unknown): PublicFailure | undefined
  /** The runtime's `ServerRuntimeTranslation.steerAck`, a static hint. */
  steerAck?: ServerRuntimeTranslation["steerAck"]
  /** The one workspace catalog per gateway process, which both listeners share. */
  catalog: Catalog
  translators: Translators
  /** Server-staged attachment batches, shared with the REST upload route. */
  attachmentStages: ServerAttachmentStages
  /**
   * The one set of channels per gateway process, shared by both listeners so an
   * operator and a guest on the same provider Session land in one channel.
   */
  channels: Channels
  /**
   * Where this connection reports the workspace it shows, shared across the
   * principal's connections. Absent means nothing observes presence, which is
   * every guest connection and any deployment without push.
   */
  presence?: PresenceRegistry
  /** This connection's log, bound to its `connectionId` and `role`. */
  logger: Logger
  /** The clock injected by the service; defaults to performance.now when absent. */
  clock?: Clock
  /**
   * Called by the agent once the handshake completes, which clears its
   * deadline: at initialize, or at a successful login on a connection that
   * authenticates over ACP.
   */
  handshakeComplete?: () => void
  /**
   * Called by the agent once a logout ended a login: the socket is in its
   * handshake again, under a fresh deadline and the listener's budget.
   */
  handshakeRestart?: () => void
}

/**
 * Only an operator reads the activity feed and owns read state, since a guest
 * learns nothing about the rest of the Agent, and only a guest authenticates
 * over ACP rather than at its upgrade.
 */
type AcpConnectionRole =
  | {
      role: "operator"
      activityFeed: ActivityFeed
      readState: ReadState
      authentication?: never
    }
  | {
      role: "guest"
      authentication: ConnectionAuthentication
      activityFeed?: never
      readState?: never
    }

/**
 * One connection's context as its listener builds it, before the socket the
 * service accepts exists, typed by its role.
 */
export type AcpListenerContext = AcpConnectionBase & AcpConnectionRole

/** One connection's context, with what only its socket can do. */
export type AcpConnectionContext = AcpListenerContext & {
  /**
   * Called by the agent once one of its Sessions left a member behind: the
   * socket closes as a reader that fell behind (4409), which its client
   * reconnects on and resumes each Session it holds.
   */
  fellBehind: () => void
}

/**
 * How a connection that authenticates over ACP proves who it acts as. It
 * reaches nothing, and learns nothing about the deployment, until a credential
 * yields its member; the connection closes when that credential lapses.
 */
export type ConnectionAuthentication = {
  /** What `initialize` offers to authenticate with. */
  authMethods: readonly AuthMethod[]
  /** The AOS extensions this connection is served. */
  extensions: HgwExtensions
  /** Redeems one credential; `false` means it is not usable. */
  authenticate(token: string): Promise<boolean>
  /**
   * Ends the redeemed credential, and any login still verifying: the
   * connection stays open, and a gated request needs a new login. `true` when
   * it ended a redeemed credential.
   */
  logout(): boolean
  /** Who the credential acts as, and its stack; absent before it is redeemed. */
  member(): Omit<Member, "connection"> | undefined
  /** Whether a redeemed credential still holds, before its close arrives. */
  live(): boolean
  /**
   * Whether a redeemed credential has lapsed: from then on no frame passes
   * either way, and the connection closes.
   */
  lapsed(): boolean
  /** Schedules the close the credential's lapse owes, returning its canceller. */
  expire(close: () => void): () => void
}

/** Builds the per-connection ACP v2 agent app. Implemented in `agent.ts`. */
export type HgwAcpAgentFactory = (context: AcpConnectionContext) => AgentApp

/** Inputs every turn-event translation needs besides the event itself. */
export type TranslateContext = {
  turnId: string
  sequence: number
  /** A child's update sent while no turn of its parent carries it. */
  background?: true
  /** Stop was acknowledged for this turn and the provider has not settled. */
  stopping: boolean
  /** The clock a state update stamps itself with; the system clock by default. */
  now?: () => number
  /** The runtime's `ServerRuntimeTranslation.steerAck`. */
  steerAck?: ServerRuntimeTranslation["steerAck"]
}

/**
 * State the turn-event reducer carries between events of one turn: the
 * assistant message the adapter last named, the message each tool call sits
 * in, the arguments text streamed so far per open tool call, the tool call
 * each announced terminal belongs to. Every id is the adapter's; the reducer
 * mints none. Starts as
 * `initialTranslateState`.
 */
export type TranslateState = {
  messageId: string | undefined
  /** toolCallId → the message the adapter started it in. */
  toolMessages: Readonly<Record<string, string>>
  toolArgsText: Readonly<Record<string, string>>
  /** terminalId → toolCallId, for every terminal the segment announced. */
  terminals: Readonly<Record<string, string>>
  /**
   * Acknowledgements a from-start replay drops because authoritative history
   * already carried those corrections.
   */
  replayedCorrections: number
}
export const initialTranslateState: TranslateState = {
  messageId: undefined,
  toolMessages: {},
  toolArgsText: {},
  terminals: {},
  replayedCorrections: 0,
}

export type { Built }

/**
 * One thing to send after translating a turn event. Session-scoped updates and
 * notifications omit `sessionId`; the attachment adds it when sending.
 */
export type AcpOutbound =
  | { kind: "update"; update: Built<SessionUpdate> }
  | {
      kind: "steer-accepted"
      turnId: string
      requestId: string
      text: string
      delivery: "steered" | "queued"
    }
  /** A waiting prompt entered the conversation at this point of the turn. */
  | {
      kind: "prompt-inserted"
      turnId: string
      messageId: string
      content: readonly PromptPart[]
    }
  | { kind: "composer-prefill"; turnId: string; text: string }
  /**
   * The Session now runs `modelId`. ACP restates the whole option set, which
   * only the attachment can read, so it sends the `config_option_update`.
   */
  | { kind: "model-changed"; modelId: string }
  | {
      kind: "request-permission"
      requestId: string
      request: WithoutSession<RequestPermissionRequest>
    }
  | {
      kind: "elicitation"
      requestId: string
      request: WithoutSession<CreateElicitationRequest>
    }

/** `Omit` that distributes over a union so mode-specific fields stay typed. */
type WithoutSession<T> = T extends unknown ? Omit<T, "sessionId"> : never

/**
 * Per-connection read-state service. The browser reports exposure through
 * `_hgw/session/focus`; this service arms the watermark, re-acks activity in
 * the focused Session with a floor and debounce, and swallows failures.
 * Implemented in `read-state.ts`.
 */
export interface ReadState {
  focus(agentId: string, sessionId: string): void
  /**
   * The operator marks the Session unread. Focused here, it stays unread
   * until focus moves to another Session or to none and back, or `reexpose`.
   */
  keepUnread(agentId: string, sessionId: string): void
  /**
   * The operator engaged with the Session it kept unread — a send, a steer,
   * or an explicit read — or the runtime refused the unread write, so a fresh
   * exposure starts.
   */
  reexpose(agentId: string, sessionId: string): void
  blur(): void
  onExecution(event: ExecutionEvent): void
  close(): void
}

/**
 * The workspace's activity, hydrated from coordinator snapshots and the
 * session list for each connection that opens it. Implemented in
 * `activity-feed.ts`.
 */
export interface ActivityFeed {
  /** Shows `listener` what needs a badge now, then each change, until the stop. */
  open(listener: (activity: Activity) => void): () => void
}

// ---------------------------------------------------------------------------
// Translator signatures shared by `translate/*` (implementers) and `agent.ts`
// (consumer). Each translator module exports a function that `satisfies` one
// of these types under the name given in the comment.
// ---------------------------------------------------------------------------

/** `translate/turn-events.ts` → `translateTurnEvent` (pure reducer) */
export type TranslateChildUpdate = (
  event: TurnEventOf<typeof TurnEventKind.ChildSessionUpdated>,
  context: TranslateContext
) => Built<SessionUpdate>

/** `translate/turn-events.ts` → `translateBackgroundTerminal` */
export type TranslateBackgroundTerminal = (
  event: TurnEventOf<typeof TurnEventKind.TerminalOutput>,
  context: TranslateContext
) => Built<SessionUpdate>[]

export type TranslateTurnEvent = (
  state: TranslateState,
  event: TurnEvent,
  context: TranslateContext
) => { state: TranslateState; outbound: AcpOutbound[] }

/**
 * `translate/history.ts` → `translateHistory`. A replay sends the same outbound
 * kinds a run segment does, so a stored artifact reaches the browser as the
 * same `resource_link` chunk the live one did.
 */
export type TranslateHistory = (
  history: SessionHistoryResponse
) => AcpOutbound[]

/** `translate/requests.ts` → `pendingRequestToOutbound` */
export type PendingRequestToOutbound = (
  request: PendingRequest
) => Extract<AcpOutbound, { kind: "request-permission" | "elicitation" }>

/** `translate/requests.ts` → `replyFromPermission` */
export type ReplyFromPermission = (
  request: PendingRequest,
  response: RequestPermissionResponse
) => RequestReply

/** `translate/requests.ts` → `replyFromElicitation` */
export type ReplyFromElicitation = (
  request: PendingRequest,
  response: CreateElicitationResponse
) => RequestReply

/** `config-options.ts` → `configOptionsOf` */
export type ConfigOptionsOf = (
  models: SessionModelsResponse
) => SessionConfigOption[]

/**
 * `config-options.ts` → `configWriteOf`; `undefined` means a value no option
 * could take. A `setting` write names an id `offers` has yet to check.
 */
export type ConfigWriteOf = (
  configId: string,
  value: unknown
) =>
  | { selectedId: string }
  | { effortId: string }
  | { setting: { configId: string; value: string | boolean } }
  | undefined

/**
 * All translators, injected into the agent so listeners and tests stay
 * decoupled.
 */
export type Translators = {
  translateTurnEvent: TranslateTurnEvent
  /** A child Session's report, as the `subagent_update` its parent carries. */
  translateChildUpdate: TranslateChildUpdate
  /** A terminal still running after its turn, as its terminal updates. */
  translateBackgroundTerminal: TranslateBackgroundTerminal
  translateHistory: TranslateHistory
  pendingRequestToOutbound: PendingRequestToOutbound
  replyFromPermission: ReplyFromPermission
  replyFromElicitation: ReplyFromElicitation
  configOptionsOf: ConfigOptionsOf
  configWriteOf: ConfigWriteOf
}
