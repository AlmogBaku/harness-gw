import type { SessionInfo } from "@agentclientprotocol/sdk/experimental/v2/unstable"

import {
  backoffDelay,
  defaultClock,
  type Clock,
  type Logger,
} from "../lifecycle"
import {
  HGW_METHODS,
  HgwWaitingNotificationSchema,
  type HgwSessionInfoMeta,
  type HgwWaitingPrompt,
} from "../protocol/acp"
import type {
  RuntimeInfo,
  SessionModelUpdateRequest,
  SessionModelUpdateResponse,
} from "../protocol"

import type {
  AgentUpdate,
  SessionActionCapabilities,
  SessionCreationOptions,
  SessionSearchResult,
} from "./workspace"
import type { HgwRemoteClient } from "./hgw-client"
import { createAcpComposerStore } from "./acp-workspace-client-composer"
import { createAcpSessionStore, rowOf } from "./acp-workspace-client-sessions"
import type { AcpConnection } from "./types"
import { SILENT_LOGGER } from "./connection"
import { callEach, loggedId } from "./log"

/**
 * The workspace surface over one ACP connection: Agent and Session ownership,
 * read state, focus, Todos, activity, and the composer's Session projection.
 * Bytes stay on REST, which the normalized client already owns.
 */

/**
 * A burst of native catalog changes costs one `session/list` page. Rows the
 * browser does not hold learn their `unread`, `status`, and title only from
 * a list, so an invalidation has to re-read one rather than patch a guess in.
 */
const CATALOG_RELIST_DEBOUNCE_MS = 300
/** One list for every Session with none, so a reader sees no change. */
const NONE_WAITING: readonly HgwWaitingPrompt[] = []
/** Backoff for a failing session list read. */
const RELIST_BACKOFF = { baseMs: 250, capMs: 5_000 } as const

/** One runtime-declared operation, as the UI asks about it. */
function offers(capability: RuntimeInfo["capabilities"]["sessionTitle"]) {
  return capability.status === "available"
}

/** What the workspace still reads over REST, delegated to the AOS client. */
type AcpRestClient = Pick<
  HgwRemoteClient,
  | "adoptSessionOwnership"
  | "readArtifact"
  | "runtimeInfo"
  | "speak"
  | "speakForAgent"
  | "stageAttachments"
  | "transcribe"
  | "transcribeForAgent"
>

export type AcpWorkspaceClientOptions = {
  connection: AcpConnection
  rest: AcpRestClient
  /** Ownership for a Session the row cache has not seen yet. */
  agentIdFor?: (sessionId: string) => string | undefined
  now?: () => number
  /** Runs the relist debounce and its retry backoff. */
  clock?: Clock
  /** Where background failures are logged; silent by default. */
  logger?: Logger
}

export function createAcpWorkspaceClient({
  connection,
  rest,
  agentIdFor,
  now,
  clock = defaultClock,
  logger: clientLog = SILENT_LOGGER,
}: AcpWorkspaceClientOptions) {
  const store = createAcpSessionStore({
    connection,
    logger: clientLog,
    ...(now ? { now } : {}),
  })
  const composer = createAcpComposerStore(connection)
  const revisions = new Map<string, string>()

  /** Sends the revision the catalog last reported and keeps the one returned. */
  async function updateAgent(agentId: string, patch: AgentUpdate) {
    const revision = revisions.get(agentId)
    if (!revision || revision === "unavailable")
      throw new Error("An Agent update requires a fresh catalog revision")
    const result = await connection.updateAgent({ agentId, ...patch, revision })
    revisions.set(agentId, result.agent.revision)
  }

  let sessionActions: Promise<SessionActionCapabilities> | undefined

  function adopt(sessionId: string, agentId: string) {
    try {
      rest.adoptSessionOwnership(sessionId, agentId)
    } catch {
      // The gateway's row is authoritative; REST ownership is only a byte route.
    }
  }

  function remember(
    sessionId: string,
    info: HgwSessionInfoMeta,
    updatedAt?: string | null
  ) {
    store.put(sessionId, info, updatedAt)
    adopt(sessionId, info.agentId)
  }

  function knownAgentOf(sessionId: string) {
    return store.agentIdOf(sessionId) ?? agentIdFor?.(sessionId)
  }

  function agentOf(sessionId: string) {
    const agentId = knownAgentOf(sessionId)
    if (!agentId) throw new Error("Session ownership is unknown")
    return agentId
  }

  async function catalog() {
    const response = await connection.listAgents()
    revisions.clear()
    for (const entry of response.agents)
      revisions.set(entry.summary.id, entry.revision)
    return response
  }

  /**
   * Lands Session entries the gateway sent in the row cache, one at a time,
   * and answers the ones it kept. An entry whose metadata this client cannot
   * read is left out with a warning; entries none of which can be read reject
   * as a whole, since that is a gateway this client does not understand.
   */
  function rememberRows(sessions: readonly SessionInfo[]) {
    const kept: SessionInfo[] = []
    let unreadable: unknown
    for (const session of sessions) {
      let row
      try {
        row = rowOf(session)
      } catch (error) {
        unreadable = error
        clientLog.warn(
          { id: loggedId(session, "sessionId") },
          "sessions.row_skipped"
        )
        continue
      }
      remember(row.sessionId, row.info, row.updatedAt)
      if (row.title) store.setTitle(row.sessionId, row.title)
      kept.push(session)
    }
    if (sessions.length > 0 && kept.length === 0) throw unreadable
    return kept
  }

  type SessionPage = Awaited<ReturnType<AcpConnection["listSessions"]>>
  const pageReads = new Map<string, Promise<SessionPage>>()
  let catalogScope: string | undefined

  /**
   * The one way a `session/list` page is read, by the thread list and the
   * workspace alike, so every page lands in the row cache once. A read already
   * in flight for the same page is shared rather than repeated.
   */
  function readSessionPage(
    meta: Parameters<AcpConnection["listSessions"]>[0],
    cursor?: string
  ) {
    const key = JSON.stringify([meta.agentId ?? null, cursor ?? null])
    const inFlight = pageReads.get(key)
    if (inFlight) return inFlight
    const read = connection
      .listSessions(meta, cursor)
      .then((page) => ({ ...page, sessions: rememberRows(page.sessions) }))
      .finally(() => pageReads.delete(key))
    pageReads.set(key, read)
    return read
  }

  async function listSessions(agentId?: string, cursor?: string) {
    const page = await readSessionPage(
      agentId === undefined ? {} : { agentId },
      cursor
    )
    return {
      sessions: store.rowsFor(page.sessions.map(({ sessionId }) => sessionId)),
      ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
    }
  }

  let relistTimer: unknown
  /** The newest relist's backoff; a newer relist or `dispose` ends it early. */
  let retry: { timer: unknown; wake: () => void } | undefined
  /** Rises with every relist, so an older one stops retrying. */
  let relists = 0
  let disposed = false
  const stale = (generation: number) => disposed || generation !== relists
  /** Told page one's Session ids each time a relist reads it. */
  const catalogListeners = new Set<(sessionIds: readonly string[]) => void>()

  function stopRetry() {
    if (!retry) return
    clock.clearTimeout(retry.timer)
    retry.wake()
    retry = undefined
  }

  function backOff(ms: number) {
    return new Promise<void>((wake) => {
      const timer = clock.setTimeout(() => {
        retry = undefined
        wake()
      }, ms)
      retry = { timer, wake }
    })
  }

  /**
   * Lists page one, retrying on backoff until it succeeds or is superseded by
   * a newer relist request. Used for the first load and for reconnect relists.
   */
  async function reliableListSessions() {
    stopRetry()
    const generation = ++relists
    let attempt = 0
    while (!stale(generation)) {
      let page
      try {
        page = await listSessions()
      } catch (err) {
        if (stale(generation)) return
        clientLog.warn({ err, attempt }, "sessions.relist_retry_failed")
        attempt += 1
        await backOff(backoffDelay(attempt, RELIST_BACKOFF))
        continue
      }
      const sessionIds = page.sessions.map(({ sessionId }) => sessionId)
      callEach(
        catalogListeners,
        clientLog,
        "sessions.catalog_listener.failed",
        sessionIds
      )
      return
    }
  }

  /**
   * Every page the thread list reads already lands in the row cache, a
   * reloaded deep link included, so a Session still missing costs one read of
   * page one, never a walk of every Agent's catalog.
   */
  async function readRows(sessionIds: readonly string[]) {
    if (sessionIds.some((sessionId) => !store.knows(sessionId)))
      await reliableListSessions()
  }

  /**
   * Re-reads page one once a burst of invalidations settles. A read still in
   * flight answers for the burst, so nothing here overlaps or retries.
   */
  function scheduleSessionRelist() {
    if (relistTimer !== undefined) clock.clearTimeout(relistTimer)
    relistTimer = clock.setTimeout(() => {
      relistTimer = undefined
      reliableListSessions().catch((err: unknown) =>
        clientLog.warn({ err }, "sessions.relist_failed")
      )
    }, CATALOG_RELIST_DEBOUNCE_MS)
  }

  const leaveCatalog = connection.subscribeNotification(
    HGW_METHODS.notify.catalogInvalidated,
    scheduleSessionRelist
  )

  const waiting = new Map<string, readonly HgwWaitingPrompt[]>()
  const waitingListeners = new Set<() => void>()
  const leaveWaiting = connection.subscribeNotification(
    HGW_METHODS.notify.waiting,
    (params) => {
      const listed = HgwWaitingNotificationSchema.parse(params)
      if (listed.waiting.length > 0)
        waiting.set(listed.sessionId, listed.waiting)
      else if (!waiting.delete(listed.sessionId)) return
      for (const listener of waitingListeners) listener()
    }
  )

  // After a reconnect the session list may have changed while the socket was
  // down: re-read page one as soon as the connection is ready again.
  let connectionEverReady = connection.status === "ready"
  let connectionCurrentlyReady = connectionEverReady
  const leaveStatus = connection.subscribeStatus((status) => {
    if (status === "ready") {
      // A reconnect: was ever ready and had an interruption. Its catch-up is
      // yet to come.
      if (connectionEverReady && !connectionCurrentlyReady) {
        store.startOver()
        scheduleSessionRelist()
      }
      connectionEverReady = true
      connectionCurrentlyReady = true
    } else {
      connectionCurrentlyReady = false
    }
  })

  /** Each held Session's hold count and what the last release lets go. */
  const holds = new Map<string, { count: number; release: () => void }>()

  /**
   * Holds a Session's status, Todos, row changes, and composer projection for
   * as long as something shows it. The stores fold what the Session streams,
   * so whatever replays it — the thread that binds it — fills them. Naming the
   * owning Agent lets a deep link resume before any list.
   */
  function subscribeSession(sessionId: string) {
    const held = holds.get(sessionId)
    if (held) held.count += 1
    else {
      const agentId = knownAgentOf(sessionId)
      const leaveRow = store.subscribe(sessionId, agentId)
      const leaveComposer = composer.subscribe(sessionId)
      holds.set(sessionId, {
        count: 1,
        release: () => {
          leaveRow()
          leaveComposer()
        },
      })
      if (agentId) adopt(sessionId, agentId)
    }
    let released = false
    return () => {
      if (released) return
      released = true
      const hold = holds.get(sessionId)
      if (!hold || --hold.count > 0) return
      holds.delete(sessionId)
      hold.release()
    }
  }

  const client = {
    // Agents
    async listAgents() {
      return (await catalog()).agents.map(({ summary }) => summary)
    },
    async refreshAgents() {
      return (await catalog()).agents.map(({ summary }) => summary)
    },
    async listAgentCatalog() {
      return (await catalog()).agents.map(
        ({
          summary,
          visibility,
          position,
          selectable,
          editable,
          avatarEditable,
          muteEditable,
          positionEditable,
          descriptionEditable,
          displayNameEditable,
          archived,
          archiveEditable,
        }) => ({
          summary,
          visibility,
          ...(position === undefined ? {} : { position }),
          selectable,
          editable,
          avatarEditable,
          muteEditable,
          positionEditable: positionEditable ?? false,
          descriptionEditable: descriptionEditable ?? false,
          displayNameEditable: displayNameEditable ?? false,
          ...(archived ? { archived } : {}),
          archiveEditable: archiveEditable ?? false,
        })
      )
    },
    updateAgent,
    subscribeAgentCatalog: (listener: () => void) =>
      connection.subscribeNotification(
        HGW_METHODS.notify.catalogInvalidated,
        () => listener()
      ),

    // Sessions
    listSessions,
    readSessionPage,
    scopeSessionCatalog(agentId: string) {
      catalogScope = agentId
    },
    /** The Agent the thread list pages History for, once one is selected. */
    sessionCatalogScope: () => catalogScope,
    /**
     * The Sessions the runtime matches to a query, across every Agent or the
     * one named. Each lands in the row cache as a listed one does.
     */
    async searchSessions(
      query: string,
      agentId?: string
    ): Promise<SessionSearchResult[]> {
      const { sessions } = await connection.searchSessions({
        query,
        ...(agentId === undefined ? {} : { agentId }),
      })
      const kept = rememberRows(sessions)
      const titles = new Map(
        kept.map(({ sessionId, title }) => [sessionId, title ?? ""])
      )
      return store
        .rowsFor(kept.map(({ sessionId }) => sessionId))
        .map(({ sessionId, agentId, updatedAt }) => ({
          sessionId,
          agentId,
          title: titles.get(sessionId) ?? "",
          updatedAt,
        }))
    },
    subscribeSessionCatalog(listener: (sessionIds: readonly string[]) => void) {
      catalogListeners.add(listener)
      return () => catalogListeners.delete(listener)
    },
    async getSessionMetadata(sessionIds: string[]) {
      await readRows(sessionIds)
      store.answer(sessionIds)
      return store.rowsFor(sessionIds)
    },
    subscribeSessionMetadata: store.subscribeMetadata,
    async createSession(agentId: string, options?: SessionCreationOptions) {
      const created = await connection.newSession({
        agentId,
        clientId: crypto.randomUUID(),
        ...(options?.title ? { title: options.title } : {}),
      })
      adopt(created.sessionId, agentId)
      return { sessionId: created.sessionId }
    },
    /**
     * Ends a Session nothing will use, as an abandoned draft's, stopping its
     * work; one the gateway no longer has resolves as closed. A hold on it
     * stays the holder's to release.
     */
    closeSession: (sessionId: string) => connection.closeSession(sessionId),
    subscribeSession,
    async markSessionRead(sessionId: string) {
      store.setUnread(sessionId, false)
      await connection.updateSession({ sessionId, unread: false })
    },
    /** The row leads the write, so a refused pin has to be taken back. */
    async setSessionPinned(sessionId: string, pinned: boolean) {
      const [previous] = store.rowsFor([sessionId])
      store.setPinned(sessionId, pinned)
      try {
        await connection.updateSession({ sessionId, pinned })
      } catch (reason) {
        store.setPinned(sessionId, previous?.pinned)
        throw reason
      }
    },
    /** As a pin does, the row leads the write and a refusal takes it back. */
    async markSessionUnread(sessionId: string) {
      const [previous] = store.rowsFor([sessionId])
      store.setUnread(sessionId, true)
      try {
        await connection.updateSession({ sessionId, unread: true })
      } catch (reason) {
        store.setUnread(sessionId, previous?.unread)
        throw reason
      }
    },
    /**
     * The runtime's own report, read once. A failed read is not an answer, so
     * it is not remembered.
     */
    sessionActionCapabilities() {
      sessionActions ??= rest
        .runtimeInfo()
        .then(({ capabilities }) => ({
          rename: offers(capabilities.sessionTitle),
          archive: offers(capabilities.sessionArchival),
          delete: offers(capabilities.sessionDeletion),
          pin: offers(capabilities.sessionPin),
          unread: offers(capabilities.sessionReadState),
        }))
        .catch((reason: unknown) => {
          sessionActions = undefined
          throw reason
        })
      return sessionActions
    },
    reportFocus: (
      sessionId: string | null,
      presence: { foreground: boolean; idle: boolean }
    ) => connection.focus(sessionId, presence),
    sessionStatus: store.status,
    subscribeSessionStatus: store.subscribeStatus,
    subscribeSessionInvalidation: store.subscribeInvalidation,
    subscribeTodos: store.subscribeTodos,
    subscribeActivity: store.subscribeActivity,

    // Composer: synchronous reads of what a held Session has reported so far.
    workspaceCapabilities: composer.capabilities,
    models: composer.models,
    /** The newest usage the provider pushed. */
    context: composer.context,
    turnUsage: composer.turnUsage,
    /** Told of every change to what the composer reads for the Session. */
    subscribeComposer: composer.listen,
    /** The model the provider reports the Session on, as it changes. */
    modelFeed: composer.modelFeed,
    selectModel: composer.selectModel,
    selectEffort: composer.selectEffort,
    /** One provider write per part; the response settles what the Session runs. */
    async updateModel(
      sessionId: string,
      patch: SessionModelUpdateRequest
    ): Promise<SessionModelUpdateResponse> {
      let models =
        patch.selectedId === undefined
          ? composer.models(sessionId)
          : await composer.selectModel(sessionId, patch.selectedId)
      if (patch.effortId !== undefined)
        models = await composer.selectEffort(sessionId, patch.effortId)
      if (patch.setting !== undefined)
        models = await composer.selectSetting(
          sessionId,
          patch.setting.configId,
          patch.setting.value
        )
      if (!models) throw new Error("The Session reports no models")
      return {
        selectedId: models.selectedId,
        ...(models.effortId === undefined ? {} : { effortId: models.effortId }),
      }
    },
    steerRun: (
      sessionId: string,
      request: { requestId: string; text: string }
    ) => connection.steer({ sessionId, ...request }),
    /** The prompts the runtime holds for a held Session, in its order. */
    waitingPrompts: (sessionId: string) =>
      waiting.get(sessionId) ?? NONE_WAITING,
    subscribeWaitingPrompts(listener: () => void) {
      waitingListeners.add(listener)
      return () => {
        waitingListeners.delete(listener)
      }
    },
    withdrawWaiting: connection.withdrawWaiting,
    steerWaiting: connection.steerWaiting,

    // Bytes and runtime metadata stay on REST.
    runtimeInfo: rest.runtimeInfo.bind(rest),
    stageAttachments: rest.stageAttachments.bind(rest),
    readArtifact: rest.readArtifact.bind(rest),
    transcribe: rest.transcribe.bind(rest),
    transcribeForAgent: rest.transcribeForAgent.bind(rest),
    speak: rest.speak.bind(rest),
    speakForAgent: rest.speakForAgent.bind(rest),
    /** REST authorizes byte reads per Agent, so ownership must be known. */
    agentIdOf: agentOf,
    /** Ownership for callers that can proceed without knowing it yet. */
    knownAgentIdOf: knownAgentOf,
    /** The provider's newest Session title, as a list or a held Session reports it. */
    sessionTitle: store.title,

    /** Stops the relist timers and releases every subscription and hold. */
    dispose() {
      disposed = true
      if (relistTimer !== undefined) clock.clearTimeout(relistTimer)
      relistTimer = undefined
      stopRetry()
      leaveCatalog()
      leaveWaiting()
      leaveStatus()
      catalogListeners.clear()
      store.dispose()
      for (const hold of holds.values()) hold.release()
      holds.clear()
    },
  }

  return client
}

export type AcpWorkspaceClient = ReturnType<typeof createAcpWorkspaceClient>
