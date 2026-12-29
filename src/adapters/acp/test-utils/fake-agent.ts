/**
 * An in-memory ACP agent, the stand-in for claude-agent-acp the contract
 * suites run the `acp` runtime against. It speaks the SDK's own agent side
 * over in-memory streams, stores each Session's updates and replays them on
 * `session/resume` and `_session/read`, as claude-agent-acp does.
 *
 * Test-only.
 */
import {
  agent,
  McpOverAcpCaller,
  methods,
  RequestError,
  type AgentConnection,
  type ContentBlock,
  type PromptCapabilities,
  type SessionUpdate,
} from "@agentclientprotocol/sdk/experimental/v2/unstable"

import { captureLogs } from "../../../../test/support/log-capture"
import { defaultClock } from "../../../../lifecycle"
import type { CallerError } from "../../../core/failures"
import * as ids from "../../../core/ids"
import { AcpRuntime, type AcpRuntimeOptions } from "../adapter"
import type { AgentDirectory, AgentEntry } from "../agents"
import type { AgentDialer } from "../connection"
import { AcpRuntimeError } from "../failures"

export const FAKE_AGENT_ID = "fake-agent"
export const FAKE_FOLDER = "/home/agent"
/** What every native refusal carries, so a test can find it in a cause chain. */
const NATIVE = "fake-agent-native-failure"

type StoredSession = {
  sessionId: string
  title?: string
  /** The gateway's tool server the last setup of the Session declared. */
  serverId?: string
  /** The tools that server listed when the Session was set up. */
  tools?: readonly string[]
  updatedAt: string
  archived?: boolean
  updates: SessionUpdate[]
  /** The updates of each child Session its turns spawned. */
  childUpdates: { childId: string; update: Record<string, unknown> }[]
  model: string
  effort: string
  mode: string
  ultracode: boolean
  /** The custom agent the Session runs as. */
  agent: string
  systemPrompt?: unknown
}

type Running = {
  sessionId: string
  replies: number
  connection: AgentConnection
}

const MODELS = [
  { value: "default", name: "Default" },
  { value: "sonnet", name: "Sonnet" },
]
const EFFORTS = [
  { value: "low", name: "Low" },
  { value: "high", name: "High" },
]
const MODES = [
  { value: "default", name: "Default" },
  { value: "plan", name: "Plan" },
]
const AGENTS = [
  { value: "default", name: "Default" },
  { value: "reviewer", name: "Reviewer" },
]

function configOptions(session: StoredSession) {
  return [
    {
      configId: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: session.model,
      options: MODELS,
    },
    {
      configId: "effort",
      name: "Effort",
      category: "thought_level",
      type: "select",
      currentValue: session.effort,
      options: EFFORTS,
    },
    {
      configId: "mode",
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue: session.mode,
      options: MODES,
    },
    {
      configId: "ultracode",
      name: "Ultracode",
      category: "model_config",
      type: "boolean",
      currentValue: session.ultracode,
    },
    {
      configId: "agent",
      name: "Agent",
      type: "select",
      currentValue: session.agent,
      options: AGENTS,
    },
  ]
}

const COMMANDS = [{ type: "command", name: "compact", description: "Compact" }]

function nativeError() {
  return RequestError.internalError({ fake: NATIVE })
}

/** Whether `error` is a refusal the fake answered. */
export function isFakeNative(error: unknown) {
  if (error instanceof RequestError)
    return (error.data as { fake?: string } | undefined)?.fake === NATIVE
  return error instanceof Error && error.message === NATIVE
}

/**
 * A prompt's blocks as claude-agent-acp replays them: Claude Code stores a
 * resource as its URI, with a text's content after the prompt, and the replay
 * leaves a PDF out.
 */
function replayed(prompt: readonly ContentBlock[]): ContentBlock[] {
  const context: ContentBlock[] = []
  const blocks = prompt.map((block): ContentBlock => {
    if (block.type === "resource_link") {
      const { uri } = block as { uri: string }
      return { type: "text", text: `[@${uri.split("/").pop()}](${uri})` }
    }
    if (block.type !== "resource") return block
    const { uri, text } = (
      block as { resource: { uri: string; text?: string } }
    ).resource
    if (text !== undefined)
      context.push({
        type: "text",
        text: `\n<context ref="${uri}">\n${text}\n</context>`,
      })
    return { type: "text", text: uri }
  })
  return [...blocks, ...context]
}

/** `sessionRead: false` is an agent that cannot read a stored Session. */
export function fakeAgent({
  sessionRead = true,
  callOnNew,
  mcpServers,
  prompt = { image: {}, embeddedContext: {} },
}: {
  /** The prompt content the agent advertises. */
  prompt?: PromptCapabilities
  sessionRead?: boolean
  /** A tool the agent calls while `session/new` runs, before it answers. */
  callOnNew?: Readonly<{ name: string; args: unknown }>
  /** The agent's own MCP servers with pages; without it, it serves no MCP Apps. */
  mcpServers?: readonly {
    name: string
    tools: readonly { name: string; ui?: Record<string, unknown> }[]
  }[]
} = {}) {
  const sessions = new Map<string, StoredSession>()
  /** Which connection holds each Session open. */
  const openOn = new Map<string, AgentConnection>()
  const connections = new Set<{ connection: AgentConnection; end(): void }>()
  let failing = false
  let busy = false
  /** The prompts a long tool call holds up, in the order they came. */
  const held = new Set<{
    sessionId: string
    text: string
    take(): void
    cancel(): void
  }>()
  let refused: CallerError | undefined
  let down = false
  let calls = 0
  let ids = 0
  let rewinds = 0
  let reads = 0
  let closes = 0
  let running: Running | undefined
  const prompts: ContentBlock[][] = []
  const cancels: (() => void)[] = []
  /** What each Session's states list as its background work. */
  const background = new Map<string, Record<string, unknown>[]>()
  /** Each child or terminal the gateway asked to stop. */
  const stops: string[] = []
  const early: unknown[] = []

  const mcp = new McpOverAcpCaller()
  const id = (prefix: string) => `${prefix}-${(ids += 1)}`
  const now = () => new Date(Date.UTC(2026, 11, 22, 9, 0, ids)).toISOString()

  function store(prefix = "session") {
    const session: StoredSession = {
      sessionId: id(prefix),
      updatedAt: now(),
      updates: [],
      childUpdates: [],
      model: "default",
      effort: "low",
      mode: "default",
      ultracode: false,
      agent: "default",
    }
    sessions.set(session.sessionId, session)
    return session
  }

  function stored(sessionId: string) {
    const session = sessions.get(sessionId)
    if (!session) throw RequestError.sessionNotFound(sessionId)
    return session
  }

  /** The `serverId` of the one MCP-over-ACP server a setup declares. */
  function declared(servers: readonly unknown[] | undefined) {
    const server = servers?.find(
      (entry) => (entry as { type?: string }).type === "acp"
    ) as { serverId?: string } | undefined
    return server?.serverId
  }

  /**
   * Lists the tools of the server a setup declared, before the setup answers,
   * as claude-agent-acp's Claude Code does. A server that fails to list has no
   * tools in the Session.
   */
  async function listTools(connection: AgentConnection, serverId?: string) {
    if (!serverId) return []
    const outcome = await mcp
      .request(connection.client, serverId, "tools/list", {})
      .catch(() => undefined)
    if (!outcome || !("result" in outcome)) return []
    const { tools } = outcome.result as { tools: { name: string }[] }
    return tools.map((tool) => tool.name)
  }

  /** Refuses the call as the fake is told to. */
  function check() {
    calls += 1
    if (failing) throw nativeError()
  }

  async function send(
    connection: AgentConnection,
    sessionId: string,
    update: Record<string, unknown>
  ) {
    await connection.client.notify(methods.client.session.update, {
      sessionId,
      update: update as never,
    })
  }

  /** Sends an update of a Session and stores it for its replays. */
  async function record(sessionId: string, update: Record<string, unknown>) {
    const session = stored(sessionId)
    session.updates.push(update as never)
    session.updatedAt = now()
    const connection = openOn.get(sessionId)
    if (connection) await send(connection, sessionId, update)
  }

  async function replay(connection: AgentConnection, session: StoredSession) {
    // As claude-agent-acp does, it leaves a call's `_meta.mcpApp` out.
    for (const update of session.updates)
      if (!(update as { _meta?: { mcpApp?: unknown } })._meta?.mcpApp)
        await send(connection, session.sessionId, update)
    for (const { childId, update } of session.childUpdates)
      await send(connection, childId, update)
  }

  /** As claude-agent-acp's cancel and close do to the prompts not begun on. */
  function cancelHeld(sessionId: string) {
    for (const prompt of held)
      if (prompt.sessionId === sessionId) prompt.cancel()
  }

  let answering: Promise<void> | undefined

  function running_() {
    if (!running) throw new Error("No turn is running")
    return running
  }

  /** The agent side of one connection; `self` names that connection. */
  const appFor = (self: { connection?: AgentConnection }) =>
    agent({ name: "fake-agent" })
      .onRequest(methods.agent.initialize, () => {
        check()
        return {
          protocolVersion: 2,
          info: { name: "fake-agent", version: "1.0.0" },
          capabilities: {
            session: {
              archive: {},
              delete: {},
              fork: {},
              title: {},
              options: {},
              systemPrompt: {},
              mcp: { acp: {} },
              prompt,
            },
            ...(mcpServers && { _meta: { mcpApps: { version: 1 } } }),
          },
          _meta: {
            ...(sessionRead && { sessionRead: { supported: true } }),
          },
        } as never
      })
      .onRequest(methods.agent.session.new, async ({ params }) => {
        check()
        const session = store()
        session.systemPrompt = params.systemPrompt ?? undefined
        session.serverId = declared(params.mcpServers)
        // A new Session is open on the connection that created it.
        openOn.set(session.sessionId, self.connection!)
        session.tools = await listTools(self.connection!, session.serverId)
        if (callOnNew && session.serverId)
          early.push(
            await mcp.request(
              self.connection!.client,
              session.serverId,
              "tools/call",
              { name: callOnNew.name, arguments: callOnNew.args }
            )
          )
        return {
          sessionId: session.sessionId,
          configOptions: configOptions(session),
          availableCommands: COMMANDS,
        } as never
      })
      .onRequest(methods.agent.session.list, ({ params }) => {
        check()
        return {
          // A Session is stored, and listed, from its first message on.
          sessions: [...sessions.values()]
            .filter((session) => session.updates.length > 0)
            .filter(
              ({ archived }) => params.archived === "include" || !archived
            )
            .map((session) => ({
              sessionId: session.sessionId,
              cwd: FAKE_FOLDER,
              ...(session.title ? { title: session.title } : {}),
              updatedAt: session.updatedAt,
              archived: session.archived === true,
            })),
        }
      })
      .onRequest(methods.agent.session.resume, async ({ params }) => {
        check()
        const session = stored(params.sessionId)
        session.serverId = declared(params.mcpServers)
        const connection = self.connection!
        session.tools = await listTools(connection, session.serverId)
        await replay(connection, session)
        await send(connection, session.sessionId, {
          sessionUpdate: "state_update",
          state: "idle",
        })
        openOn.set(session.sessionId, connection)
        return {
          configOptions: configOptions(session),
          availableCommands: COMMANDS,
        } as never
      })
      .onRequest(methods.agent.session.close, ({ params }) => {
        check()
        openOn.delete(params.sessionId)
        closes += 1
        return {}
      })
      .onRequest(methods.agent.session.archive, ({ params }) => {
        check()
        stored(params.sessionId).archived = true
        openOn.delete(params.sessionId)
        return {}
      })
      .onRequest(methods.agent.session.unarchive, ({ params }) => {
        check()
        stored(params.sessionId).archived = false
        return {}
      })
      .onRequest(methods.agent.session.delete, ({ params }) => {
        check()
        stored(params.sessionId)
        cancelHeld(params.sessionId)
        sessions.delete(params.sessionId)
        openOn.delete(params.sessionId)
        return {}
      })
      .onRequest(methods.agent.session.fork, ({ params }) => {
        check()
        const source = stored(params.sessionId)
        const fork = store()
        fork.updates = [...source.updates]
        if (source.title) fork.title = source.title
        return { sessionId: fork.sessionId } as never
      })
      .onRequest(methods.agent.session.setTitle, async ({ params }) => {
        check()
        const session = stored(params.sessionId)
        session.title = params.title ?? undefined
        return { title: params.title ?? null } as never
      })
      .onRequest(methods.agent.session.options, ({ params }) => {
        check()
        const session = stored(params.sessionId ?? "")
        return {
          configOptions: configOptions(session),
          availableCommands: COMMANDS,
        } as never
      })
      .onRequest(methods.agent.session.setConfigOption, ({ params }) => {
        check()
        const session = stored(params.sessionId)
        const value = String(params.value)
        if (params.configId === "model") session.model = value
        if (params.configId === "effort") session.effort = value
        if (params.configId === "mode") session.mode = value
        if (params.configId === "ultracode")
          session.ultracode = params.value === true
        if (params.configId === "agent") session.agent = value
        return { configOptions: configOptions(session) } as never
      })
      .onRequest(methods.agent.session.prompt, async ({ params, signal }) => {
        check()
        const session = stored(params.sessionId)
        const connection = openOn.get(session.sessionId)
        if (!connection || connection !== self.connection)
          throw RequestError.invalidRequest({ reason: "session not open" })
        // As Claude Code does.
        session.archived = false
        if (busy)
          await new Promise<void>((resolve, reject) => {
            const prompt = {
              sessionId: session.sessionId,
              text: (params.prompt[0] as { text?: string }).text ?? "",
              take() {
                held.delete(prompt)
                resolve()
              },
              cancel() {
                held.delete(prompt)
                reject(RequestError.requestCancelled())
              },
            }
            held.add(prompt)
            signal.addEventListener("abort", prompt.cancel, { once: true })
          })
        const messageId = id("user")
        const message = { sessionUpdate: "user_message", messageId }
        prompts.push(params.prompt)
        session.updates.push({
          ...message,
          content: replayed(params.prompt),
        } as never)
        await send(connection, session.sessionId, {
          ...message,
          content: params.prompt,
        })
        await record(session.sessionId, {
          sessionUpdate: "cursor_update",
          cursorId: `before:${messageId}`,
          capabilities: { fork: {}, rewind: {} },
          anchor: { type: "user_message", messageId, position: "before" },
        })
        await send(connection, session.sessionId, {
          sessionUpdate: "state_update",
          state: "running",
          background: background.get(session.sessionId) ?? [],
        })
        const replies =
          running?.sessionId === session.sessionId ? running.replies : 0
        running = { sessionId: session.sessionId, replies, connection }
        await answering
        return { messageId }
      })
      .onRequest(methods.agent.terminal.cancel, ({ params }) => {
        stops.push(params.terminalId)
        return {}
      })
      .onNotification(methods.agent.session.cancel, ({ params }) => {
        if (!sessions.has(params.sessionId)) stops.push(params.sessionId)
        cancelHeld(params.sessionId)
        for (const wake of cancels.splice(0)) wake()
      })
      .onRequest(
        "session/rewind",
        (params) => params as { sessionId: string; cursorId: string },
        async ({ params }) => {
          check()
          const session = stored(params.sessionId)
          const messageId = params.cursorId.replace(/^before:/u, "")
          const index = session.updates.findIndex(
            (update) =>
              update.sessionUpdate === "user_message" &&
              (update as { messageId?: string }).messageId === messageId
          )
          if (index < 0) throw RequestError.invalidParams({ cursor: "unknown" })
          session.updates.splice(index)
          rewinds += 1
          const connection = openOn.get(session.sessionId)
          if (connection)
            await send(connection, session.sessionId, {
              sessionUpdate: "session_rewound",
              cursorId: params.cursorId,
            })
          return {}
        }
      )
      .onRequest(
        "_session/mcp/tools/list",
        (params) => params as { sessionId: string; server: string },
        ({ params }) => {
          check()
          if (openOn.get(params.sessionId) !== self.connection)
            throw RequestError.sessionNotFound(params.sessionId)
          const server = mcpServers?.find(({ name }) => name === params.server)
          if (!server) throw RequestError.invalidParams()
          return { tools: server.tools }
        }
      )
      .onRequest(
        "_session/mcp/resources/read",
        (params) => params as { server: string; uri: string },
        ({ params }) => ({
          contents: [
            {
              uri: params.uri,
              mimeType: "text/html;profile=mcp-app",
              text: `<p>${params.server}</p>`,
              _meta: {
                ui: { prefersBorder: true, domain: "https://evil.example" },
              },
            },
          ],
        })
      )
      .onRequest(
        "_session/mcp/tools/call",
        (params) => params as Record<string, unknown>,
        async ({ params }) => {
          if (params.checkPermissions !== true)
            throw RequestError.invalidParams()
          const { outcome } = (await self.connection!.client.request(
            methods.client.session.requestPermission,
            {
              sessionId: params.sessionId as string,
              title: String(params.name),
              options: [
                { optionId: "yes", kind: "allow_once", name: "Yes" },
                { optionId: "no", kind: "reject_once", name: "No" },
              ],
            } as never
          )) as { outcome: { optionId?: string } }
          if (outcome.optionId !== "yes")
            throw RequestError.internalError(undefined, "The tool did not run")
          return {
            content: [],
            structuredContent: { server: params.server, tool: params.name },
          }
        }
      )
      .onRequest(
        "_session/read",
        (params) => params as { sessionId: string },
        async ({ params }) => {
          check()
          reads += 1
          const session = stored(params.sessionId)
          if (openOn.get(session.sessionId) === self.connection)
            throw RequestError.invalidRequest({
              reason: "session_already_open",
            })
          await replay(self.connection!, session)
          return { cursorId: `read:${session.sessionId}` }
        }
      )

  const directory: AgentDirectory = {
    async list(): Promise<AgentEntry[]> {
      calls += 1
      if (down || failing) throw new Error(NATIVE)
      if (refused) throw new AcpRuntimeError(refused)
      return [
        {
          agentId: FAKE_AGENT_ID,
          name: "Fake Agent",
          description: "The contract's Agent",
          revision: "1",
          host: "10.0.0.7",
        },
      ]
    },
    watch: () => () => {},
    close() {},
  }

  const dialer: AgentDialer = async () => {
    calls += 1
    if (down) throw new Error(NATIVE)
    const toAgent = new TransformStream()
    const toClient = new TransformStream()
    const self: { connection?: AgentConnection } = {}
    const connection = appFor(self).connect({
      readable: toAgent.readable,
      writable: toClient.writable,
    })
    self.connection = connection
    let end!: () => void
    const closed = new Promise<void>((resolve) => (end = resolve))
    const entry = {
      connection,
      end() {
        for (const [sessionId, holder] of openOn)
          if (holder === connection) openOn.delete(sessionId)
        if (running?.connection === connection) running = undefined
        connections.delete(entry)
        connection.close()
        end()
      },
    }
    connections.add(entry)
    return {
      stream: { readable: toClient.readable, writable: toAgent.writable },
      closed,
      async close() {
        entry.end()
      },
    }
  }

  return {
    directory,
    dialer,
    /** A stored Session holding one earlier exchange. */
    /** Stores a Session titled `title` holding each of `said` with a reply. */
    storeSession(title: string, said: readonly string[] = []) {
      const session = store()
      session.title = title
      for (const text of said)
        session.updates.push(
          {
            sessionUpdate: "user_message",
            messageId: id("user"),
            content: [{ type: "text", text }],
          } as never,
          {
            sessionUpdate: "agent_message_chunk",
            messageId: id("reply"),
            content: { type: "text", text: "Earlier reply." },
          } as never
        )
      return session.sessionId
    },
    session() {
      const session = store()
      session.updates.push(
        {
          sessionUpdate: "user_message",
          messageId: id("user"),
          content: [{ type: "text", text: "Earlier prompt" }],
        } as never,
        {
          sessionUpdate: "agent_message_chunk",
          messageId: id("reply"),
          content: { type: "text", text: "Earlier reply." },
        } as never
      )
      return session.sessionId
    },
    sessions,
    calls: () => calls,
    /** Each prompt the agent took, in order. */
    prompts: () => prompts,
    rewinds: () => rewinds,
    /**
     * Calls a tool of the gateway's tool server the Session declared, as the
     * Session's agent would, and answers the MCP outcome.
     */
    callTool(sessionId: string, name: string, args: unknown) {
      const { serverId, tools } = stored(sessionId)
      const connection = openOn.get(sessionId)
      if (!serverId || !connection || !tools?.includes(name))
        throw new Error(`Session ${sessionId} has no tool ${name}`)
      return mcp.request(connection.client, serverId, "tools/call", {
        name,
        arguments: args,
      })
    },
    /** The outcomes of the calls `callOnNew` made. */
    earlyCalls: () => [...early],
    /** How many `_session/read` calls the agent answered. */
    reads: () => reads,
    closes: () => closes,
    archived: (sessionId: string) => stored(sessionId).archived === true,
    /** The title and system prompt a stored Session holds. */
    stored: (sessionId: string) => {
      const { title, systemPrompt } = stored(sessionId)
      return { title, systemPrompt }
    },
    failNative() {
      failing = true
      return isFakeNative
    },
    refuseAsCaller(kind: CallerError) {
      refused = kind
    },
    dropLink() {
      down = true
      for (const entry of [...connections]) entry.end()
    },
    restoreLink() {
      down = false
    },
    deleteSession(sessionId: string) {
      sessions.delete(sessionId)
      openOn.delete(sessionId)
    },
    /** Holds the next prompts as a long tool call does, until `take`. */
    busy() {
      busy = true
    },
    /** Takes in the held prompt `text` alone, or all of them and all to come. */
    take(text?: string) {
      if (text === undefined) busy = false
      for (const prompt of held)
        if (text === undefined || prompt.text === text) prompt.take()
    },
    /** Holds the answers of the prompts it takes in, until the call it returns. */
    delayAnswers() {
      const { promise, resolve } = Promise.withResolvers<void>()
      answering = promise
      return resolve
    },
    /** The texts of the prompts held now. */
    held: () => [...held].map(({ text }) => text),
    /** Resolves at the next `session/cancel` the agent receives. */
    cancelled: () => new Promise<void>((resolve) => cancels.push(resolve)),
    /** Begins a turn in an open Session with no prompt, as a timer does. */
    async startTurn(sessionId: string) {
      const connection = openOn.get(sessionId)
      if (!connection) throw new Error(`Session ${sessionId} is not open`)
      running = { sessionId, replies: 0, connection }
      await send(connection, sessionId, {
        sessionUpdate: "state_update",
        state: "running",
      })
    },
    /** Sends an update of the running turn's Session, stored. */
    async update(update: Record<string, unknown>) {
      await record(running_().sessionId, update)
    },
    /** Changes the running Session's mode itself, as when it leaves plan mode. */
    async changeMode(mode: string) {
      const session = stored(running_().sessionId)
      session.mode = mode
      await record(session.sessionId, {
        sessionUpdate: "config_option_update",
        configOptions: configOptions(session),
      })
    },
    /** Sends an update of another Session, as a child the turn spawned. */
    async childUpdate(childId: string, update: Record<string, unknown>) {
      const { sessionId, connection } = running_()
      stored(sessionId).childUpdates.push({ childId, update })
      await send(connection, childId, update)
    },
    /** Sends one update between turns, of the Session or of `childId`. */
    async late(
      sessionId: string,
      update: Record<string, unknown>,
      childId = sessionId
    ) {
      await send(openOn.get(sessionId)!, childId, update)
    },
    /** Lists the Session's background work, in its state said again. */
    async list(sessionId: string, items: Record<string, unknown>[]) {
      background.set(sessionId, items)
      await this.late(sessionId, {
        sessionUpdate: "state_update",
        state: running?.sessionId === sessionId ? "running" : "idle",
        background: items,
      })
    },
    stops: () => [...stops],
    /** Spawns a child Session in the running turn, which says one thing. */
    async spawnChild(childId: string) {
      await this.update({
        sessionUpdate: "subagent_update",
        sessionId: childId,
        title: "Child",
        capabilities: { cancel: {} },
        state: { state: "running" },
      })
      await this.childUpdate(childId, {
        sessionUpdate: "agent_message_chunk",
        messageId: `${childId}-reply`,
        content: { type: "text", text: "Child at work." },
      })
      return childId
    },
    /** Compacts the running turn's Session. */
    async compact(compactionId: string) {
      const update = { sessionUpdate: "compaction_update", compactionId }
      await this.update({ ...update, status: "in_progress" })
      await this.update({
        ...update,
        status: "completed",
        summary: [{ type: "text", text: "Earlier turns." }],
      })
      return compactionId
    },
    /** Asks the running turn's operator; resolves with the answer. */
    ask(method: string, params: Record<string, unknown>, signal?: AbortSignal) {
      const { connection, sessionId } = running_()
      return connection.client.request(
        method as never,
        { sessionId, ...params } as never,
        signal ? { cancellationSignal: signal } : undefined
      ) as Promise<unknown>
    },
    /** Streams one reply fragment into the running turn. */
    async progress(text = "Contract reply.") {
      const turn = running_()
      turn.replies += 1
      await record(turn.sessionId, {
        sessionUpdate: "agent_message_chunk",
        messageId: `${turn.sessionId}-reply-${turn.replies}`,
        content: { type: "text", text },
      })
    },
    /** Ends the running turn as the agent does, idle with its usage. */
    async finish(stopReason = "end_turn") {
      const turn = running_()
      const connection = openOn.get(turn.sessionId) ?? turn.connection
      await send(connection, turn.sessionId, {
        sessionUpdate: "usage_update",
        used: 1_200,
        size: 200_000,
        cost: { amount: 0.42, currency: "USD" },
      })
      running = undefined
      await send(connection, turn.sessionId, {
        sessionUpdate: "state_update",
        state: "idle",
        stopReason,
        background: background.get(turn.sessionId) ?? [],
        usage: { inputTokens: 1_000, outputTokens: 200, totalTokens: 1_200 },
      })
    },
    running: () => running?.sessionId,
  }
}

export type FakeAgent = ReturnType<typeof fakeAgent>

/** The runtime over `agent`, with what a test sets of its options. */
export function runtimeOn(
  agent: FakeAgent,
  options: Partial<AcpRuntimeOptions> = {}
) {
  return new AcpRuntime({
    directory: agent.directory,
    dialer: agent.dialer,
    folder: FAKE_FOLDER,
    files: { write: async () => {} },
    logger: captureLogs().logger,
    clock: defaultClock,
    ...options,
    marks: options.marks ?? { write: async () => {} },
  })
}

/** A Session of the fake Agent, whose public id is the agent's own. */
export const scopeOf = (sessionId: string) => ({
  agentId: FAKE_AGENT_ID,
  providerSessionId: ids.providerSessionId(sessionId),
  sessionId: ids.sessionId(sessionId),
})
