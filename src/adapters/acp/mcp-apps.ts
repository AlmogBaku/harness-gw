import {
  RequestError,
  type InitializeResponse,
} from "@agentclientprotocol/sdk/experimental/v2/unstable"
import { z } from "zod"

import type { Logger } from "../../../lifecycle"
import { CallToolResultSchema } from "../../../protocol/mcp-apps"
import type { ServerMcpApps, SessionScope } from "../../core/runtime"
import {
  createMcpAppClient,
  McpAppFileError,
  relayedResource,
  type McpAppEndpoint,
} from "../../mcp-apps/client"
import {
  createMcpAppsFallback,
  type McpAppHost,
  type StoredMcpToolCall,
} from "../../mcp-apps/fallback"
import type { AgentConnection, OpenSession } from "./agent-connection"
import { TOOL_SERVER_NAME } from "./tools"
import type { HistoryEntry, Transcript } from "./transcript"

/**
 * MCP Apps for the `acp` runtime. The agent holds the connection to its MCP
 * servers, inside its sandbox, so every read and call of a view goes through
 * it, by the `_session/mcp/*` contract that agents share: claude-agent-acp
 * #1718 and codex-acp #813. An agent that does not advertise it has no views.
 */

const TOOLS_LIST = "_session/mcp/tools/list"
const TOOLS_CALL = "_session/mcp/tools/call"
const RESOURCES_READ = "_session/mcp/resources/read"

const ToolsSchema = z.object({
  tools: z.array(
    z
      .object({ name: z.string().min(1), ui: z.unknown().optional() })
      .transform(({ name, ui }) => ({ name, _meta: { ui } }))
  ),
})

type Tools = z.infer<typeof ToolsSchema>["tools"]
/** One server's tools, or nothing for a name that is no server's. */
type Listed = { tools: Promise<Tools | undefined>; at: number }

/** The least time between two reads of one server's tools after a miss. */
const REFRESH_MS = 30_000

/** How long a view's call may take: the operator may have to approve it. */
const APPROVED_CALL_MS = 5 * 60_000

/** JSON-RPC's Invalid params, for a server the Session has not. */
const INVALID_PARAMS = -32602
const INTERNAL_ERROR = -32603

function servesApps({ capabilities }: InitializeResponse) {
  return Boolean(
    (capabilities?._meta as { mcpApps?: unknown } | null | undefined)?.mcpApps
  )
}

/**
 * The names the server in `toolName` can have, in the form Claude Code gives
 * them there: `mcp__a__b__c` is a tool of `a` or of `a__b`.
 */
function serverNames(toolName: string): string[] {
  const parts = toolName.split("__").slice(1, -1)
  return toolName.startsWith("mcp__") && parts[0] !== TOOL_SERVER_NAME
    ? parts.map((_part, index) => parts.slice(0, index + 1).join("__"))
    : []
}

/** The servers that calls in `messages` name, whose tools may have views. */
export function calledServers(messages: readonly HistoryEntry[]): string[] {
  return messages.flatMap((message) =>
    message.role === "activity"
      ? []
      : message.content.flatMap((part) =>
          part.type === "tool-call" ? serverNames(part.toolName) : []
        )
  )
}

/** The call `toolCallId` names, as the agent stored it. */
export function storedAcpToolCall(
  transcript: Transcript,
  toolCallId: string
): StoredMcpToolCall | undefined {
  for (const message of transcript.messages()) {
    if (message.role === "activity") continue
    for (const part of message.content) {
      if (part.type !== "tool-call" || part.toolCallId !== toolCallId) continue
      const text = typeof part.result === "string" ? part.result : undefined
      const result =
        CallToolResultSchema.safeParse(transcript.appResult(toolCallId)).data ??
        (text === undefined ? undefined : resultOf(text, part.isError === true))
      return {
        toolName: part.toolName,
        input: part.args,
        ...(result ? { result } : {}),
      }
    }
  }
  return undefined
}

/**
 * The MCP result of a call the agent reported none for, as when it replays
 * its history. Claude Code keeps a result's
 * `structuredContent` as its JSON text alone, so a JSON object is that.
 */
function resultOf(text: string, isError: boolean) {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = undefined
  }
  const structured =
    typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
  return CallToolResultSchema.parse({
    content: [{ type: "text", text }],
    ...(structured ? { structuredContent: parsed } : {}),
    ...(isError ? { isError } : {}),
  })
}

export type AcpMcpAppsOptions = Readonly<{
  connection(agentId: string): AgentConnection
  /** The Session's conversation, read without opening it when it is closed. */
  transcript(scope: SessionScope): Promise<Transcript>
  /** Starts the idle close of a Session this module opened or used. */
  release(connection: AgentConnection, session: OpenSession): void
  logger: Logger
}>

export type AcpMcpApps = ServerMcpApps & {
  /** Settles once the tools of `servers` are known, or cannot be. */
  ready(scope: SessionScope, servers: readonly string[]): Promise<void>
}

export function createAcpMcpApps(options: AcpMcpAppsOptions): AcpMcpApps {
  // Dials nothing: it holds a page the agent answered to the gateway's rules.
  const rules = createMcpAppClient({ logger: options.logger })
  const listed = new WeakMap<OpenSession, Map<string, Listed>>()
  /** The servers each Agent's calls named, with the tools last listed. */
  const known = new Map<string, Map<string, Tools | undefined>>()

  function learn({ agentId }: SessionScope, names: readonly string[]) {
    const servers = known.get(agentId) ?? new Map<string, Tools | undefined>()
    known.set(agentId, servers)
    for (const name of names)
      if (!servers.has(name)) servers.set(name, undefined)
  }

  /** Sends one request about an open Session, opening it first if needed. */
  async function ask(
    scope: SessionScope,
    method: string,
    params: object,
    timeoutMs?: number
  ) {
    const connection = options.connection(scope.agentId)
    const session = await connection.open(scope.providerSessionId)
    options.release(connection, session)
    return connection.request<unknown>(
      method,
      { sessionId: session.sessionId, ...params },
      undefined,
      timeoutMs
    )
  }

  async function read(scope: SessionScope, server: string) {
    const initialize = await options.connection(scope.agentId).initialized()
    if (!servesApps(initialize)) return undefined
    const tools = await ask(scope, TOOLS_LIST, { server }).then(
      (answer) => ToolsSchema.parse(answer).tools,
      (error: unknown) => {
        if (error instanceof RequestError && error.code === INVALID_PARAMS)
          return undefined
        throw error
      }
    )
    if (tools) known.get(scope.agentId)?.set(server, tools)
    else known.get(scope.agentId)?.delete(server)
    return tools
  }

  /** The open Session's own list of a server's tools, else the last one. */
  async function toolsOf(scope: SessionScope, server: string, refresh = false) {
    const session = options
      .connection(scope.agentId)
      .opened(scope.providerSessionId)
    if (!session)
      return known.get(scope.agentId)?.get(server) ?? read(scope, server)
    const lists = listed.get(session) ?? new Map<string, Listed>()
    listed.set(session, lists)
    const held = lists.get(server)
    if (held && !(refresh && Date.now() - held.at > REFRESH_MS))
      return held.tools
    const entry: Listed = { tools: read(scope, server), at: Date.now() }
    lists.set(server, entry)
    entry.tools.catch(() => {
      if (lists.get(server) === entry) lists.delete(server)
    })
    return entry.tools
  }

  /** The servers of the Agent's calls that the Session has. */
  async function serversOf(scope: SessionScope) {
    const names = [...(known.get(scope.agentId)?.keys() ?? [])]
    const tools = await Promise.all(names.map((name) => toolsOf(scope, name)))
    return names.filter((_name, index) => tools[index])
  }

  // The shared host names a server by its endpoint, whose URL here says which
  // Session's agent reaches it; nothing dials it.
  const endpointUrl = ({
    agentId,
    providerSessionId,
    sessionId,
  }: SessionScope) =>
    `acp:${JSON.stringify([agentId, providerSessionId, sessionId])}`
  function scopeOf({ url }: McpAppEndpoint) {
    const [agentId, providerSessionId, sessionId] = JSON.parse(
      url.slice("acp:".length)
    ) as [
      SessionScope["agentId"],
      SessionScope["providerSessionId"],
      SessionScope["sessionId"],
    ]
    return { agentId, providerSessionId, sessionId }
  }

  const toolsAt = async (endpoint: McpAppEndpoint, refresh = false) =>
    (await toolsOf(scopeOf(endpoint), endpoint.name, refresh)) ?? []
  const readAt = (endpoint: McpAppEndpoint, uri: string) =>
    ask(scopeOf(endpoint), RESOURCES_READ, { server: endpoint.name, uri })

  const host: McpAppHost = {
    tools: (endpoint) => toolsAt(endpoint),
    refreshTools: (endpoint) => toolsAt(endpoint, true),
    // The gateway knows no URL of the server, so its page gets no `domain`.
    appResource: async (endpoint, uri) =>
      rules.relayedAppResource(
        { name: endpoint.name, url: undefined },
        await readAt(endpoint, uri),
        uri
      ),
    readResource: async (endpoint, uri) =>
      relayedResource(await readAt(endpoint, uri)),
    // The agent reads no resource but a page.
    readFile: () => Promise.reject(new McpAppFileError("unavailable")),
    // Checked as Claude's own call is, so the operator may have to approve it.
    callTool: async (endpoint, name, args) => {
      const { name: server } = endpoint
      const call = { server, name, arguments: args, checkPermissions: true }
      try {
        return CallToolResultSchema.parse(
          await ask(scopeOf(endpoint), TOOLS_CALL, call, APPROVED_CALL_MS)
        )
      } catch (error) {
        // The tool failed or was denied, which the view should hear.
        if (!(error instanceof RequestError) || error.code !== INTERNAL_ERROR)
          throw error
        return {
          content: [{ type: "text", text: error.message }],
          isError: true,
        }
      }
    },
  }

  const apps = createMcpAppsFallback(
    {
      servers: async (scope) =>
        (await serversOf(scope)).map((name) => ({
          name,
          url: endpointUrl(scope),
        })),
      storedCall: async (scope, toolCallId) => {
        const call = storedAcpToolCall(
          await options.transcript(scope),
          toolCallId
        )
        if (call) learn(scope, serverNames(call.toolName))
        return call
      },
    },
    host,
    options.logger
  )
  return {
    ...apps,
    describe: (scope, call) => {
      learn(scope, serverNames(call.toolName))
      return apps.describe(scope, call)
    },
    serverView: (scope, server, uri) => {
      learn(scope, [server])
      return apps.serverView!(scope, server, uri)
    },
    serverResource: (scope, server, uri) => {
      learn(scope, [server])
      return apps.serverResource!(scope, server, uri)
    },
    ready: (scope, servers) => {
      learn(scope, servers)
      return serversOf(scope).then(
        () => {},
        (err: unknown) =>
          options.logger.warn(
            { err, agentId: scope.agentId },
            "acp.mcp_apps.list_failed"
          )
      )
    },
  }
}
