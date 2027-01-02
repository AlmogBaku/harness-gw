import { z } from "zod"

import type { Logger } from "../../../lifecycle"
import { CallToolResultSchema } from "../../../protocol/mcp-apps"
import { createMcpServerCache } from "../../core/mcp-server-cache"
import type { ServerMcpApps, SessionScope } from "../../core/runtime"
import { logViewOpened } from "../../mcp-apps/audit"
import {
  relayedResource,
  type McpAppClient,
  type McpAppResource,
} from "../../mcp-apps/client"
import { reachableUrl } from "../../mcp-apps/discovery"
import {
  createMcpAppsFallback,
  McpAppNotFoundError,
  McpAppRefusedError,
  type McpAppServer,
} from "../../mcp-apps/fallback"
import { declaredResourceUri, isUiResourceUri } from "../../mcp-apps/policy"
import {
  createMcpToolNames,
  mcpToolCatalog,
  type McpToolNames,
} from "../../mcp-apps/tool-names"
import { bindingRefused } from "./attachment-registry"
import {
  HermesRpcRejectedError,
  HermesUnavailableError,
  type HermesRpcOptions,
  type HermesRpcTransport,
} from "./gateway"
import { MAX_SOCKET_FRAME_BYTES } from "./gateway-socket"
import { HERMES_MCP_TOOL_NAMES } from "./mcp-tool-names"
import { isRecord, parseJson, sessionParams, trimmedText } from "./native"
import { stableNativeId } from "./run-frames"
import { projectHermesToolCall, unwrapToolCall } from "./tool-data"

/**
 * MCP Apps for Hermes, which hosts the views itself
 * (NousResearch/hermes-agent#172057): it hands out a token per view on the
 * call's `tool.complete` and serves `mcp.app.*` for that token over its own MCP
 * connection, and the gateway relays them. Hermes reads nothing but a call's
 * `ui://` resources, so the gateway reads a published Artifact's view and a
 * view's files from their server itself. Names are keyed by profile, which is
 * the Agent id.
 */

/** Hermes' answer to a token it holds no view for: dropped, or never issued. */
const NO_VIEW = 4064
/** Hermes' answer to a view's call of a tool that is not app-visible. */
const NOT_CALLABLE_BY_VIEW = 4030
/** Tokens kept, oldest dropped first; a call past it shows no view. */
const MAX_VIEW_TOKENS = 1024

/** `mcp.app.view`'s answer (`tui_gateway/contracts/mcp_apps.py`). */
const HermesMcpAppViewSchema = z.object({
  status: z.enum(["pending", "result", "cancelled"]),
  arguments: z.record(z.string(), z.unknown()),
  result: CallToolResultSchema.nullish(),
  /** The live MCP `Tool`, whose `_meta.ui.resourceUri` names the view. */
  tool: z.looseObject({ name: z.string() }),
})

/** The part of `tool.complete` that hands out a view's token. */
const ViewTokenEventSchema = z.object({
  type: z.literal("tool.complete"),
  session_id: z.string().min(1),
  payload: z.object({
    tool_id: z.string(),
    mcp_app: z.object({ view_token: z.string().min(1) }),
  }),
})

/** One `/api/mcp/servers` entry, reduced to what decides reachability. */
const HermesMcpServerSchema = z.object({
  name: z.string().min(1),
  transport: z.string(),
  url: z.string().nullish(),
  enabled: z.boolean(),
})

const HermesMcpServersSchema = z.object({ servers: z.array(z.unknown()) })

/**
 * A profile's MCP server, and the URL it registers whether or not the gateway
 * may dial it: the one a view's declared domain is judged by.
 */
export type HermesMcpAppServer = McpAppServer & { registered?: string }

/**
 * Every readable entry, dialable when it is on and on Streamable HTTP.
 */
export function hermesMcpServers(payload: unknown): HermesMcpAppServer[] {
  const { servers } = HermesMcpServersSchema.parse(payload)
  return servers.flatMap((entry) => {
    const server = HermesMcpServerSchema.safeParse(entry)
    if (!server.success) return []
    const { name, transport, url: listed, enabled } = server.data
    const native = {
      name,
      dialable: enabled && transport === "http",
      url: listed,
    }
    const url = reachableUrl(native)
    const registered = reachableUrl({ ...native, dialable: true })
    return [
      { name, ...(url ? { url } : {}), ...(registered ? { registered } : {}) },
    ]
  })
}

/**
 * The native name and arguments of the call `toolCallId` names in `rows`, as
 * Hermes stored them. Hermes stores a call's row before the tool runs
 * (`agent/turn_tool_round.py:118`), so a running call is there too.
 */
function nativeToolCall(rows: readonly unknown[], toolCallId: string) {
  let call: { name: string; arguments: unknown } | undefined
  for (const row of rows) {
    if (
      !isRecord(row) ||
      row.role !== "assistant" ||
      !Array.isArray(row.tool_calls)
    )
      continue
    for (const raw of row.tool_calls) {
      const fn = isRecord(raw) && isRecord(raw.function) ? raw.function : {}
      const name = trimmedText(fn.name)
      if (isRecord(raw) && trimmedText(raw.id) === toolCallId && name)
        call = { name, arguments: fn.arguments }
    }
  }
  return call
}

export type HermesMcpApps = { mcpApps: ServerMcpApps; names: McpToolNames }

/** The socket a view's `mcp.app.*` travel, on its Session's binding. */
export type HermesMcpAppHost = {
  transport: Pick<
    HermesRpcTransport,
    "request" | "subscribeEvents" | "subscribeConnection"
  >
  /** Binds the Session to this socket, resuming it where nothing is bound. */
  attach(scope: SessionScope): Promise<void>
  /** Hermes refused the binding: the next `attach` resumes the Session. */
  invalidate(scope: SessionScope): void
}

/** What the gateway answers itself: the call lookup, and reads Hermes refuses. */
type HermesGatewayReads = Pick<
  ServerMcpApps,
  "toolCall" | "serverView" | "serverResource" | "fileResource"
>

/** A view Hermes read for the gateway from `server`, as a view opens. */
type RelayedView = (
  scope: SessionScope,
  server: string | undefined,
  value: unknown,
  uri: string
) => Promise<McpAppResource>

export function createHermesMcpApps(input: {
  servers: (profile: string) => Promise<unknown>
  /** The first answer `find` gives, reading the Session's raw rows page by page. */
  scanHistory<T>(
    scope: SessionScope,
    find: (rows: readonly unknown[]) => T | undefined
  ): Promise<T | undefined>
  client: McpAppClient
  logger: Logger
  host: HermesMcpAppHost
}): HermesMcpApps {
  const servers = createMcpServerCache<HermesMcpAppServer>(async (profile) =>
    hermesMcpServers(await input.servers(profile))
  )
  const names = createMcpToolNames(
    HERMES_MCP_TOOL_NAMES,
    mcpToolCatalog(servers, input.client)
  )
  const { serverView, serverResource, fileResource } = createMcpAppsFallback(
    {
      servers: (scope) => servers.get(scope.agentId),
      // Asked only whose server a view's file is on.
      async storedCall(scope, toolCallId) {
        const call = await input.scanHistory(scope, (rows) =>
          nativeToolCall(rows, toolCallId)
        )
        if (!call) return undefined
        const resolve = await names.load(scope.agentId)
        const { toolName } = projectHermesToolCall(
          call.name,
          call.arguments,
          resolve
        )
        return { toolName }
      },
    },
    input.client,
    input.logger
  )
  const gateway: HermesGatewayReads = {
    serverView,
    serverResource,
    fileResource,
    // The raw row's own arguments, never the projection the browser reads. A
    // tool-search `tool_call` envelope, which defers MCP tools
    // (`tools/tool_search.py:162`), stands for the one tool it selected.
    async toolCall(scope, toolCallId) {
      const call = await input.scanHistory(scope, (rows) =>
        nativeToolCall(rows, toolCallId)
      )
      const args = call && parseJson(call.arguments)
      if (!call || !isRecord(args)) return undefined
      const tool = unwrapToolCall(call.name, args)
      const split = await names.split(scope.agentId, tool.name)
      return split && { ...split, input: tool.args }
    },
  }
  // Its domain judged as the gateway's own read is, by the URL the profile
  // registers for the server.
  const relayedView: RelayedView = async (scope, server, value, uri) => {
    const listed = await servers.get(scope.agentId).catch(() => [])
    const registered = listed.find(({ name }) => name === server)?.registered
    return input.client.relayedAppResource(
      server === undefined ? undefined : { name: server, url: registered },
      value,
      uri
    )
  }
  return {
    mcpApps: hermesHostedMcpApps(
      input.host,
      gateway,
      relayedView,
      input.logger
    ),
    names,
  }
}

/**
 * Views as Hermes hosts them, each by the token this process saw. A call with
 * none, or whose view Hermes dropped, shows its textual details.
 */
function hermesHostedMcpApps(
  host: HermesMcpAppHost,
  gateway: HermesGatewayReads,
  relayedView: RelayedView,
  logger: Logger
): ServerMcpApps {
  const tokens = new Map<string, string>()
  const key = (sessionId: string, toolCallId: string) =>
    JSON.stringify([sessionId, toolCallId])
  const keyOf = (scope: SessionScope, toolCallId: string) =>
    key(scope.providerSessionId, toolCallId)
  host.transport.subscribeEvents?.((event) => {
    const complete = ViewTokenEventSchema.safeParse(event)
    if (!complete.success) return
    const { session_id, payload } = complete.data
    const toolCallId = stableNativeId(payload.tool_id)
    if (!toolCallId) return
    tokens.set(key(session_id, toolCallId), payload.mcp_app.view_token)
    if (tokens.size > MAX_VIEW_TOKENS)
      tokens.delete(tokens.keys().next().value!)
  })
  // Hermes keeps its views in memory: a restarted one holds none of these.
  host.transport.subscribeConnection?.({ epochChanged: () => tokens.clear() })

  /**
   * One `mcp.app.*` of the call's view, on its Session's binding. A binding
   * Hermes no longer honours refused it before running anything, so the
   * binding is renewed and the request sent once more.
   */
  async function request(
    scope: SessionScope,
    toolCallId: string,
    method: string,
    params: Record<string, unknown>,
    options?: HermesRpcOptions
  ) {
    const token = tokens.get(keyOf(scope, toolCallId))
    if (token === undefined) throw new McpAppNotFoundError()
    for (let attempt = 0; ; attempt += 1) {
      await host.attach(scope)
      try {
        return await host.transport.request(
          method,
          { view_token: token, ...params, ...sessionParams(scope) },
          options
        )
      } catch (error) {
        if (error instanceof HermesRpcRejectedError && error.code === NO_VIEW) {
          tokens.delete(keyOf(scope, toolCallId))
          throw new McpAppNotFoundError()
        }
        if (
          error instanceof HermesRpcRejectedError &&
          error.code === NOT_CALLABLE_BY_VIEW
        )
          throw new McpAppRefusedError()
        if (!bindingRefused(error)) throw error
        host.invalidate(scope)
        if (attempt > 0) throw new HermesUnavailableError({ cause: error })
      }
    }
  }

  /** One `resources/read` on the call's server, held to the gateway's cap. */
  const read = (
    scope: SessionScope,
    toolCallId: string,
    uri: string,
    signal?: AbortSignal
  ) =>
    request(
      scope,
      toolCallId,
      "mcp.app.read_resource",
      { uri },
      { signal, maxResponseBytes: MAX_SOCKET_FRAME_BYTES }
    )

  return {
    ...gateway,
    // Hermes issues a token only for a call whose tool declares a view.
    describe: async (scope, call) => tokens.has(keyOf(scope, call.toolCallId)),
    async open(scope, toolCallId, signal) {
      const [answer, call] = await Promise.all([
        request(scope, toolCallId, "mcp.app.view", {}, { signal }),
        gateway.toolCall?.(scope, toolCallId).catch(() => undefined),
      ])
      const view = HermesMcpAppViewSchema.parse(answer)
      const uri = declaredResourceUri(view.tool)
      if (!uri) throw new McpAppNotFoundError()
      // `mcp.app.view` carries the HTML without the policy it declares.
      const resource = await relayedView(
        scope,
        call?.server,
        await read(scope, toolCallId, uri, signal),
        uri
      )
      logViewOpened(logger, scope, {
        toolCallId,
        ...(call ? { server: call.server } : {}),
        tool: call?.tool ?? view.tool.name,
        ...(resource.csp ? { csp: resource.csp } : {}),
      })
      return {
        ...resource,
        toolInput: view.arguments,
        ...(view.result ? { toolResult: view.result } : {}),
      }
    },
    callTool: async (scope, toolCallId, name, args) =>
      CallToolResultSchema.parse(
        await request(scope, toolCallId, "mcp.app.call_tool", {
          name,
          arguments: args,
        })
      ),
    async readResource(scope, toolCallId, uri) {
      // Refused before asking, as the other runtimes' hosts do.
      if (!isUiResourceUri(uri)) throw new McpAppRefusedError()
      return relayedResource(await read(scope, toolCallId, uri))
    },
  }
}
