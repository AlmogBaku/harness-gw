import type { Tool } from "@modelcontextprotocol/client"

import type { Logger } from "../../lifecycle"
import type { CallToolResult } from "../../protocol/mcp-apps"
import { serverAllowed } from "../core/app-files"
import { isAosToolName, isAosUiServerName } from "../core/aos-tool-names"
import type {
  LiveMcpToolCall,
  ServerMcpApps,
  SessionScope,
} from "../core/runtime"
import { logViewOpened } from "./audit"
import type { McpAppClient, McpAppEndpoint } from "./client"
import {
  declaredResourceUri,
  isAppVisible,
  isUiResourceUri,
  splitCanonicalMcpName,
} from "./policy"

/**
 * The gateway-side MCP Apps host for a runtime that keeps no UI resources of its
 * own. It reaches the MCP server itself, so it serves only servers the gateway
 * can connect to: one that serves its views without credentials, or one the
 * operator configured headers for. An adapter sets `url` for each it may try.
 */

/** One MCP server the runtime's native config registers. */
export type McpAppServer = {
  name: string
  /** A Streamable HTTP endpoint the gateway may connect to; absent otherwise. */
  url?: string
}

/** A tool call as the runtime stored it in the Session's own history. */
export type StoredMcpToolCall = {
  /** Canonical: `mcp__<server>__<tool>`, or a bare `aos-ui` tool. */
  toolName: string
  /** Absent while a running call's arguments are still streaming. */
  input?: Record<string, unknown>
  result?: CallToolResult
}

/** What an adapter answers for; everything else is provider-neutral. */
export type McpAppsSource = {
  servers(scope: SessionScope): Promise<readonly McpAppServer[]>
  /** The call only if this Session's own history holds it. */
  storedCall(
    scope: SessionScope,
    toolCallId: string
  ): Promise<StoredMcpToolCall | undefined>
}

/** Unknown call, another Session's call, or a call with no reachable view. */
export class McpAppNotFoundError extends Error {
  constructor() {
    super("MCP App not found")
    this.name = "McpAppNotFoundError"
  }
}

/** A view asked for a tool or resource outside what its own server grants. */
export class McpAppRefusedError extends Error {
  constructor() {
    super("MCP App request refused")
    this.name = "McpAppRefusedError"
  }
}

/** A view asked for what this runtime does not do, such as feeding its model. */
export class McpAppUnsupportedError extends Error {
  constructor() {
    super("MCP App request unsupported")
    this.name = "McpAppUnsupportedError"
  }
}

type Resolved = { endpoint: McpAppEndpoint; server: string; tool: string }

/**
 * The running calls the fallback remembers: the newest 32 of each of the 8
 * Sessions it heard from most recently, 256 at most.
 */
const MAX_LIVE_SESSIONS = 8
const MAX_LIVE_CALLS_PER_SESSION = 32

/** Drops the entry inserted first once `map` holds more than `limit`. */
function trim(map: Map<string, unknown>, limit: number) {
  if (map.size > limit) map.delete(map.keys().next().value!)
}

/**
 * The server and tool a canonical name refers to. A bare `aos-ui` tool belongs
 * to whichever configured server is named `aos-ui` (or `aos_ui`).
 */
function splitToolName(
  toolName: string,
  serverNames: readonly string[]
): { server: string; tool: string } | undefined {
  if (!isAosToolName(toolName))
    return splitCanonicalMcpName(toolName, serverNames)
  const server = serverNames.find(isAosUiServerName)
  return server === undefined ? undefined : { server, tool: toolName }
}

/** What reaches a server: the gateway's own client, or a runtime's relay. */
export type McpAppHost = Pick<
  McpAppClient,
  "appResource" | "readResource" | "readFile" | "callTool"
> &
  Record<
    "tools" | "refreshTools",
    (server: McpAppEndpoint) => Promise<readonly Pick<Tool, "name" | "_meta">[]>
  >

export function createMcpAppsFallback(
  source: McpAppsSource,
  client: McpAppHost,
  logger: Logger
): ServerMcpApps {
  /** Flagged calls of running turns, keyed by Session then toolCallId. */
  const live = new Map<string, Map<string, StoredMcpToolCall>>()
  const sessionKey = (agentId: string, providerSessionId: string) =>
    JSON.stringify([agentId, providerSessionId])

  async function resolveServer(
    scope: SessionScope,
    toolName: string
  ): Promise<Resolved | undefined> {
    const servers = await source.servers(scope)
    const split = splitToolName(
      toolName,
      servers.map(({ name }) => name)
    )
    const url = split && servers.find(({ name }) => name === split.server)?.url
    return split && url
      ? { endpoint: { name: split.server, url }, ...split }
      : undefined
  }

  async function findTool(
    endpoint: McpAppEndpoint,
    name: string
  ): Promise<Pick<Tool, "name" | "_meta"> | undefined> {
    const match = (tools: readonly Pick<Tool, "name" | "_meta">[]) =>
      tools.find((tool) => tool.name === name)
    return (
      match(await client.tools(endpoint)) ??
      match(await client.refreshTools(endpoint))
    )
  }

  /**
   * Native first: a stored result that names its view is authoritative, and
   * only a result without one falls back to the server's `tools/list`.
   */
  async function viewUri(
    resolved: Resolved,
    result: unknown
  ): Promise<string | undefined> {
    return (
      declaredResourceUri(result) ??
      declaredResourceUri(await findTool(resolved.endpoint, resolved.tool))
    )
  }

  /**
   * The server this Session's Agent names `server` (`aos-ui` also matching
   * `aos_ui`), read without a tool call.
   */
  async function namedServer(
    scope: SessionScope,
    server: string
  ): Promise<McpAppEndpoint> {
    const found = (await source.servers(scope)).find(({ name }) =>
      serverAllowed([server], name)
    )
    if (!found?.url) throw new McpAppNotFoundError()
    return { name: found.name, url: found.url }
  }

  /** `namedServer`, for one of its `ui://` resources. */
  async function namedUiServer(
    scope: SessionScope,
    server: string,
    uri: string
  ): Promise<McpAppEndpoint> {
    if (!isUiResourceUri(uri)) throw new McpAppRefusedError()
    return namedServer(scope, server)
  }

  /** The stored call, else the running one this Session's own run reported. */
  async function owned(scope: SessionScope, toolCallId: string) {
    const call =
      (await source.storedCall(scope, toolCallId)) ??
      live
        .get(sessionKey(scope.agentId, scope.providerSessionId))
        ?.get(toolCallId)
    const resolved = call && (await resolveServer(scope, call.toolName))
    if (!call || !resolved) throw new McpAppNotFoundError()
    return { call, resolved }
  }

  /**
   * What one view request reached upstream; never its arguments, and of a
   * file address only its path, never the token in its query. A read without a
   * tool call logs no `toolCallId`.
   */
  function logged(
    scope: SessionScope,
    toolCallId: string | undefined,
    resolved: Pick<Resolved, "server">,
    fields: {
      operation: "open" | "tools/call" | "resources/read"
      tool?: string
      uri?: string
      path?: string
    }
  ) {
    logger.info(
      {
        agentId: scope.agentId,
        sessionId: scope.sessionId,
        ...(toolCallId === undefined ? {} : { toolCallId }),
        server: resolved.server,
        ...fields,
      },
      "mcp_app.upstream"
    )
  }

  return {
    observe(scope, { toolCallId, ...call }: LiveMcpToolCall) {
      const key = sessionKey(scope.agentId, scope.providerSessionId)
      const session = live.get(key) ?? new Map<string, StoredMcpToolCall>()
      const known = session.get(toolCallId)
      const input = call.input ?? known?.input
      const result = call.result ?? known?.result
      // Re-inserted, so the oldest call and the Session heard from least
      // recently are the ones dropped.
      session.delete(toolCallId)
      session.set(toolCallId, {
        toolName: call.toolName,
        ...(input ? { input } : {}),
        ...(result ? { result } : {}),
      })
      trim(session, MAX_LIVE_CALLS_PER_SESSION)
      live.delete(key)
      live.set(key, session)
      trim(live, MAX_LIVE_SESSIONS)
    },
    async describe(scope, call) {
      try {
        const resolved = await resolveServer(scope, call.toolName)
        return Boolean(resolved && (await viewUri(resolved, call.result)))
      } catch {
        return false
      }
    },
    async open(scope, toolCallId) {
      const { call, resolved } = await owned(scope, toolCallId)
      const uri = await viewUri(resolved, call.result)
      if (!uri) throw new McpAppNotFoundError()
      logged(scope, toolCallId, resolved, {
        operation: "open",
        tool: resolved.tool,
        uri,
      })
      const resource = await client.appResource(resolved.endpoint, uri)
      logViewOpened(logger, scope, {
        toolCallId,
        server: resolved.server,
        tool: resolved.tool,
        ...(resource.csp ? { csp: resource.csp } : {}),
      })
      return {
        ...resource,
        ...(call.input ? { toolInput: call.input } : {}),
        ...(call.result ? { toolResult: call.result } : {}),
      }
    },
    async callTool(scope, toolCallId, name, args) {
      const { resolved } = await owned(scope, toolCallId)
      const tool = await findTool(resolved.endpoint, name)
      if (!tool || !isAppVisible(tool)) throw new McpAppRefusedError()
      logged(scope, toolCallId, resolved, {
        operation: "tools/call",
        tool: name,
      })
      return client.callTool(resolved.endpoint, name, args)
    },
    async readResource(scope, toolCallId, uri) {
      const { resolved } = await owned(scope, toolCallId)
      if (!isUiResourceUri(uri)) throw new McpAppRefusedError()
      logged(scope, toolCallId, resolved, { operation: "resources/read", uri })
      return client.readResource(resolved.endpoint, uri)
    },
    async serverView(scope, server, uri) {
      const endpoint = await namedUiServer(scope, server, uri)
      logged(
        scope,
        undefined,
        { server: endpoint.name },
        { operation: "open", uri }
      )
      const resource = await client.appResource(endpoint, uri)
      logViewOpened(logger, scope, {
        server: endpoint.name,
        ...(resource.csp ? { csp: resource.csp } : {}),
      })
      return resource
    },
    async serverResource(scope, server, uri) {
      const endpoint = await namedUiServer(scope, server, uri)
      logged(
        scope,
        undefined,
        { server: endpoint.name },
        { operation: "resources/read", uri }
      )
      return client.readResource(endpoint, uri)
    },
    async fileResource(scope, owner, uri, signal) {
      const toolCallId = "toolCallId" in owner ? owner.toolCallId : undefined
      const endpoint =
        "toolCallId" in owner
          ? (await owned(scope, owner.toolCallId)).resolved.endpoint
          : await namedServer(scope, owner.server)
      logged(
        scope,
        toolCallId,
        { server: endpoint.name },
        { operation: "resources/read", path: new URL(uri).pathname }
      )
      return client.readFile(endpoint, uri, signal)
    },
    reportSessionGone(agentId, providerSessionId) {
      live.delete(sessionKey(agentId, providerSessionId))
    },
  }
}
