import type { InitializeResponse } from "@agentclientprotocol/sdk/experimental/v2/unstable"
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
import type { HistoryEntry } from "./transcript"

/**
 * MCP Apps for the `acp` runtime. The agent holds the connection to its MCP
 * servers, inside its sandbox, so every read and call of a view goes through
 * it: claude-agent-acp's `_session/mcp/*`, which it advertises as
 * `_meta.mcpApps`. An agent without them has no views.
 */

const ToolsSchema = z.object({
  servers: z.array(
    z.object({
      name: z.string().min(1),
      tools: z.array(
        z.object({
          name: z.string().min(1),
          _meta: z.record(z.string(), z.unknown()).optional(),
        })
      ),
    })
  ),
})

type Server = z.infer<typeof ToolsSchema>["servers"][number]
type Listed = { servers: Promise<readonly Server[]>; at: number }

/** The least time between two reads of one Session's tools after a miss. */
const REFRESH_MS = 30_000

/** The server's name as its tools' canonical names carry it. */
const canonical = (name: string) => name.replace(/[^a-zA-Z0-9_-]/gu, "_")

function servesApps({ _meta }: InitializeResponse) {
  return Boolean((_meta as { mcpApps?: unknown } | null | undefined)?.mcpApps)
}

/** Whether `messages` hold a call that may open a view of the agent's. */
export function callsMcpTools(messages: readonly HistoryEntry[]) {
  return messages.some(
    (message) =>
      message.role !== "activity" &&
      message.content.some(
        (part) =>
          part.type === "tool-call" &&
          part.toolName.startsWith("mcp__") &&
          !part.toolName.startsWith(`mcp__${TOOL_SERVER_NAME}__`)
      )
  )
}

/** The call `toolCallId` names, as the agent stored it. */
export function storedAcpToolCall(
  messages: readonly HistoryEntry[],
  toolCallId: string
): StoredMcpToolCall | undefined {
  for (const message of messages) {
    if (message.role === "activity") continue
    for (const part of message.content) {
      if (part.type !== "tool-call" || part.toolCallId !== toolCallId) continue
      const text = typeof part.result === "string" ? part.result : undefined
      return {
        toolName: part.toolName,
        input: part.args,
        ...(text === undefined
          ? {}
          : { result: resultOf(text, part.isError === true) }),
      }
    }
  }
  return undefined
}

/**
 * The MCP result of a stored call. Claude Code keeps a result's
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
  messages(scope: SessionScope): Promise<readonly HistoryEntry[]>
  /** Starts the idle close of a Session this module opened or used. */
  release(connection: AgentConnection, session: OpenSession): void
  logger: Logger
}>

export type AcpMcpApps = ServerMcpApps & {
  /** Settles once the Agent's tools with views are known, or cannot be. */
  ready(scope: SessionScope): Promise<void>
}

export function createAcpMcpApps(options: AcpMcpAppsOptions): AcpMcpApps {
  // Dials nothing: it holds a page the agent answered to the gateway's rules.
  const rules = createMcpAppClient({ logger: options.logger })
  const listed = new WeakMap<OpenSession, Listed>()
  /** Each Agent's last list, for a Session that is not open. */
  const known = new Map<string, readonly Server[]>()

  /** Sends one request about an open Session, opening it first if needed. */
  async function ask(scope: SessionScope, method: string, params: object) {
    const connection = options.connection(scope.agentId)
    const session = await connection.open(scope.providerSessionId)
    options.release(connection, session)
    return connection.request<unknown>(method, {
      sessionId: session.sessionId,
      ...params,
    })
  }

  async function read(scope: SessionScope): Promise<readonly Server[]> {
    const initialize = await options.connection(scope.agentId).initialized()
    const { servers } = servesApps(initialize)
      ? ToolsSchema.parse(await ask(scope, "_session/mcp/tools", {}))
      : { servers: [] }
    known.set(scope.agentId, servers)
    return servers
  }

  /** The open Session's own list, else the Agent's last one. */
  async function serversOf(scope: SessionScope, refresh = false) {
    const session = options
      .connection(scope.agentId)
      .opened(scope.providerSessionId)
    const held = session && listed.get(session)
    if (held && !(refresh && Date.now() - held.at > REFRESH_MS))
      return held.servers
    const last = known.get(scope.agentId)
    if (!session) return last ?? read(scope)
    const entry: Listed = { servers: read(scope), at: Date.now() }
    listed.set(session, entry)
    entry.servers.catch(() => {
      if (listed.get(session) === entry) listed.delete(session)
    })
    return entry.servers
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

  async function find(endpoint: McpAppEndpoint, refresh = false) {
    const servers = await serversOf(scopeOf(endpoint), refresh)
    return servers.find(({ name }) => canonical(name) === endpoint.name)
  }

  const toolsOf = async (endpoint: McpAppEndpoint, refresh = false) =>
    (await find(endpoint, refresh))?.tools ?? []

  /** One request about the endpoint's server, by the name the agent has. */
  async function relay(
    endpoint: McpAppEndpoint,
    method: "read_resource" | "call_tool",
    params: object
  ) {
    const server = (await find(endpoint))?.name ?? endpoint.name
    return ask(scopeOf(endpoint), `_session/mcp/${method}`, {
      server,
      ...params,
    })
  }

  const host: McpAppHost = {
    tools: (endpoint) => toolsOf(endpoint),
    refreshTools: (endpoint) => toolsOf(endpoint, true),
    // The gateway knows no URL of the server, so its page gets no `domain`.
    appResource: async (endpoint, uri) =>
      rules.relayedAppResource(
        { name: endpoint.name, url: undefined },
        await relay(endpoint, "read_resource", { uri }),
        uri
      ),
    readResource: async (endpoint, uri) =>
      relayedResource(await relay(endpoint, "read_resource", { uri })),
    // The agent reads no resource but a page.
    readFile: () => Promise.reject(new McpAppFileError("unavailable")),
    callTool: async (endpoint, tool, args) =>
      CallToolResultSchema.parse(
        await relay(endpoint, "call_tool", { tool, arguments: args })
      ),
  }

  const apps = createMcpAppsFallback(
    {
      servers: async (scope) =>
        (await serversOf(scope)).map(({ name }) => ({
          name: canonical(name),
          url: endpointUrl(scope),
        })),
      storedCall: async (scope, toolCallId) =>
        storedAcpToolCall(await options.messages(scope), toolCallId),
    },
    host,
    options.logger
  )
  return {
    ...apps,
    ready: (scope) =>
      serversOf(scope).then(
        () => {},
        (err: unknown) =>
          options.logger.warn(
            { err, agentId: scope.agentId },
            "acp.mcp_apps.list_failed"
          )
      ),
  }
}
