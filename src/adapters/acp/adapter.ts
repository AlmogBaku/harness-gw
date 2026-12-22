import {
  methods,
  type AvailableCommand,
  type InitializeResponse,
  type SessionConfigOption,
  type SessionInfo,
} from "@agentclientprotocol/sdk/experimental/v2/unstable"

import type { Clock, Logger } from "../../../lifecycle"
import {
  AgentCatalogEntrySchema,
  AgentCatalogResponseSchema,
  INTERACTION_PROTOCOL,
  RuntimeInfoSchema,
  SESSION_CATALOG_MAX_WINDOW,
  SessionCatalogResponseSchema,
  SessionContextResponseSchema,
  SessionHistoryResponseSchema,
  SessionSchema,
  SessionWorkspaceCapabilitiesResponseSchema,
  SlashCommandSchema,
  newestSessionFirst,
  type AgentCatalogEntry,
  type AgentCatalogResponse,
  type RuntimeInfo,
  type Session,
  type SessionCatalogResponse,
  type SessionHistoryResponse,
  type SessionModelUpdateRequest,
} from "../../../protocol"
import * as ids from "../../core/ids"
import { inviteSessionKey } from "../../core/invite-key"
import { validIdentifier } from "../../core/identifier"
import { MAX_ANSWER_STRING_BYTES, RETRY_BUDGET } from "../../core/limits"
import { READY_LINK, retryBudget, type ServerLink } from "../../core/link"
import {
  ServerAgentUpdateUnsupportedError,
  ServerSessionNotFoundError,
  type ServerAttachmentStage,
  type ServerRuntime,
  type SessionPatch,
} from "../../core/runtime"
import { AgentConnection } from "./agent-connection"
import type { AgentDirectory, AgentEntry } from "./agents"
import type { AgentDialer } from "./connection"
import { AcpRuntimeError, acpFailure } from "./failures"
import { configWritesOf, modelStateOf } from "./options"
import { AcpTurns } from "./turns"

const RUNTIME = { id: "acp", name: "ACP" }
const MAX_HISTORY_PAGE = 500

export type AcpRuntimeOptions = Readonly<{
  /** The Agents the deployment runs, and where each runs. */
  directory: AgentDirectory
  /** Starts an Agent's agent program and connects to it. */
  dialer: AgentDialer
  /** The folder every Agent's Sessions run in, inside its sandbox. */
  folder: string
  logger: Logger
  clock: Clock
}>

/** What one Session reports while no list names its status. */
type SessionState = Pick<Session, "status">

function catalogRevision(parts: readonly string[]) {
  let hash = 2_166_136_261
  for (const part of parts.join("\u0000")) {
    hash ^= part.charCodeAt(0)
    hash = Math.imul(hash, 16_777_619)
  }
  return `acp-${(hash >>> 0).toString(36)}`
}

function isoTime(value: string | null | undefined) {
  const time = value ? Date.parse(value) : Number.NaN
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined
}

/** Whether the agent reads a stored Session without opening it. */
function readsStoredSessions(initialize: InitializeResponse) {
  const meta = initialize._meta as
    | { sessionRead?: { supported?: unknown } }
    | null
    | undefined
  return meta?.sessionRead?.supported === true
}

function slashCommandsOf(commands: readonly AvailableCommand[]) {
  return commands.flatMap((command) => {
    const parsed = SlashCommandSchema.safeParse({
      name: command.name,
      ...(command.description ? { description: command.description } : {}),
    })
    return parsed.success ? [parsed.data] : []
  })
}

/**
 * The `acp` runtime: each Agent the directory lists runs one ACP agent
 * program, and the gateway is that program's client. Sessions, history,
 * turns and settings are the agent's own; the gateway stores none of them.
 */
export class AcpRuntime implements ServerRuntime {
  readonly turns: AcpTurns
  /** The directory and each agent connection report their own outages. */
  readonly link: ServerLink = READY_LINK
  readonly #options: AcpRuntimeOptions
  readonly #connections = new Map<string, AgentConnection>()
  readonly #catalogListeners = new Set<() => void>()
  /** Each invited Session made here, by Agent and invitation reference. */
  readonly #invited = new Map<string, Promise<string>>()
  readonly #budget
  readonly #stopWatching: () => void
  #closing: Promise<void> | undefined

  constructor(options: AcpRuntimeOptions) {
    this.#options = options
    this.#budget = retryBudget(RETRY_BUDGET, options.clock)
    this.turns = new AcpTurns({
      connection: (agentId) => this.#connection(agentId),
      clock: options.clock,
      logger: options.logger,
    })
    this.#stopWatching = options.directory.watch(() => {
      this.#forgetRemovedAgents().catch((err: unknown) =>
        options.logger.warn({ err }, "acp.agents.forget_failed")
      )
      this.#catalogChanged()
    })
  }

  publicError(cause: unknown) {
    return acpFailure(cause)
  }

  resolveProviderSessionId(agentId: string, publicSessionId: string) {
    return validIdentifier(agentId) && validIdentifier(publicSessionId)
      ? ids.providerSessionId(publicSessionId)
      : undefined
  }

  /**
   * The Session an invitation reserved: the one titled with its key, else,
   * on request, a new one under that title, which carries the invitation's
   * first-turn instruction as the start of its system prompt. A Session made
   * here is found by its open copy until its first message stores it.
   */
  async resolveInvitedSession(
    agentId: string,
    ref: string,
    create?: { firstTurnInstruction?: string }
  ) {
    if (!validIdentifier(agentId) || !/^[A-Za-z0-9_-]{1,128}$/u.test(ref))
      throw new ServerSessionNotFoundError()
    await this.#agent(agentId)
    const key = `${agentId}\u0000${ref}`
    const made = this.#invited.get(key)
    if (made && this.#connection(agentId).opened(await made)) {
      return {
        providerSessionId: ids.providerSessionId(await made),
        created: false,
      }
    }
    this.#invited.delete(key)
    const title = inviteSessionKey(ref)
    const found = (await this.#sessions(agentId)).filter(
      (session) => session.title === title
    )
    if (found.length > 1) throw new AcpRuntimeError("unavailable")
    if (found[0])
      return {
        providerSessionId: ids.providerSessionId(found[0].id),
        created: false,
      }
    if (!create) return undefined
    const { session } =
      (await this.#connection(agentId).initialized()).capabilities ?? {}
    // A later visit finds the Session by its title.
    if (!session?.title) return undefined
    const creating = this.#createInvited(
      agentId,
      title,
      session.systemPrompt ? create.firstTurnInstruction : undefined
    )
    this.#invited.set(key, creating)
    try {
      return {
        providerSessionId: ids.providerSessionId(await creating),
        created: true,
      }
    } catch (error) {
      if (this.#invited.get(key) === creating) this.#invited.delete(key)
      throw error
    }
  }

  async #createInvited(agentId: string, title: string, instruction?: string) {
    const connection = this.#connection(agentId)
    const { sessionId } = await connection.create(
      undefined,
      instruction
        ? { mode: "append", content: [{ type: "text", text: instruction }] }
        : undefined
    )
    await connection.request(methods.agent.session.setTitle, {
      sessionId,
      title,
    })
    return sessionId
  }

  async runtimeInfo(): Promise<RuntimeInfo> {
    let ready = true
    try {
      await this.listAgents()
    } catch {
      ready = false
    }
    const available = { status: "available" }
    const down = { status: "unavailable", reason: "temporarily-unavailable" }
    const up = ready ? available : down
    return RuntimeInfoSchema.parse({
      runtime: RUNTIME,
      status: ready ? "ready" : "unavailable",
      capabilities: {
        agentCatalog: up,
        agentVisibility: {
          status: "unavailable",
          reason: "native-agent-catalog-read-only",
        },
        sessionCatalog: ready
          ? {
              status: "available",
              scope: "workspace",
              order: "recent",
              defaultPageSize: 50,
              maxPageSize: 100,
              maxWindow: SESSION_CATALOG_MAX_WINDOW,
            }
          : down,
        sessionHistory: ready
          ? {
              status: "available",
              order: "chronological",
              compacted: true,
              loading: "on-open",
              defaultPageSize: 200,
              maxPageSize: MAX_HISTORY_PAGE,
            }
          : down,
        sessionDetail: up,
        sessionCreation: up,
        sessionTitle: up,
        sessionArchival: {
          status: "unavailable",
          reason: "native-session-archive-unavailable",
        },
        sessionPin: {
          status: "unavailable",
          reason: "native-session-pin-unavailable",
        },
        sessionDeletion: up,
        sessionTurn: up,
        sessionStop: up,
        sessionSteer: {
          status: "unavailable",
          reason: "native-steering-unproven",
        },
        sessionReadState: {
          status: "unavailable",
          reason: "native-session-read-state-unavailable",
        },
      },
    })
  }

  async listAgents(): Promise<AgentCatalogResponse> {
    const agents: AgentCatalogEntry[] = []
    for (const entry of await this.#agents()) {
      const parsed = AgentCatalogEntrySchema.safeParse({
        summary: {
          kind: "ready",
          id: entry.agentId,
          name: entry.name,
          ...(entry.description ? { description: entry.description } : {}),
        },
        visibility: "visible",
        selectable: true,
        editable: false,
        avatarEditable: false,
        muteEditable: false,
        revision: entry.revision,
      })
      if (parsed.success) agents.push(parsed.data)
      else
        this.#options.logger.warn(
          { agentId: entry.agentId.slice(0, 256) },
          "acp.agent.skipped"
        )
    }
    return AgentCatalogResponseSchema.parse({
      revision: catalogRevision(
        agents.map(({ summary, revision }) => `${summary.id}:${revision}`)
      ),
      agents,
    })
  }

  async agentFolder(agentId: string) {
    await this.#agent(agentId)
    return this.#options.folder
  }

  async updateAgent(): Promise<never> {
    throw new ServerAgentUpdateUnsupportedError()
  }

  async listAllSessions(
    limit: number,
    offset: number
  ): Promise<SessionCatalogResponse> {
    const all: Session[] = []
    for (const agent of await this.#agents()) {
      if (!agent.host) continue
      try {
        all.push(...(await this.#sessions(agent.agentId)))
      } catch (err) {
        this.#options.logger.warn(
          { err, agentId: agent.agentId },
          "acp.sessions.unavailable"
        )
      }
    }
    return this.#page(all, limit, offset)
  }

  async listSessions(
    agentId: string,
    limit: number,
    offset: number
  ): Promise<SessionCatalogResponse> {
    await this.#agent(agentId)
    return this.#page(await this.#sessions(agentId), limit, offset)
  }

  async history(
    agentId: string,
    providerSessionId: string,
    limit: number,
    offset: number
  ): Promise<SessionHistoryResponse> {
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > MAX_HISTORY_PAGE ||
      !Number.isSafeInteger(offset) ||
      offset < 0
    )
      throw new AcpRuntimeError("invalid_request")
    const transcript = await this.#transcript(agentId, providerSessionId)
    const messages = transcript.messages()
    // Offsets count back from the newest message, and a page that stops
    // short of the start begins at its first user message, so no turn splits.
    const end = Math.max(0, messages.length - offset)
    const start = Math.max(0, end - limit)
    const window = messages.slice(start, end)
    const turnStart =
      start > 0 ? window.findIndex((message) => message.role === "user") : 0
    const page: unknown[] = turnStart > 0 ? window.slice(turnStart) : window
    const nextOffset = offset + page.length
    const todos = offset === 0 ? transcript.todos() : undefined
    if (todos)
      page.push({
        id: `aos-plan:${providerSessionId}`,
        role: "activity",
        activityType: "PLAN",
        content: { todos },
      })
    return SessionHistoryResponseSchema.parse({
      sessionId: providerSessionId,
      messages: page,
      total: messages.length,
      limit,
      offset,
      nextOffset,
    })
  }

  /** A child's conversation, held while its parent is open. */
  async childHistory(
    agentId: string,
    providerSessionId: string,
    childSessionId: string
  ): Promise<SessionHistoryResponse> {
    await this.#agent(agentId)
    const child = this.#connections
      .get(agentId)
      ?.opened(providerSessionId)
      ?.children.get(childSessionId)
    if (!child) throw new AcpRuntimeError("unavailable")
    const messages = child.messages().slice(-MAX_HISTORY_PAGE)
    return SessionHistoryResponseSchema.parse({
      sessionId: childSessionId,
      messages,
      total: messages.length,
      limit: Math.max(1, messages.length),
      offset: 0,
      nextOffset: messages.length,
    })
  }

  async getSession(agentId: string, providerSessionId: string) {
    await this.#agent(agentId)
    const connection = this.#connection(agentId)
    const listed = await this.#find(agentId, providerSessionId)
    if (listed) return listed
    // A Session created and never prompted may not be stored yet.
    if (connection.opened(providerSessionId))
      return SessionSchema.parse({
        id: providerSessionId,
        agentId,
        archived: false,
        ...this.#state(agentId, providerSessionId),
      })
    throw new ServerSessionNotFoundError()
  }

  async createSession(agentId: string, title?: string) {
    await this.#agent(agentId)
    const connection = this.#connection(agentId)
    const { sessionId } = await connection.create()
    if (title !== undefined)
      await connection.request(methods.agent.session.setTitle, {
        sessionId,
        title,
      })
    return { session: { id: sessionId, agentId } }
  }

  async forkSession(agentId: string, providerSessionId: string) {
    await this.#agent(agentId)
    const sessionId = await this.#connection(agentId).fork(providerSessionId)
    this.#catalogChanged()
    return { session: { id: sessionId, agentId } }
  }

  async updateSession(
    agentId: string,
    providerSessionId: string,
    patch: SessionPatch
  ) {
    if (!("title" in patch)) throw new AcpRuntimeError("unsupported")
    await this.#agent(agentId)
    await this.#connection(agentId).request(methods.agent.session.setTitle, {
      sessionId: providerSessionId,
      title: patch.title,
    })
    this.#catalogChanged()
  }

  async deleteSession(agentId: string, providerSessionId: string) {
    await this.#agent(agentId)
    const connection = this.#connection(agentId)
    await connection.request(methods.agent.session.delete, {
      sessionId: providerSessionId,
    })
    connection.forget(providerSessionId)
    this.#catalogChanged()
  }

  /** A created Session nobody prompted is closed: the agent stored nothing. */
  async discardSession(agentId: string, providerSessionId: string) {
    const connection = this.#connections.get(agentId)
    const open = connection?.opened(providerSessionId)
    if (
      !connection ||
      !open ||
      open.listener ||
      open.transcript.messages().length > 0
    )
      return false
    await connection.close(providerSessionId)
    return true
  }

  async workspaceCapabilities(agentId: string, publicSessionId: string) {
    await this.getSession(agentId, publicSessionId)
    const { commands } = await this.#settings(agentId, publicSessionId)
    return SessionWorkspaceCapabilitiesResponseSchema.parse({
      workspace: {
        slashCommands: {
          status: "available",
          scope: "session",
          commands: slashCommandsOf(commands),
        },
        models: {
          status: "available",
          scope: "session",
          selection: "native-session",
          choices: "provider-reported",
        },
        context: {
          status: "available",
          scope: "session",
          source: "provider-usage-or-estimate",
          breakdown: "provider-categories",
        },
        todos: {
          status: "available",
          scope: "session",
          mode: "read-only-projection",
          source: "latest-completed-todo-tool-result",
        },
        activity: {
          status: "unavailable",
          reason: "native-activity-unavailable",
        },
      },
      interactions: {
        steering: {
          status: "unavailable",
          reason: "native-steering-unproven",
        },
        // A message the agent reported no rewind for refuses its Edit.
        rewind: { status: "available", scope: "user-turn" },
        approvals: {
          status: "available",
          protocol: INTERACTION_PROTOCOL,
          scope: "turn",
          choices: [
            { value: "once", scope: "request" },
            { value: "always", scope: "agent" },
            { value: "deny", scope: "request" },
          ],
          maxPending: 64,
        },
        questions: {
          status: "available",
          protocol: INTERACTION_PROTOCOL,
          scope: "turn",
          answerModes: ["single", "multiple", "free-text"],
          cancellation: "native-empty-answer",
          maxQuestions: 32,
          maxChoicesPerQuestion: 64,
          maxAnswerValuesPerQuestion: "complete-request",
          maxStringBytes: MAX_ANSWER_STRING_BYTES,
        },
        reactions: {
          status: "unavailable",
          reason: "native-reaction-operation-unavailable",
        },
      },
      content: {
        attachments: {
          status: "unavailable",
          reason: "native-attachments-unavailable",
        },
        artifacts: {
          status: "unavailable",
          reason: "native-artifacts-unavailable",
        },
        mcpApps: { status: "unavailable", reason: "mcp-apps-unavailable" },
        transcription: {
          status: "unavailable",
          reason: "native-audio-unavailable",
        },
        speech: { status: "unavailable", reason: "native-audio-unavailable" },
      },
    })
  }

  async models(agentId: string, providerSessionId: string) {
    await this.#agent(agentId)
    const { configOptions } = await this.#settings(agentId, providerSessionId)
    return modelStateOf(configOptions)
  }

  async updateModel(
    agentId: string,
    providerSessionId: string,
    patch: SessionModelUpdateRequest
  ) {
    await this.#agent(agentId)
    // The agent writes a setting only into a Session it holds open.
    const session = await this.#connection(agentId).open(providerSessionId)
    this.turns.release(this.#connection(agentId), session)
    let options = session.configOptions
    for (const write of configWritesOf(options, patch)) {
      const response = await this.#connection(agentId).request<{
        configOptions: SessionConfigOption[]
      }>(methods.agent.session.setConfigOption, {
        sessionId: providerSessionId,
        ...write,
      })
      options = response.configOptions
      session.configOptions = options
    }
    return modelStateOf(options)
  }

  async context(agentId: string, providerSessionId: string) {
    await this.#agent(agentId)
    const usage = this.#connections
      .get(agentId)
      ?.opened(providerSessionId)?.usage
    // The agent reports its context only while it holds the Session open.
    if (!usage || usage.size < 1) throw new AcpRuntimeError("unavailable")
    return SessionContextResponseSchema.parse({
      usedTokens: Math.max(0, Math.trunc(usage.used)),
      maxTokens: Math.trunc(usage.size),
      source: "provider-usage",
      ...(usage.cost ? { cost: usage.cost } : {}),
    })
  }

  async subscribeCatalogChanges(listener: () => void) {
    this.#catalogListeners.add(listener)
    return () => {
      this.#catalogListeners.delete(listener)
    }
  }

  async stageAttachments(): Promise<ServerAttachmentStage> {
    throw new AcpRuntimeError("unsupported")
  }

  async artifact(): Promise<never> {
    throw new AcpRuntimeError("unsupported")
  }

  async transcribe(): Promise<never> {
    throw new AcpRuntimeError("unsupported")
  }

  async speak(): Promise<never> {
    throw new AcpRuntimeError("unsupported")
  }

  close() {
    this.#closing ??= Promise.resolve().then(() => {
      this.#stopWatching()
      this.turns.dispose()
      for (const connection of this.#connections.values()) connection.dispose()
      this.#connections.clear()
      this.#catalogListeners.clear()
      this.#options.directory.close()
    })
    return this.#closing
  }

  /** Every Agent the directory lists; its failure leaves the read undone. */
  async #agents(): Promise<AgentEntry[]> {
    try {
      return await this.#options.directory.list()
    } catch (error) {
      throw acpFailure(error)
        ? error
        : new AcpRuntimeError("unavailable", { cause: error })
    }
  }

  async #agent(agentId: string): Promise<AgentEntry> {
    const entry = (await this.#agents()).find(
      (agent) => agent.agentId === agentId
    )
    if (!entry) throw new AcpRuntimeError("gone")
    return entry
  }

  #connection(agentId: string): AgentConnection {
    let connection = this.#connections.get(agentId)
    if (!connection) {
      connection = new AgentConnection({
        agentId,
        directory: this.#options.directory,
        dialer: this.#options.dialer,
        folder: this.#options.folder,
        catalogChanged: () => this.#catalogChanged(),
        logger: this.#options.logger,
        clock: this.#options.clock,
        budget: this.#budget,
      })
      this.#connections.set(agentId, connection)
    }
    return connection
  }

  /** Lets go of the connection of every Agent the directory no longer lists. */
  async #forgetRemovedAgents() {
    let listed: Set<string>
    try {
      listed = new Set((await this.#agents()).map(({ agentId }) => agentId))
    } catch {
      return
    }
    for (const [agentId, connection] of this.#connections)
      if (!listed.has(agentId)) {
        this.#connections.delete(agentId)
        connection.dispose()
      }
  }

  #catalogChanged() {
    for (const listener of [...this.#catalogListeners]) listener()
  }

  #state(agentId: string, sessionId: string): SessionState {
    const open = this.#connections.get(agentId)?.opened(sessionId)
    if (this.turns.running(agentId, sessionId) || open?.state === "running")
      return { status: "running" }
    if (open?.state === "requires_action")
      return { status: "waiting-for-input" }
    return { status: "idle" }
  }

  #session(agentId: string, info: SessionInfo): Session | undefined {
    const updatedAt = isoTime(info.updatedAt)
    const parsed = SessionSchema.safeParse({
      id: info.sessionId,
      agentId,
      ...(info.title ? { title: info.title.slice(0, 4096) } : {}),
      archived: info.archived === true,
      ...(updatedAt ? { updatedAt } : {}),
      ...this.#state(agentId, info.sessionId),
    })
    return parsed.success ? parsed.data : undefined
  }

  /**
   * The Agent's Sessions the agent lists for its folder, newest first, up to
   * the catalog's window; `until` stops at the page that holds it.
   */
  async #sessions(agentId: string, until?: string): Promise<Session[]> {
    const connection = this.#connection(agentId)
    const sessions: Session[] = []
    const cursors = new Set<string>()
    let cursor: string | undefined
    do {
      const page = await connection.request<{
        sessions: SessionInfo[]
        nextCursor?: string | null
      }>(methods.agent.session.list, {
        cwd: this.#options.folder,
        ...(cursor ? { cursor } : {}),
      })
      for (const info of page.sessions) {
        const session = this.#session(agentId, info)
        if (session) sessions.push(session)
      }
      if (until && sessions.some(({ id }) => id === until)) break
      cursor = page.nextCursor ?? undefined
      if (cursor && cursors.has(cursor))
        throw new AcpRuntimeError("unavailable")
      if (cursor) cursors.add(cursor)
    } while (cursor && sessions.length < SESSION_CATALOG_MAX_WINDOW)
    return sessions.sort(newestSessionFirst)
  }

  async #find(agentId: string, sessionId: string) {
    return (await this.#sessions(agentId, sessionId)).find(
      ({ id }) => id === sessionId
    )
  }

  #page(sessions: Session[], limit: number, offset: number) {
    sessions.sort(newestSessionFirst)
    return SessionCatalogResponseSchema.parse({
      sessions: sessions.slice(offset, offset + limit),
      total: sessions.length,
      limit,
      offset,
    })
  }

  /**
   * The Session's conversation: the copy an open Session holds, else the
   * agent's stored one, read without opening it.
   */
  async #transcript(agentId: string, sessionId: string) {
    await this.#agent(agentId)
    const connection = this.#connection(agentId)
    const open = connection.opened(sessionId)
    if (open) return open.transcript
    if (!readsStoredSessions(await connection.initialized()))
      throw new AcpRuntimeError("unsupported")
    return connection.read(sessionId)
  }

  /**
   * The Session's config options and commands: an open Session's own, else
   * what the agent offers for it without opening it.
   */
  async #settings(agentId: string, sessionId: string) {
    const connection = this.#connection(agentId)
    const open = connection.opened(sessionId)
    if (open)
      return { configOptions: open.configOptions, commands: open.commands }
    const response = await connection.request<{
      configOptions?: SessionConfigOption[]
      availableCommands?: AvailableCommand[]
    }>(methods.agent.session.options, { cwd: this.#options.folder, sessionId })
    return {
      configOptions: response.configOptions ?? [],
      commands: response.availableCommands ?? [],
    }
  }
}
