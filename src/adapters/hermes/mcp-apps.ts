import { z } from "zod"

import type { Logger } from "../../../lifecycle"
import type { CallToolResult } from "../../../protocol/mcp-apps"
import { CallToolResultSchema } from "../../../protocol/mcp-apps"
import { createMcpServerCache } from "../../core/mcp-server-cache"
import type {
  ServerMcpApps,
  ServerMcpAppView,
  SessionScope,
} from "../../core/runtime"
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
  McpAppUnsupportedError,
  type McpAppServer,
  type StoredMcpToolCall,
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
import {
  isRecord,
  parseJson,
  sessionParams,
  trimmedText,
  unwrappedToolText,
} from "./native"
import { stableNativeId } from "./run-frames"
import { projectHermesToolCall, unwrapToolCall } from "./tool-data"

/**
 * MCP Apps for Hermes. A Hermes that hosts views itself
 * (NousResearch/hermes-agent#172057) hands out a token per view on the call's
 * `tool.complete`, and serves `mcp.app.*` for that token over its own MCP
 * connection, so a view reaches whatever server the call ran on. For a call
 * with no token, the gateway reaches a profile's MCP servers itself, without
 * credentials or with headers the operator configured. Names are keyed by
 * profile, which is the Agent id.
 */

/** Hermes' answer to a token it holds no view for: dropped, or never issued. */
const NO_VIEW = 4064
/** Hermes' answer to a view's call of a tool that is not app-visible. */
const NOT_CALLABLE_BY_VIEW = 4030
/** Tokens kept, oldest dropped first; a call past it is the fallback's. */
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
 * Rebuilds the `CallToolResult` Hermes stored as handler JSON: `{error}` for a
 * failure, else `result` (text, or the structured content when the text was
 * empty) with optional `structuredContent` and `_meta`.
 */
export function storedHermesToolResult(
  stored: unknown,
  isError: boolean
): CallToolResult | undefined {
  const content = unwrappedToolText(stored)
  const parsed = parseJson(content)
  const text = typeof content === "string" ? content : undefined
  if (!isRecord(parsed))
    return text === undefined
      ? undefined
      : { content: [{ type: "text", text }], ...(isError ? { isError } : {}) }
  if (isError || (typeof parsed.error === "string" && !("result" in parsed)))
    return {
      content: [
        {
          type: "text",
          text: typeof parsed.error === "string" ? parsed.error : (text ?? ""),
        },
      ],
      isError: true,
    }
  const result = parsed.result
  const structuredContent = isRecord(parsed.structuredContent)
    ? parsed.structuredContent
    : isRecord(result)
      ? result
      : undefined
  const candidate = {
    content:
      typeof result === "string" && result
        ? [{ type: "text", text: result }]
        : [],
    ...(structuredContent ? { structuredContent } : {}),
    ...(isRecord(parsed._meta) ? { _meta: parsed._meta } : {}),
  }
  const valid = CallToolResultSchema.safeParse(candidate)
  return valid.success ? valid.data : undefined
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

/** The call only if this Session's own rows hold it. */
function storedCall(
  rows: readonly unknown[],
  toolCallId: string,
  resolve: ReturnType<McpToolNames["resolver"]>
): StoredMcpToolCall | undefined {
  const call = nativeToolCall(rows, toolCallId)
  if (!call) return undefined
  let result: CallToolResult | undefined
  for (const row of rows)
    if (
      isRecord(row) &&
      row.role === "tool" &&
      trimmedText(row.tool_call_id ?? row.toolCallId) === toolCallId
    )
      result = storedHermesToolResult(
        row.content ?? row.result,
        row.is_error === true
      )
  // The view receives the arguments the browser already reads, redacted.
  const projected = projectHermesToolCall(call.name, call.arguments, resolve)
  return {
    toolName: projected.toolName,
    input: isRecord(projected.args) ? projected.args : {},
    ...(result ? { result } : {}),
  }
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
  const fallback = createMcpAppsFallback(
    {
      servers: (scope) => servers.get(scope.agentId),
      // A long Session's call sits pages past the newest one. Its result is
      // stored after it, so the pages read up to the call's hold that too.
      async storedCall(scope, toolCallId) {
        let read: readonly unknown[] = []
        const rows = await input.scanHistory(scope, (page) => {
          read = [...page, ...read]
          return nativeToolCall(page, toolCallId) && read
        })
        const resolve = await names.load(scope.agentId)
        return rows && storedCall(rows, toolCallId, resolve)
      },
    },
    input.client,
    input.logger
  )
  const gateway: ServerMcpApps = {
    ...fallback,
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
 * Views as Hermes hosts them, over its own MCP connection, for each call whose
 * token this process saw; as `gateway` hosts them for any other: an older
 * Hermes', or one Hermes no longer holds. Every other operation is the
 * gateway's.
 */
function hermesHostedMcpApps(
  host: HermesMcpAppHost,
  gateway: ServerMcpApps,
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

  /** Hermes' own view of the call; the gateway's, where Hermes holds none. */
  async function hosted<T>(
    scope: SessionScope,
    toolCallId: string,
    native: (token: string) => Promise<T>,
    own: () => Promise<T>
  ) {
    const token = tokens.get(keyOf(scope, toolCallId))
    if (token !== undefined)
      try {
        return await native(token)
      } catch (error) {
        // Hermes looks the token up before it runs anything, so `own` repeats
        // no call.
        if (
          !(error instanceof HermesRpcRejectedError) ||
          error.code !== NO_VIEW
        )
          throw error
        tokens.delete(keyOf(scope, toolCallId))
      }
    return own()
  }

  /**
   * One `mcp.app.*` of the view `token` names, on its Session's binding. A
   * binding Hermes no longer honours refused it before running anything, so
   * the binding is renewed and the request sent once more.
   */
  async function request(
    scope: SessionScope,
    token: string,
    method: string,
    params: Record<string, unknown>,
    options?: HermesRpcOptions
  ) {
    for (let attempt = 0; ; attempt += 1) {
      await host.attach(scope)
      try {
        return await host.transport.request(
          method,
          { view_token: token, ...params, ...sessionParams(scope) },
          options
        )
      } catch (error) {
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
  const read = async (
    scope: SessionScope,
    token: string,
    uri: string,
    signal?: AbortSignal
  ) =>
    request(
      scope,
      token,
      "mcp.app.read_resource",
      { uri },
      { signal, maxResponseBytes: MAX_SOCKET_FRAME_BYTES }
    )

  return {
    ...gateway,
    // Hermes issues a token only for a call whose tool declares a view.
    describe: async (scope, call) =>
      tokens.has(keyOf(scope, call.toolCallId)) ||
      gateway.describe(scope, call),
    open: (scope, toolCallId, signal) =>
      hosted<ServerMcpAppView>(
        scope,
        toolCallId,
        async (token) => {
          const [answer, call] = await Promise.all([
            request(scope, token, "mcp.app.view", {}, { signal }),
            gateway.toolCall?.(scope, toolCallId).catch(() => undefined),
          ])
          const view = HermesMcpAppViewSchema.parse(answer)
          const uri = declaredResourceUri(view.tool)
          if (!uri) throw new McpAppNotFoundError()
          // `mcp.app.view` carries the HTML without the policy it declares.
          const resource = await relayedView(
            scope,
            call?.server,
            await read(scope, token, uri, signal),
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
        () => gateway.open(scope, toolCallId, signal)
      ),
    callTool: (scope, toolCallId, name, args) =>
      hosted(
        scope,
        toolCallId,
        async (token) =>
          CallToolResultSchema.parse(
            await request(scope, token, "mcp.app.call_tool", {
              name,
              arguments: args,
            })
          ),
        () => gateway.callTool(scope, toolCallId, name, args)
      ),
    readResource: (scope, toolCallId, uri) =>
      hosted(
        scope,
        toolCallId,
        async (token) => {
          // A view reads only its own server's views, as the gateway's own host.
          if (!isUiResourceUri(uri)) throw new McpAppRefusedError()
          return relayedResource(await read(scope, token, uri))
        },
        () => gateway.readResource(scope, toolCallId, uri)
      ),
    // Hermes takes no prompt context its transcript leaves out.
    updateModelContext: () => Promise.reject(new McpAppUnsupportedError()),
  }
}
