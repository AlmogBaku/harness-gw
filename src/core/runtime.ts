import type {
  ChildTurnEvent,
  ExecutionEvent,
  PendingRequest,
  PromptTurnInput,
  RequestReply,
  TerminalTurnEvent,
  TurnEvent,
  TurnInput,
} from "./events"
import type {
  AgentCatalogResponse,
  AgentUpdatePatch,
  AgentUpdateResponse,
  RuntimeInfo,
  Session,
  SessionCatalogResponse,
  SessionHistoryResponse,
  SessionAttachmentStageRequest,
  SessionAttachmentStageResponse,
  SessionModelUpdateRequest,
} from "../../protocol"
import type {
  CallToolResult,
  McpAppModelContextRequest,
  McpAppView,
  ReadResourceResult,
} from "../../protocol/mcp-apps"
import type { PublicFailure } from "./failures"
import type { ProviderSessionId, SessionId } from "./ids"
import type { ServerLink } from "./link"
import type { SessionNotice } from "./member"

export type SessionScope = {
  agentId: string
  /** Provider-resolved Session identity; never supplied by the browser. */
  providerSessionId: ProviderSessionId
  /** Opaque public Session identity supplied by the browser. */
  sessionId: SessionId
}

/** What the coordinator knows of a Session that its runtime cannot see. */
export type SessionUse = {
  /** Someone is on the Session, or the coordinator frees it itself. */
  inUse(scope: Pick<SessionScope, "agentId" | "providerSessionId">): boolean
  /** Tells everyone on the Session it is gone, when `cause` says it is. */
  endIfGone(scope: SessionScope, cause: unknown): boolean
}

/** Exactly one Session field a write changes, as the wire request carries it. */
export type SessionPatch =
  | { title: string }
  | { archived: boolean }
  | { pinned: boolean }
  | { unread: boolean }

export type ServerTurnHandle = {
  events: AsyncIterable<TurnEvent>
  /** Resolves only when the provider segment is terminal. */
  settled: Promise<void>
  /** Idempotently requests Stop or rechecks an already-stopping native turn. */
  stop(): Promise<"stopping" | "idle">
  /**
   * Stops the work of one child Session this turn spawned, which the child's
   * own stream confirms, and leaves the turn running. Present only where the
   * runtime stops a child alone, and asked only of a child it reported
   * `cancellable`.
   */
  stopChild?(childSessionId: string): Promise<void>
  steer?(
    request: Readonly<{ requestId: string; text: string }>
  ): Promise<"steered" | "queued">
  /**
   * Where this segment stopped reading the provider stream, or `undefined` when
   * it has no comparable position: recovery then starts without one instead of
   * naming an epoch no provider can match.
   */
  recoveryPosition(): string | undefined
  /**
   * The prompt's storage receipt: resolves with the message id the provider
   * stored the prompt under, at once when the start's own answer named it, and
   * stays pending while the provider has not proven it stored, and rejects with
   * a `ServerTurnEndedError` once the turn ends unproven, marked `unstored`
   * only when the adapter knows the provider stored nothing. Absent when the turn
   * stores no prompt of its own, such as an answer to a request.
   */
  stored?: Promise<string>
  /**
   * The attachments a rewind re-sent to the runtime from the message it
   * replaces, which no block of the prompt carries, in the order the new
   * message stores them: the prompt's echo shows them after its own blocks.
   * Known when the start answers. Absent, as empty, for a turn that re-sent
   * none.
   */
  resentAttachments?: readonly ServerResentAttachment[]
  /**
   * Present when the provider's turn runs on through its waits, as a turn
   * blocked on its own question does: once it pauses on a request, `events`
   * read again continue it. An answer continues it through `start`; a wait
   * that ends without one continues through this.
   */
  wait?: {
    /** The paused turn continues as `turnId`, no answer given. */
    continue(turnId: string): void
    /** Calls `listener` once the provider ends the wait without an answer. */
    onResumed(listener: () => void): void
  }
}

/**
 * One attachment a rewind re-sent, named as the new message's history shows
 * it: an image as the Artifact it replays as (`ArtifactDescriptor`'s `id`,
 * `filename` and `mimeType`), a file by its stored name and content type
 * (`SessionMessage.attachments`).
 */
export type ServerResentAttachment =
  | { type: "image"; artifactId: string; filename: string; mimeType?: string }
  | { type: "file"; name: string; contentType?: string }

/** A message the runtime took while other work runs, and has not begun on. */
export type WaitingPrompt = {
  /** The runtime's own id for the waiting message. */
  id: string
  text: string
  /** The runtime can take this one back. */
  withdrawable?: true
  /** The runtime can hand this one to the running work as it stands. */
  steerable?: true
}

/**
 * A prompt the runtime took during a turn, to run or join as it does itself.
 * Its insertion is a `PromptInserted` event of the turn that took it in.
 */
export type HandedPrompt = {
  id: string
  /**
   * Resolves with the message id the runtime stored the prompt under once it
   * entered the conversation, and rejects with a `ServerTurnEndedError` marked
   * `unstored` once it never will.
   */
  inserted: Promise<string>
}

/**
 * The runtime's own handling of a prompt sent while the Session works: it may
 * queue it, join it with others, or steer with it. The gateway relays and
 * never holds, orders, or resends one. What a runtime cannot do is absent.
 */
export type ServerPromptQueue = {
  /** Hands the prompt over; settles once the runtime took it. */
  send(
    scope: SessionScope,
    input: PromptTurnInput,
    attachments?: ServerAttachmentStage,
    signal?: AbortSignal
  ): Promise<HandedPrompt>
  /** Takes one waiting message back; `inserted` when it had already entered. */
  withdraw?(scope: SessionScope, id: string): Promise<"withdrawn" | "inserted">
  /** Takes back every message waiting now, whoever sent it. */
  withdrawAll?(scope: SessionScope): Promise<void>
  /** Hands one waiting message to the running work. */
  steer?(scope: SessionScope, id: string): Promise<void>
  /** Reports the whole waiting list at once, and again on every change. */
  watch(
    scope: SessionScope,
    listener: (waiting: readonly WaitingPrompt[]) => void
  ): () => void
}

export type RecoveryRequest = {
  sessionId: string
  turnId: string
  position?: string
}

export type ServerTurnEngine = {
  /** Absent where the runtime takes no prompt while the Session works. */
  queue?: ServerPromptQueue
  /**
   * Admits a turn. `signal` aborts once the coordinator gives up, and the
   * turn is then uncertain: the provider may have admitted it.
   */
  start(
    scope: SessionScope,
    input: TurnInput,
    /** One-shot server-owned content staged for this native admission. */
    attachments?: ServerAttachmentStage,
    signal?: AbortSignal
  ): Promise<ServerTurnHandle>
  /**
   * Reattaches to a turn this process already admitted, or asks how an
   * uncertain one stands: a handle confirms the turn running, and its stream
   * reports how the turn ends. `signal` aborts once the coordinator gives up.
   */
  recover(
    scope: SessionScope,
    request: RecoveryRequest,
    signal?: AbortSignal
  ): Promise<ServerTurnHandle>
  /**
   * Reconstructs provider-authoritative execution state after process loss, or
   * adopts a turn the runtime started by itself. A repeated call refreshes an
   * existing waiting execution; `undefined` authoritatively clears that
   * recovered wait. A turn this adapter admitted, including one still settling,
   * is never discovered: the coordinator already owns it. `signal` aborts once
   * the coordinator gives up.
   */
  discover?(
    scope: SessionScope,
    turnId: string,
    signal?: AbortSignal
  ): Promise<
    | {
        handle: ServerTurnHandle
        state: "running" | "waiting-for-input"
        requests?: PendingRequest[]
        /** The handle's events begin at the native turn's first event. */
        fromStart?: boolean
        /**
         * Epoch ms the native turn began. With `fromStart`, a reload cuts its
         * history page there; without it, that reload can only be reset.
         */
        startedAt?: number
      }
    | undefined
  >
  /**
   * Answers a request a child asked while no turn of its parent ran
   * (`ServerTurnListener.onChildRequest`), as a turn's own requests are
   * answered by the turn that continues it.
   */
  respondChild?(scope: SessionScope, reply: RequestReply): Promise<void>
  /**
   * Stops one child's work while no turn of its parent runs, as
   * `ServerTurnHandle.stopChild` does within one.
   */
  stopChild?(scope: SessionScope, childSessionId: string): Promise<void>
  /**
   * Stops the process of one terminal a turn of the Session started, during
   * that turn or after it, which the terminal's `exit` confirms. A terminal
   * it does not hold, or whose process already ended, is left as it is.
   * Present only where the runtime stops a process alone.
   */
  stopTerminal?(scope: SessionScope, terminalId: string): Promise<void>
  /**
   * Reads how each terminal the Session's turns left running stands now, and
   * reports each to the Session's listeners (`ServerTurnListener.onTerminal`)
   * before it settles: one still running as its current update, one that
   * ended with its `exit`. Settles at once for a Session with none, and never
   * rejects: one it cannot read is reported as last known.
   */
  readTerminals?(scope: SessionScope): Promise<void>
  /**
   * Subscribes to one Session's turns that this adapter did not start: a
   * subagent result, a loop tick, a heartbeat, cron, or another native client.
   * Rules:
   * - `onTurn` fires when such a turn starts, and whenever it
   *   (re)subscribes, at setup or after a reconnect or rebind, while one is
   *   running;
   * - it stays silent for the adapter's own turns; a foreign turn that starts
   *   during one is found by the `discover` that follows every turn's end;
   * - it fires at most once per native turn, however often the runtime
   *   announces it;
   * - `onNotice` reports each status the runtime announces about the Session,
   *   during any turn or none, the adapter's own included; live only;
   * - setup may be asynchronous: the adapter owns reconnect retries and reports
   *   failures through `onError`, never by throwing.
   * The returned stop function may be called more than once and ends retries.
   */
  subscribeTurns?(scope: SessionScope, listener: ServerTurnListener): () => void
}

export type ServerTurnListener = {
  onTurn(): void
  onError(cause: unknown): void
  onNotice?(notice: SessionNotice): void
  /**
   * A child Session one of the Session's turns spawned, still at work after
   * that turn ended: its reports and its own events, with `turnId` naming the
   * turn that spawned it. As within a turn, a child is announced before
   * anything of its own, and never under another Session's id. As the turn
   * ends, each child that outlives it is reported first with its state, so the
   * Session knows what it still follows.
   */
  onChild?(turnId: string, event: ChildTurnEvent): void
  /** A request such a child asks, with `childSessionId` set. */
  onChildRequest?(turnId: string, request: PendingRequest): void
  /** A child's request ended, answered or not. */
  onChildRequestEnded?(requestId: string): void
  /**
   * A terminal one of the Session's turns started, still running after that
   * turn ended: its output and its exit, with `turnId` naming the turn. As
   * the turn ends, each terminal that outlives it is reported first with its
   * command, so the Session knows what it follows; while someone listens,
   * one reported ends with its `exit` before it is reported no more.
   */
  onTerminal?(turnId: string, event: TerminalTurnEvent): void
}

export type RuntimeInstance = {
  id: string
  runtime: ServerRuntime
  sessions: import("./session-coordinator").SessionCoordinator
  close(): Promise<void>
}

export class ServerTurnConflictError extends Error {
  constructor() {
    super("An AOS turn is already active for this Session")
    this.name = "ServerTurnConflictError"
  }
}

/** An answer to a request that is not open: answered already, or never asked. */
export class ServerRequestStaleError extends Error {
  constructor() {
    super("The request is no longer open")
    this.name = "ServerRequestStaleError"
  }
}

/** A start that went unanswered: the provider may have admitted its turn. */
export class ServerTurnUncertainError extends Error {
  constructor() {
    super("The AOS turn may have started")
    this.name = "ServerTurnUncertainError"
  }
}

/**
 * A prompt's turn ended before its provider proved it stored the prompt, so
 * `stored` never resolves: it was `stopped`, it `failed` with the turn's own
 * `code`, or it `ended` otherwise.
 */
export class ServerTurnEndedError extends Error {
  /** The adapter knows the provider stored nothing of the prompt. */
  readonly unstored: boolean

  constructor(
    readonly ending: "stopped" | "failed" | "ended",
    readonly code?: string,
    { unstored = false }: { unstored?: boolean } = {}
  ) {
    super("The AOS turn ended before its prompt was stored")
    this.name = "ServerTurnEndedError"
    this.unstored = unstored
  }
}

export class ServerTurnCapacityError extends Error {
  constructor() {
    super("AOS execution capacity exceeded")
    this.name = "ServerTurnCapacityError"
  }
}

export class ServerTurnSteerUnavailableError extends Error {
  constructor() {
    super("Active-turn steering is unavailable")
    this.name = "ServerTurnSteerUnavailableError"
  }
}

/** The runtime cannot do this to a prompt it holds. */
export class ServerPromptQueueUnsupportedError extends Error {
  constructor() {
    super("The runtime cannot change a waiting prompt this way")
    this.name = "ServerPromptQueueUnsupportedError"
  }
}

export class ServerTurnSteerUncertainError extends Error {
  constructor() {
    super("The steering request may have been accepted")
    this.name = "ServerTurnSteerUncertainError"
  }
}

/** Signals that Stop failed before native dispatch and may be attempted again. */
export class ServerTurnStopNotDispatchedError extends Error {
  constructor(readonly failure: unknown) {
    super("Stop was not dispatched")
    this.name = "ServerTurnStopNotDispatchedError"
  }
}

export class ServerSessionNotFoundError extends Error {
  constructor() {
    super("Session not found")
    this.name = "ServerSessionNotFoundError"
  }
}

/** A write to an Agent field this runtime has no native place to store. */
export class ServerAgentUpdateUnsupportedError extends Error {
  constructor() {
    super("This runtime cannot store that Agent field")
    this.name = "ServerAgentUpdateUnsupportedError"
  }
}

export type ServerAttachmentStage = {
  public: Readonly<SessionAttachmentStageResponse["attachments"]>
  appendTo(text: string): string | Promise<string>
  /**
   * The artifact id each `public` attachment reads as once the turn is
   * history, in the same order, where the provider derives one. Known once
   * `appendTo` settled.
   */
  artifactIds?(): readonly (string | undefined)[]
  cleanup(): Promise<void>
}

export type ServerAttachmentStages = {
  create(
    agentId: string,
    sessionId: string,
    stage: ServerAttachmentStage,
    sizeBytes?: number
  ): string | undefined
  take(
    agentId: string,
    sessionId: string,
    stageId: string
  ): ServerAttachmentStage | undefined
}

/**
 * Native semantics the ACP layer reads instead of assuming one provider's. An
 * absent field is the neutral reading: an exposure acknowledges only an unread
 * row, activity re-lights nothing, and every steer acknowledgement is announced.
 */
export type ServerRuntimeTranslation = {
  /**
   * Present means the read watermark moves only on a write, so every exposure
   * acknowledges, even a row that already reads read. Its contents are the
   * kinds that re-light a focused Session, so `[]` differs from leaving it out.
   */
  relighting?: readonly ExecutionEvent["kind"][]
  /**
   * `in-history`: a resumed turn delivers acknowledgements again for
   * corrections its history already carries.
   */
  steerAck?: "in-history"
}

/** Provider-neutral operations consumed by normalized HTTP and event routes. */
export interface ServerRuntime {
  readonly turns: ServerTurnEngine
  readonly translation?: ServerRuntimeTranslation
  resolveInvitedSession(
    agentId: string,
    ref: string,
    create?: { firstTurnInstruction?: string }
  ): Promise<
    { providerSessionId: ProviderSessionId; created: boolean } | undefined
  >
  resolveProviderSessionId(
    agentId: string,
    publicSessionId: string
  ): ProviderSessionId | undefined
  publicError(cause: unknown): PublicFailure | undefined
  /** Whether the native link is up; readings retry once it turns ready. */
  readonly link: ServerLink
  runtimeInfo(): Promise<RuntimeInfo>
  listAgents(): Promise<AgentCatalogResponse>
  /**
   * The folder the Agent's Sessions run in, as an absolute path, or
   * `undefined` when the runtime names none. A read of its own, because
   * `listAgents` also serves runtime info, creation and updates.
   */
  agentFolder(agentId: string): Promise<string | undefined>
  /**
   * Writes the patch's fields in one native write, refusing a stale
   * `observedRevision`. A field the runtime cannot store throws
   * `ServerAgentUpdateUnsupportedError`.
   */
  updateAgent(
    agentId: string,
    patch: AgentUpdatePatch,
    observedRevision: string
  ): Promise<AgentUpdateResponse>
  listAllSessions(
    limit: number,
    offset: number
  ): Promise<SessionCatalogResponse>
  listSessions(
    agentId: string,
    limit: number,
    offset: number
  ): Promise<SessionCatalogResponse>
  /**
   * At most one page of the Sessions a query matches, across every Agent or
   * the one named, newest first. Absent when the runtime has no search of its
   * own; the catalog then matches titles over the listed window.
   */
  searchSessions?(
    agentId: string | undefined,
    query: string
  ): Promise<SessionCatalogResponse>
  /**
   * One chronological page of history, paged backwards: `offset` counts from
   * the newest message and `nextOffset` starts the next older page. A page
   * short of the start begins at its first user message, so no turn splits;
   * one that reached the start, or holds no user message, stays whole. Only
   * `offset === 0` carries the plan and a restored failed turn, and
   * `truncated` marks older history the adapter cannot reach.
   */
  history(
    agentId: string,
    providerSessionId: ProviderSessionId,
    limit: number,
    offset: number
  ): Promise<SessionHistoryResponse>
  /**
   * The whole transcript of a child Session a turn of `providerSessionId`
   * spawned, as one page: a child's transcript is never paged. Absent when the
   * runtime keeps none it can read.
   */
  childHistory?(
    agentId: string,
    providerSessionId: ProviderSessionId,
    childSessionId: string
  ): Promise<SessionHistoryResponse>
  getSession(
    agentId: string,
    providerSessionId: ProviderSessionId
  ): Promise<Session>
  createSession(agentId: string, title?: string): Promise<unknown>
  /**
   * Forks a Session into a new one holding its conversation so far, and
   * leaves the original as it is; answered as `createSession` answers. Absent
   * when the runtime cannot fork.
   */
  forkSession?(
    agentId: string,
    providerSessionId: ProviderSessionId
  ): Promise<unknown>
  updateSession(
    agentId: string,
    providerSessionId: ProviderSessionId,
    patch: SessionPatch
  ): Promise<void>
  deleteSession(
    agentId: string,
    providerSessionId: ProviderSessionId
  ): Promise<void>
  /**
   * Frees a Session this gateway created and never prompted, which nothing
   * holds any more, so no list shows it again: the runtime closes or deletes
   * it, as it keeps such a Session. Answers whether it did; a Session the
   * runtime finds holding a message or running a turn is kept as it is.
   * Absent where the runtime keeps every Session it creates.
   */
  discardSession?(
    agentId: string,
    providerSessionId: ProviderSessionId
  ): Promise<boolean>
  /**
   * Hands the runtime what the coordinator knows of its Sessions, once, before
   * any request. A runtime that frees leftover Sessions by itself leaves every
   * one in use, and reports one it freed while someone joined it. Absent where
   * the runtime frees none by itself.
   */
  watchSessionUse?(use: SessionUse): void
  workspaceCapabilities(
    agentId: string,
    publicSessionId: string
  ): Promise<unknown>
  /**
   * A Session's readings are read by the Session the provider knows: an
   * invited Session's own `sessionId` is its invitation's reference.
   */
  models(
    agentId: string,
    providerSessionId: ProviderSessionId
  ): Promise<unknown>
  /**
   * Updates the model, its reasoning effort, or both in one write, or one of
   * the `settings` that `models` reports. A provider may resolve the request
   * to a different model, so the response carries the Session's model state
   * the write actually settled on.
   */
  updateModel(
    agentId: string,
    providerSessionId: ProviderSessionId,
    patch: SessionModelUpdateRequest
  ): Promise<unknown>
  context(
    agentId: string,
    providerSessionId: ProviderSessionId
  ): Promise<unknown>
  /**
   * Payload-less wake when the provider's Session catalog changed (Hermes
   * `sessions.changed`). Absent when the provider has no such signal.
   */
  subscribeCatalogChanges?(listener: () => void): Promise<() => void>
  stageAttachments(
    agentId: string,
    publicSessionId: string,
    attachments: SessionAttachmentStageRequest["attachments"]
  ): Promise<ServerAttachmentStage>
  /**
   * One Artifact this Session published. `fileId` is `artifactFileId` of the
   * native path it was read from, where there is one; the path itself never
   * leaves the adapter.
   */
  artifact(
    agentId: string,
    publicSessionId: string,
    artifactId: string
  ): Promise<{
    bytes: Uint8Array
    mimeType?: string
    filename: string
    fileId?: string
  }>
  transcribe(
    agentId: string,
    bytes: Uint8Array,
    mimeType: string,
    signal?: AbortSignal
  ): Promise<string>
  speak(
    agentId: string,
    text: string,
    signal?: AbortSignal
  ): Promise<{ bytes: Uint8Array; mimeType: string }>
  /**
   * MCP Apps hosting. Absent when the runtime cannot resolve a tool's UI
   * resource; every call is keyed by the tool call that opened the view, so
   * the browser never names a server, tool, or resource URI to open one.
   */
  mcpApps?: ServerMcpApps
  /**
   * Reads the files an MCP App's tool call names, for the file route. Absent
   * when the runtime cannot read files, so `open` offers no addresses.
   */
  readFile?: ServerFileReader
}

/**
 * The file route's two steps. Core judges the folder rules on the path as
 * written, then on the real path, on every request, before a byte is read.
 */
export type ServerFileReader = {
  /**
   * The real path a read of `path` opens, every link followed, or `undefined`
   * when the runtime cannot say, which refuses the read; a throw means the
   * runtime did not answer. Absent when the runtime enforces its own roots:
   * guests then get no files, and for operators the rules judge `path` alone.
   */
  realPath?(
    scope: SessionScope,
    path: string,
    signal: AbortSignal
  ): Promise<string | undefined>
  /**
   * Streams the file at `path`, asking for `Accept-Encoding: identity` so the
   * headers describe the bytes sent; `range` is one `bytes=` range. Only a
   * 200, 206, or 416 reaches the client, with a 200's or 206's body and its
   * `Content-Length`, `Content-Range`, and `Accept-Ranges`, and a type the
   * route narrows. A 403 or 404 refuses; any other answer or a throw is
   * unavailable.
   */
  read(
    scope: SessionScope,
    path: string,
    options: { range?: string; signal: AbortSignal }
  ): Promise<Response>
}

/** A stored MCP tool call: its server, its tool, and its whole input. */
export type McpToolCall = {
  server: string
  tool: string
  input: Record<string, unknown>
}

/** A tool call of a running turn, before the runtime has stored it. */
export type LiveMcpToolCall = {
  toolCallId: string
  toolName: string
  input?: Record<string, unknown>
  result?: CallToolResult
}

/**
 * A view's `domain` the gateway verified as its own server's stable origin.
 * The only mint point is `judgedDomain` (`src/mcp-apps/policy.ts`), the one
 * check of a declared domain against the URL the gateway dials.
 */
export type VerifiedDomain = string & { readonly __brand: "VerifiedDomain" }

/** A view as a runtime answers it: the wire's, with only a verified `domain`. */
export type ServerMcpAppView = Omit<McpAppView, "domain"> & {
  domain?: VerifiedDomain
}

/** MCP Apps operations, each scoped to one Session's tool call. */
export type ServerMcpApps = {
  /**
   * Hears a flagged call of this Session's own run as it streams, so a host
   * that reads calls from stored history opens the view before the turn is
   * stored. A host that holds its views natively leaves it out.
   */
  observe?(scope: SessionScope, call: LiveMcpToolCall): void
  /** Whether the call's tool declares a view (`_meta.ui.resourceUri`). */
  describe(
    scope: SessionScope,
    call: { toolCallId: string; toolName: string; result?: unknown }
  ): Promise<boolean>
  /**
   * The call's view. It carries `domain` only where the gateway dialed the
   * view's server itself and found the domain that server's stable origin.
   */
  open(
    scope: SessionScope,
    toolCallId: string,
    signal?: AbortSignal
  ): Promise<ServerMcpAppView>
  /**
   * The call as the runtime stored it, its native name split into server and
   * tool once the server list has loaded, so it works right after a restart.
   * `undefined` for a call this Session lacks or a name no server matches.
   * The input is the call's own, never a shortened copy, and stays in the
   * gateway. Absent when the runtime cannot look calls up, so no files.
   */
  toolCall?(
    scope: SessionScope,
    toolCallId: string,
    signal?: AbortSignal
  ): Promise<McpToolCall | undefined>
  /** A view's `tools/call`, limited to its own server's app-visible tools. */
  callTool(
    scope: SessionScope,
    toolCallId: string,
    name: string,
    args: Record<string, unknown>
  ): Promise<CallToolResult>
  /** A view's `resources/read` on its own server. */
  readResource(
    scope: SessionScope,
    toolCallId: string,
    uri: string
  ): Promise<ReadResourceResult>
  /**
   * A view's `ui/update-model-context`: replaces what the call's view gave the
   * model before, for the model to read once, in the Session's next turn, out
   * of its visible transcript. Absent, or failing as `McpAppUnsupportedError`,
   * where the runtime has nowhere to put it out of sight.
   */
  updateModelContext?(
    scope: SessionScope,
    toolCallId: string,
    context: McpAppModelContextRequest
  ): Promise<void>
  /**
   * The App view `uri` names on the server this Session's Agent names
   * `server` (`aos-ui` also matching `aos_ui`), read without a tool call and
   * verified as `open` verifies a call's: the view a published Artifact opens
   * in. Absent when the runtime reaches views only through a call.
   */
  serverView?(
    scope: SessionScope,
    server: string,
    uri: string,
    signal?: AbortSignal
  ): Promise<ServerMcpAppView>
  /**
   * One `ui://` resource of that same server, read without a tool call and as
   * the server answered it: the reads of the view `serverView` opened, which
   * need not be App views themselves. Present exactly where `serverView` is.
   */
  serverResource?(
    scope: SessionScope,
    server: string,
    uri: string,
    signal?: AbortSignal
  ): Promise<ReadResourceResult>
  /**
   * A view's read of its own file address, which the route has matched to the
   * view's subject, forwarded as `resources/read` to the server that owns the
   * view: the call's own, or the server this Session's Agent names `server`,
   * the viewer of a published Artifact. The file route judges the address's
   * token when that server reads it. It answers up to `MAX_MCP_APP_FILE_BYTES`
   * of content, stops when `signal` aborts, and fails as `McpAppFileError`
   * with its reason. Absent where the runtime cannot forward one, as
   * OpenClaw's native relay cannot.
   */
  fileResource?(
    scope: SessionScope,
    owner: { toolCallId: string } | { server: string },
    uri: string,
    signal?: AbortSignal
  ): Promise<ReadResourceResult>
  /**
   * Frees the running calls `observe` kept for this Session, once the gateway
   * deleted it or a recover found it gone.
   */
  reportSessionGone?(
    agentId: string,
    providerSessionId: ProviderSessionId
  ): void
}
