import {
  client,
  McpOverAcpProvider,
  methods,
  type AvailableCommand,
  type BackgroundWork,
  type ClientConnection,
  type ContentBlock,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
  type InitializeResponse,
  type McpRequestHandler,
  type McpServerRegistration,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionConfigOption,
  type SessionUpdate,
  type SystemPrompt,
} from "@agentclientprotocol/sdk/experimental/v2/unstable"

import { Deadline, type Clock, type Logger } from "../../../lifecycle"
import { createLink, type Link, type RetryBudget } from "../../core/link"
import { ADAPTER_CALL_MS, LINK_WAIT_MS } from "../../core/limits"
import type { SessionNotice } from "../../core/member"
import type { AgentDirectory } from "./agents"
import type { AgentDialer, AgentProcess } from "./connection"
import { AcpRuntimeError, acpFailure } from "./failures"
import { promptIdOf } from "./prompt-queue"
import { dismissed } from "./requests"
import { TOOL_SERVER_NAME } from "./tools"
import {
  backgroundOf,
  toolNameOf,
  Transcript,
  workId,
  type KnownUpdate,
} from "./transcript"

/**
 * How long a closed Session's last read answers its later history pages.
 * Only an open Session changes it, and opening it drops the read.
 */
export const READ_KEPT_MS = 60_000

/**
 * How long a call of a tool that sets a timer inside the Session may still
 * start turns there: Claude Code drops a cron job after 7 days, and a wakeup
 * is at most an hour away.
 */
const TIMER_TOOLS: Readonly<Record<string, number>> = {
  CronCreate: 7 * 24 * 60 * 60_000,
  ScheduleWakeup: 2 * 60 * 60_000,
}

const noop = () => {}

/** The ACP version this adapter speaks to its agents. */
const PROTOCOL_VERSION = 2

/** A question or approval the agent asks of one Session's operator. */
export type AgentAsk =
  | Readonly<{
      kind: "permission"
      params: RequestPermissionRequest
      /** The child Session asking, when a child of the Session asks. */
      childSessionId?: string
      signal: AbortSignal
    }>
  | Readonly<{
      kind: "elicitation"
      params: CreateElicitationRequest
      childSessionId?: string
      signal: AbortSignal
    }>

/** Hears one open Session while a turn of this gateway runs in it. */
export type SessionListener = Readonly<{
  /** An update of the Session, or of a child it spawned. */
  update(update: SessionUpdate, childSessionId?: string): void
  /** Answers a question or approval of the Session or one of its children. */
  ask(ask: AgentAsk): Promise<unknown>
  /** The connection carrying the Session ended, and the agent with it. */
  dropped(cause: unknown): void
}>

/** One child or terminal still at work after the turn that started it ended. */
export type OutlivedWork = Pick<SessionListener, "update" | "dropped"> &
  Readonly<{
    /** Reports how it stands now, whole. */
    restate(): void
  }>

/** A Session's conversation, with that of each child its turns spawned. */
class Conversation {
  readonly transcript = new Transcript()
  readonly children = new Map<string, Transcript>()

  /** The child Session's conversation, held from its first update. */
  child(childSessionId: string): Transcript {
    let transcript = this.children.get(childSessionId)
    if (!transcript) {
      transcript = new Transcript()
      this.children.set(childSessionId, transcript)
    }
    return transcript
  }
}

/** One Session open on the agent connection, as the replay left it. */
export class OpenSession extends Conversation {
  configOptions: SessionConfigOption[] = []
  commands: AvailableCommand[] = []
  usage:
    | {
        used: number
        size: number
        cost?: { amount: number; currency: string }
      }
    | undefined
  /** The Session's foreground state, as the agent last reported it. */
  state = "idle"
  /** The work no foreground turn waits on, as the agent last listed it. */
  background: readonly BackgroundWork[] = []
  /** What of that work outlived its turn, by its child or terminal id. */
  readonly outlived = new Map<string, OutlivedWork>()
  /** Until when, on the clock, a timer set inside may start a turn. */
  timersUntil = 0
  listener: SessionListener | undefined
  /** The steers the agent has not taken in yet, by the id each is marked with. */
  readonly steers = new Set<string>()

  constructor(readonly sessionId: string) {
    super()
  }

  /** Who hears `update`: the work it is about, or the turn running now. */
  hears(update: SessionUpdate, childSessionId?: string) {
    const about = update as { sessionId?: string; terminalId?: string }
    const id = childSessionId ?? about.sessionId ?? about.terminalId
    return (id && this.outlived.get(id)) || this.listener
  }

  /** The agent runs nothing of the Session any more. */
  dropped(cause: unknown) {
    this.listener?.dropped(cause)
    for (const work of this.outlived.values()) work.dropped(cause)
    this.outlived.clear()
  }
}

/** Whether a Session in `state` is in a turn. */
const works = (state: string) =>
  state === "running" || state === "requires_action"

export type AgentConnectionOptions = Readonly<{
  agentId: string
  directory: AgentDirectory
  dialer: AgentDialer
  /** The folder the Agent's Sessions run in. */
  folder: string
  /** Hears a change of the Agent's Session list, such as a new title. */
  catalogChanged(): void
  /**
   * Hears an open Session begin a turn nobody here prompted, as its timers
   * do, before that turn's first update; it sets the Session's `listener`.
   * With `asking`, the Session only asks a question between turns, as for the
   * call of an MCP App's page.
   */
  selfStarted(session: OpenSession, asking?: boolean): void
  /** Hears the agent take in the prompt marked `promptId`, as it does. */
  promptInserted(
    session: OpenSession,
    promptId: string,
    messageId: string
  ): void
  /** Hears a notice about a Session, or about a child of it. */
  noticed(sessionId: string, notice: SessionNotice): void
  logger: Logger
  clock: Clock
  budget: RetryBudget
  /**
   * The gateway's tools for one Session, when the gateway serves any. The
   * agent lists them while `session/new` runs, before the Session's id is
   * known, so the id is read when a tool is called.
   */
  tools?: (sessionId: () => string | undefined) => McpRequestHandler
}>

type Live = {
  connection: ClientConnection
  process: AgentProcess
  initialize: InitializeResponse
  mcp: McpOverAcpProvider
  /** Each Session's tool server on this connection, by Session. */
  servers: Map<string, McpServerRegistration>
}

/** How the operator answered an approval the gateway asked for. */
export type Approval = "approved" | "denied" | "absent"

const APPROVE = "approve"

/**
 * The one ACP connection to one Agent's agent program, opened on first use
 * and redialed on backoff. The program ends with the connection, so a drop
 * ends every Session open on it and every turn running there.
 */
export class AgentConnection {
  readonly link: Link
  readonly #options: AgentConnectionOptions
  readonly #open = new Map<string, OpenSession>()
  readonly #opening = new Map<string, Promise<OpenSession>>()
  readonly #reading = new Map<string, Promise<Conversation>>()
  /** Sessions archived here, which stay archived through a later turn. */
  readonly #archived = new Set<string>()
  /** Sessions whose updates a replay or a read is collecting now. */
  readonly #collecting = new Map<string, Conversation>()
  /** Each child Session's parent, as the parent's `subagent_update` named it. */
  readonly #parents = new Map<string, string>()
  #live: Live | undefined
  /** Why the last dial failed, the cause a call that waited on it reports. */
  #failure: unknown
  readonly #waiters = new Set<() => void>()

  constructor(options: AgentConnectionOptions) {
    this.#options = options
    this.link = createLink({
      dial: (signal, lost) => this.#dial(signal, lost),
      publicError: acpFailure,
      budget: options.budget,
      logger: options.logger,
      clock: options.clock,
      bindings: { agent: options.agentId },
    })
    this.link.subscribe(() => {
      for (const wake of [...this.#waiters]) wake()
    })
  }

  /** What the agent advertised at `initialize` on the live connection. */
  async initialized(signal?: AbortSignal): Promise<InitializeResponse> {
    return (await this.#connected(signal)).initialize
  }

  /** The Agent this connection reaches. */
  get agentId() {
    return this.#options.agentId
  }

  /** The Session, when it is open on this connection now. */
  opened(sessionId: string): OpenSession | undefined {
    return this.#open.get(sessionId)
  }

  /**
   * Sends one request to the agent within `timeoutMs`. A request the
   * deadline overtakes stops waiting for its answer.
   */
  async request<Response>(
    method: string,
    params: unknown,
    signal?: AbortSignal,
    timeoutMs?: number
  ): Promise<Response> {
    return this.#send(
      await this.#connected(signal),
      method,
      params,
      signal,
      timeoutMs
    )
  }

  async #send<Response>(
    { connection }: Live,
    method: string,
    params: unknown,
    signal?: AbortSignal,
    timeoutMs = ADAPTER_CALL_MS
  ): Promise<Response> {
    using deadline = new Deadline(timeoutMs, this.#options.clock, signal)
    try {
      return (await connection.agent.request(method as never, params as never, {
        cancellationSignal: deadline.signal,
        stopWaitingOnCancel: true,
      })) as Response
    } catch (error) {
      if (deadline.signal.aborted && !signal?.aborted)
        throw new AcpRuntimeError("unavailable", { cause: error })
      throw error
    }
  }

  /**
   * Sends a prompt into a Session that works, answered with its message id
   * once the agent takes it in. It has no deadline, which would take it back:
   * it waits as long as the tool call or the question before it does.
   * `withdrawal` takes it back, and the agent's answer says whether in time.
   */
  async prompt(
    sessionId: string,
    prompt: readonly ContentBlock[],
    withdrawal?: AbortSignal
  ): Promise<string> {
    const { connection } = await this.#connected()
    const { messageId } = (await connection.agent.request(
      methods.agent.session.prompt,
      { sessionId, prompt: [...prompt] },
      withdrawal ? { cancellationSignal: withdrawal } : undefined
    )) as { messageId: string }
    return messageId
  }

  /** Sends one notification to the agent. */
  async notify(method: string, params: unknown, signal?: AbortSignal) {
    const { connection } = await this.#connected(signal)
    await connection.agent.notify(method as never, params as never)
  }

  /**
   * Opens the Session on this connection with a replay of its whole stored
   * conversation, which the open Session holds from then on.
   */
  open(sessionId: string, signal?: AbortSignal): Promise<OpenSession> {
    const open = this.#open.get(sessionId)
    if (open) return Promise.resolve(open)
    let opening = this.#opening.get(sessionId)
    if (!opening) {
      // A replay in flight would land in the open Session's copy too.
      const read = this.#reading.get(sessionId)?.then(noop, noop)
      opening = (read ?? Promise.resolve())
        .then(() => {
          this.#reading.delete(sessionId)
          return this.#resume(sessionId, signal)
        })
        .finally(() => this.#opening.delete(sessionId))
      this.#opening.set(sessionId, opening)
    }
    return opening
  }

  /** Creates a Session on the agent, open on this connection. */
  async create(
    signal?: AbortSignal,
    systemPrompt?: SystemPrompt
  ): Promise<OpenSession> {
    const live = await this.#connected(signal)
    const caller: { sessionId?: string } = {}
    const server = this.#serve(live, caller)
    let response
    try {
      response = await this.#send<{
        sessionId: string
        configOptions?: SessionConfigOption[]
        availableCommands?: AvailableCommand[]
      }>(
        live,
        methods.agent.session.new,
        {
          cwd: this.#options.folder,
          mcpServers: server ? [server.declaration] : [],
          ...(systemPrompt ? { systemPrompt } : {}),
        },
        signal
      )
    } catch (error) {
      server?.dispose().catch(() => undefined)
      throw error
    }
    caller.sessionId = response.sessionId
    if (server) live.servers.set(response.sessionId, server)
    const session = new OpenSession(response.sessionId)
    session.configOptions = response.configOptions ?? []
    session.commands = response.availableCommands ?? []
    this.#open.set(session.sessionId, session)
    return session
  }

  /** Forks a Session on the agent, answered with the fork's id. */
  async fork(sessionId: string, signal?: AbortSignal): Promise<string> {
    const { sessionId: forked } = await this.request<{ sessionId: string }>(
      methods.agent.session.fork,
      { sessionId, cwd: this.#options.folder, mcpServers: [] },
      signal
    )
    // The fork holds the conversation so far, which only its own replay
    // carries: it opens on its first use, as any stored Session does.
    await this.request(methods.agent.session.close, {
      sessionId: forked,
    }).catch((err: unknown) =>
      this.#options.logger.warn(
        { err, sessionId: forked },
        "acp.session.close_failed"
      )
    )
    return forked
  }

  /** Whether the Session was archived here and not unarchived since. */
  archived(sessionId: string) {
    return this.#archived.has(sessionId)
  }

  /** Archives the Session, which closes it on the agent, or unarchives it. */
  async archive(sessionId: string, archived: boolean) {
    const { archive, unarchive } = methods.agent.session
    const { capabilities } = await this.initialized()
    if (!capabilities?.session?.archive)
      throw new AcpRuntimeError("unsupported")
    await this.request(archived ? archive : unarchive, { sessionId })
    if (archived) {
      this.#archived.add(sessionId)
      this.forget(sessionId)
    } else this.#archived.delete(sessionId)
  }

  /**
   * Closes the Session on the agent and forgets its held copy. Claude Code
   * unarchives a Session at a prompt, so an archived one is archived again.
   */
  async close(sessionId: string, signal?: AbortSignal) {
    if (!this.#open.has(sessionId)) return
    this.#open.delete(sessionId)
    const { archive, close } = methods.agent.session
    await this.request(
      this.#archived.has(sessionId) ? archive : close,
      { sessionId },
      signal
    )
    this.#unserve(sessionId)
  }

  /** Forgets a Session the agent no longer holds, as after its delete. */
  forget(sessionId: string) {
    const session = this.#open.get(sessionId)
    this.#open.delete(sessionId)
    session?.dropped(new AcpRuntimeError("gone"))
    this.#reading.delete(sessionId)
    this.#unserve(sessionId)
  }

  /**
   * Asks the operator of the Session's running turn to approve an action of
   * the gateway's own, as a permission request of that turn. With no turn
   * running there, nobody can answer, and nothing is asked.
   */
  async approve(
    sessionId: string,
    request: Readonly<{ title: string; description: string }>,
    signal: AbortSignal
  ): Promise<Approval> {
    if (!this.#open.get(sessionId)?.listener) return "absent"
    const answer = (await this.#ask(sessionId, () => ({
      kind: "permission",
      params: {
        sessionId,
        ...request,
        // The gateway's own names, which clients word in the reader's language.
        options: [
          {
            optionId: APPROVE,
            kind: "allow_once",
            name: "Allow once",
          },
          {
            optionId: "deny",
            kind: "reject_once",
            name: "Deny",
          },
        ],
      },
      signal,
    }))) as RequestPermissionResponse
    return answer.outcome.outcome === "selected" &&
      answer.outcome.optionId === APPROVE
      ? "approved"
      : "denied"
  }

  /**
   * A tool server for the Session `caller` names, registered on `live`, when
   * the gateway serves tools and the agent takes MCP servers over ACP. Its
   * `serverId` ties each tool call to that Session, subagents' calls too.
   */
  #serve(live: Live, caller: { readonly sessionId?: string | undefined }) {
    const { tools } = this.#options
    if (!tools || !live.initialize.capabilities?.session?.mcp?.acp)
      return undefined
    return live.mcp.registerServer(live.connection.agent, {
      name: TOOL_SERVER_NAME,
      handler: tools(() => caller.sessionId),
    })
  }

  #unserve(sessionId: string) {
    const server = this.#live?.servers.get(sessionId)
    if (!server) return
    this.#live?.servers.delete(sessionId)
    server.dispose().catch(() => undefined)
  }

  /**
   * The stored conversation of a Session no turn holds open, read whole, its
   * children's too, through the agent's `_session/read`, which opens nothing.
   * Readers share
   * one read, kept for `READ_KEPT_MS`, and one that comes while the Session
   * opens reads what the open Session holds, so no two replays share a copy.
   */
  read(sessionId: string, signal?: AbortSignal): Promise<Conversation> {
    const opening = this.#opening.get(sessionId)
    if (opening) return opening
    let reading = this.#reading.get(sessionId)
    if (!reading) {
      const read = this.#read(sessionId, signal)
      const drop = () => {
        if (this.#reading.get(sessionId) === read)
          this.#reading.delete(sessionId)
      }
      read.then(() => this.#options.clock.setTimeout(drop, READ_KEPT_MS), drop)
      this.#reading.set(sessionId, read)
      reading = read
    }
    return reading
  }

  async #read(sessionId: string, signal?: AbortSignal) {
    const read = new Conversation()
    this.#collecting.set(sessionId, read)
    try {
      await this.request(
        "_session/read",
        { sessionId, replayFrom: { type: "start" } },
        signal
      )
      return read
    } finally {
      if (this.#collecting.get(sessionId) === read)
        this.#collecting.delete(sessionId)
    }
  }

  dispose() {
    this.link.dispose()
    this.#drop(new AcpRuntimeError("unavailable"))
  }

  async #resume(sessionId: string, signal?: AbortSignal) {
    const session = new OpenSession(sessionId)
    this.#collecting.set(sessionId, session)
    try {
      const live = await this.#connected(signal)
      let server = live.servers.get(sessionId)
      if (!server) {
        server = this.#serve(live, { sessionId })
        if (server) live.servers.set(sessionId, server)
      }
      const response = await this.#send<{
        configOptions?: SessionConfigOption[]
        availableCommands?: AvailableCommand[]
      }>(
        live,
        methods.agent.session.resume,
        {
          sessionId,
          cwd: this.#options.folder,
          mcpServers: server ? [server.declaration] : [],
          replayFrom: { type: "start" },
        },
        signal
      )
      session.configOptions = response.configOptions ?? session.configOptions
      session.commands = response.availableCommands ?? session.commands
      this.#open.set(sessionId, session)
      return session
    } finally {
      if (this.#collecting.get(sessionId) === session)
        this.#collecting.delete(sessionId)
    }
  }

  /** The live connection, waiting up to `LINK_WAIT_MS` for one to come up. */
  async #connected(signal?: AbortSignal): Promise<Live> {
    if (this.#live) return this.#live
    if (this.link.held())
      throw new AcpRuntimeError(this.link.failure() ?? "unavailable", {
        cause: this.#failure,
      })
    using deadline = new Deadline(LINK_WAIT_MS, this.#options.clock, signal)
    await new Promise<void>((resolve, reject) => {
      const wake = () => {
        if (this.#live) done(resolve)
        else if (deadline.signal.aborted || this.link.held())
          done(() =>
            reject(
              new AcpRuntimeError(this.link.failure() ?? "unavailable", {
                cause: this.#failure ?? deadline.signal.reason,
              })
            )
          )
      }
      const done = (settle: () => void) => {
        this.#waiters.delete(wake)
        deadline.signal.removeEventListener("abort", wake)
        settle()
      }
      this.#waiters.add(wake)
      deadline.signal.addEventListener("abort", wake)
      wake()
    })
    return this.#live!
  }

  async #dial(signal: AbortSignal, lost: (cause: unknown) => void) {
    try {
      const release = await this.#connect(signal, lost)
      this.#failure = undefined
      return release
    } catch (error) {
      this.#failure = error
      throw error
    }
  }

  async #connect(signal: AbortSignal, lost: (cause: unknown) => void) {
    const { directory, agentId, dialer } = this.#options
    const entry = (await directory.list()).find(
      (agent) => agent.agentId === agentId
    )
    if (!entry) throw new AcpRuntimeError("gone")
    if (!entry.host) throw new AcpRuntimeError("unavailable")
    const process = await dialer({ agentId, host: entry.host }, signal)
    const mcp = new McpOverAcpProvider()
    const connection = this.#app(mcp).connect(process.stream)
    const end = (cause: unknown) => {
      if (this.#live?.connection === connection) this.#drop(cause)
      lost(cause)
    }
    const ended = () => end(new AcpRuntimeError("unavailable"))
    process.closed.then(ended, ended)
    connection.closed.then(ended, ended)
    try {
      using deadline = new Deadline(
        ADAPTER_CALL_MS,
        this.#options.clock,
        signal
      )
      const initialize = (await connection.agent.request(
        methods.agent.initialize,
        {
          protocolVersion: PROTOCOL_VERSION,
          info: { name: "harness-gw", version: "0" },
          // `session.rewind` is newer than the pinned schema.
          capabilities: {
            session: { rewind: {} },
            elicitation: { form: {} },
            _meta: { mcpApps: { version: 1 } },
          } as never,
        },
        { cancellationSignal: deadline.signal, stopWaitingOnCancel: true }
      )) as InitializeResponse
      if (initialize.protocolVersion !== PROTOCOL_VERSION)
        throw new AcpRuntimeError("unavailable")
      this.#live = { connection, process, initialize, mcp, servers: new Map() }
    } catch (error) {
      connection.close()
      await process.close()
      throw error
    }
    for (const wake of [...this.#waiters]) wake()
    return () => {
      if (this.#live?.connection === connection)
        this.#drop(new AcpRuntimeError("unavailable"))
      connection.close()
      process
        .close()
        .catch((err: unknown) =>
          this.#options.logger.warn({ err, agentId }, "acp.agent.close_failed")
        )
    }
  }

  /** Ends everything the live connection carried. */
  #drop(cause: unknown) {
    this.#live = undefined
    const open = [...this.#open.values()]
    this.#open.clear()
    this.#parents.clear()
    for (const session of open) session.dropped(cause)
  }

  #app(mcp: McpOverAcpProvider) {
    return client({ name: "harness-gw" })
      .onRequest(methods.client.mcp.message, mcp.handleRequest)
      .onNotification(methods.client.session.update, ({ params }) => {
        this.#update(params.sessionId, params.update)
      })
      .onRequest(
        methods.client.session.requestPermission,
        async ({ params, signal }) =>
          (await this.#ask(params.sessionId, (childSessionId) => ({
            kind: "permission",
            params,
            signal,
            ...(childSessionId ? { childSessionId } : {}),
          }))) as RequestPermissionResponse
      )
      .onRequest(
        methods.client.elicitation.create,
        async ({ params, signal }) => {
          const sessionId =
            "sessionId" in params && typeof params.sessionId === "string"
              ? params.sessionId
              : undefined
          if (!sessionId)
            return { action: "decline" } as CreateElicitationResponse
          return (await this.#ask(sessionId, (childSessionId) => ({
            kind: "elicitation",
            params,
            signal,
            ...(childSessionId ? { childSessionId } : {}),
          }))) as CreateElicitationResponse
        }
      )
  }

  #update(sessionId: string, received: SessionUpdate) {
    const update = received as KnownUpdate
    const at = new Date().toISOString()
    const parent = this.#parents.get(sessionId)
    const collecting = this.#collecting.get(parent ?? sessionId)
    if (update.sessionUpdate === "notice") {
      if (!collecting)
        this.#options.noticed(parent ?? sessionId, {
          severity:
            update.severity === "warning" || update.severity === "error"
              ? update.severity
              : "info",
          title: update.title,
          ...(update.description ? { description: update.description } : {}),
        })
      return
    }
    // A Session's own replay also reports its settings and its state.
    const session =
      this.#open.get(parent ?? sessionId) ??
      (collecting instanceof OpenSession ? collecting : undefined)
    if (parent) {
      // A child's own conversation, held beside its parent's.
      ;(session ?? collecting)?.child(sessionId).apply(update, at)
      if (!collecting)
        session?.hears(update, sessionId)?.update(update, sessionId)
      return
    }
    if (collecting) collecting.transcript.apply(update, at)
    if (update.sessionUpdate === "subagent_update")
      this.#parents.set((update as { sessionId: string }).sessionId, sessionId)
    if (!session) {
      if (!collecting && update.sessionUpdate === "session_info_update")
        this.#options.catalogChanged()
      return
    }
    if (!collecting) session.transcript.apply(update, at)
    if (update.sessionUpdate === "user_message") {
      const promptId = promptIdOf(update)
      if (promptId && session.steers.delete(promptId))
        session.transcript.corrected(update.messageId)
      else if (promptId)
        this.#options.promptInserted(session, promptId, update.messageId)
    }
    // A rewind is newer than the pinned SDK's update kinds.
    if ((received.sessionUpdate as string) === "session_rewound")
      session.transcript.rewound(
        (received as unknown as { cursorId: string }).cursorId
      )
    switch (update.sessionUpdate) {
      case "state_update":
        session.state = update.state
        session.background = backgroundOf(update)
        // The agent reports work over before it drops it from the list.
        for (const id of session.outlived.keys())
          if (!session.background.some((item) => workId(item) === id))
            session.outlived.delete(id)
        if (!collecting && !session.listener && works(update.state))
          this.#options.selfStarted(session)
        break
      case "tool_call_update": {
        const timer = TIMER_TOOLS[toolNameOf(update) ?? ""]
        if (timer)
          session.timersUntil = Math.max(
            session.timersUntil,
            this.#options.clock.now() + timer
          )
        break
      }
      case "config_option_update":
        session.configOptions = update.configOptions ?? session.configOptions
        break
      case "available_commands_update":
        session.commands = update.availableCommands ?? session.commands
        break
      case "usage_update":
        session.usage = {
          used: update.used,
          size: update.size,
          ...(update.cost
            ? {
                cost: {
                  amount: update.cost.amount,
                  currency: update.cost.currency,
                },
              }
            : {}),
        }
        break
      case "session_info_update":
        this.#options.catalogChanged()
        break
    }
    if (!collecting) session.hears(update)?.update(update)
  }

  async #ask(
    sessionId: string,
    ask: (childSessionId: string | undefined) => AgentAsk
  ): Promise<unknown> {
    const parent = this.#parents.get(sessionId)
    const session = this.#open.get(parent ?? sessionId)
    if (session && !session.listener) this.#options.selfStarted(session, true)
    const listener = session?.listener
    const value = ask(parent ? sessionId : undefined)
    // With no listener nobody can answer: the agent hears it dismissed.
    return listener ? listener.ask(value) : dismissed(value)
  }
}
