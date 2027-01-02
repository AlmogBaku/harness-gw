import { describe, expect, it, vi } from "vitest"

import { mcpAppStableOriginKey } from "../../../protocol/node"
import { captureLogs } from "../../../test/support/log-capture"
import * as ids from "../../core/ids"
import { createMcpAppClient, type McpAppClient } from "../../mcp-apps/client"
import {
  McpAppNotFoundError,
  McpAppRefusedError,
} from "../../mcp-apps/fallback"
import { MCP_APP_MIME_TYPE } from "../../mcp-apps/policy"
import { HermesServerAdapter } from "./adapter"
import { HermesRpcRejectedError } from "./gateway"
import { createHermesMcpApps } from "./mcp-apps"
import {
  fakeHermes,
  fakeHermesGateway,
  PROJECT_FOLDER,
} from "./test-utils/fake-hermes"
import {
  gatewayRefusal,
  rpcRouter,
  type RpcHandler,
} from "./test-utils/rpc-router"

/**
 * The call lookup of a Hermes runtime that has just started, over one fake
 * Hermes whose profile configures `servers`, reading two raw rows a page.
 */
function lookup(...servers: string[]) {
  const hermes = fakeHermes()
  for (const server of servers) hermes.addMcpServer(server)
  const { logger } = captureLogs()
  const adapter = new HermesServerAdapter(fakeHermesGateway(hermes, logger), {
    log: logger,
    mcp: { client: createMcpAppClient(), logger },
    rawHistoryPage: 2,
  })
  return {
    hermes,
    toolCall: (toolCallId: string) =>
      adapter.mcpApps!.toolCall!(hermes.scope, toolCallId),
  }
}

describe("the Hermes MCP tool-call lookup", () => {
  const input = { path: `${PROJECT_FOLDER}/report.md`, title: "Report" }

  it("splits a running call's name by its longest server, right after a restart", async () => {
    const { hermes, toolCall } = lookup("a", "a__b")
    hermes.storeToolCall("call-1", "mcp__a__b__c", input)

    await expect(toolCall("call-1")).resolves.toEqual({
      server: "a__b",
      tool: "c",
      input,
    })
  })

  it("finds a call past the first page of raw rows", async () => {
    const { hermes, toolCall } = lookup("aos-ui")
    hermes.storeToolCall("call-1", "mcp__aos_ui__present_artifact", input)
    hermes.storeToolCall("call-2", "mcp__aos_ui__render_chart", {})
    hermes.storeToolCall("call-3", "mcp__aos_ui__render_chart", {})

    await expect(toolCall("call-1")).resolves.toEqual({
      server: "aos-ui",
      tool: "present_artifact",
      input,
    })
  })

  it("reads a tool-search call as the one tool it selected", async () => {
    const { hermes, toolCall } = lookup("aos-ui")
    hermes.storeToolCall("call-1", "tool_call", {
      calls: [{ name: "mcp__aos_ui__present_artifact", arguments: input }],
    })

    await expect(toolCall("call-1")).resolves.toEqual({
      server: "aos-ui",
      tool: "present_artifact",
      input,
    })
  })

  it.each([
    ["an id the Session lacks", "call-unknown"],
    ["a call no server's name matches", "call-1"],
  ])("returns nothing for %s", async (_case, toolCallId) => {
    const { hermes, toolCall } = lookup("aos-ui")
    hermes.storeToolCall("call-1", "mcp__search__query", input)
    hermes.storeToolCall("call-2", "mcp__aos_ui__present_artifact", input)

    await expect(toolCall(toolCallId)).resolves.toBeUndefined()
  })
})

const VIEW_URI = "ui://weather/forecast"
const scope = {
  agentId: "researcher",
  providerSessionId: ids.providerSessionId("stored-1"),
  sessionId: ids.sessionId("stored-1"),
}
const TOOLS_URL = "https://tools.example.com/mcp"
/** The Session's calls: the weather server's App tool, and `aos-ui`'s. */
const ROWS = [
  {
    role: "assistant",
    content: "",
    tool_calls: [
      {
        id: "call-1",
        type: "function",
        function: {
          name: "mcp__weather__show_forecast",
          arguments: JSON.stringify({ city: "Paris" }),
        },
      },
      {
        id: "call-2",
        type: "function",
        function: { name: "mcp__aos_ui__render_chart", arguments: "{}" },
      },
    ],
  },
]
const FORECAST = {
  name: "show_forecast",
  inputSchema: { type: "object" as const },
  _meta: { ui: { resourceUri: VIEW_URI } },
}
const CSP = { connectDomains: ["https://api.weather.example.com"] }

/** A Hermes that hosts the call's view itself, as its `mcp.app.*` answer. */
const HOSTING: Record<string, RpcHandler> = {
  "mcp.app.view": async () => ({
    status: "result",
    arguments: { city: "Paris" },
    result: { content: [{ type: "text", text: "Sunny" }] },
    tool: FORECAST,
  }),
  "mcp.app.read_resource": async ({ uri }) => ({
    contents: [
      {
        uri,
        mimeType: MCP_APP_MIME_TYPE,
        text: "<p>Hermes view</p>",
        _meta: { ui: { csp: CSP, prefersBorder: false } },
      },
    ],
  }),
  "mcp.app.call_tool": async ({ name }) => {
    if (name === "refresh") return { content: [{ type: "text", text: "Rain" }] }
    throw new HermesRpcRejectedError(4030, "not callable by an MCP App view")
  },
}

/** A call's `tool.complete`, with its view's token where Hermes hosts one. */
const completion = (toolCallId: string, token?: string) => ({
  type: "tool.complete",
  session_id: "stored-1",
  payload: {
    tool_id: toolCallId,
    ...(token
      ? { mcp_app: { view_token: token, resource_uri: VIEW_URI } }
      : {}),
  },
})

/**
 * Hermes' MCP Apps over a fake socket answering `answers`, which handed out
 * both calls' view tokens unless `hosts` is off; the gateway's own
 * client reaches the weather server over HTTP and serves a view of its own,
 * unless `off` has the profile switch it off. The
 * Session's raw rows are `pages`, newest page first, as the adapter pages
 * back through them.
 */
function hermesApps(
  answers: Record<string, RpcHandler>,
  {
    attach = async () => undefined,
    hosts = true,
    off = false,
    pages = [ROWS],
  }: {
    attach?: () => Promise<void>
    hosts?: boolean
    off?: boolean
    pages?: readonly (readonly unknown[])[]
  } = {}
) {
  const router = rpcRouter(answers)
  const logs = captureLogs()
  const client: McpAppClient = {
    ...createMcpAppClient({ logger: logs.logger }),
    tools: async () => [FORECAST],
    refreshTools: async () => [FORECAST],
    appResource: vi.fn(async () => ({ html: "<p>gateway view</p>" })),
    readResource: vi.fn(async () => ({ contents: [] })),
    readFile: vi.fn(async () => ({ contents: [] })),
    callTool: vi.fn(async () => ({ content: [] })),
  }
  const invalidate = vi.fn()
  const { mcpApps } = createHermesMcpApps({
    servers: async () => ({
      servers: [
        {
          name: "weather",
          transport: "http",
          url: "https://weather.example.com/mcp",
          auth: "header",
          enabled: !off,
        },
        {
          name: "aos-ui",
          transport: "http",
          url: TOOLS_URL,
          auth: null,
          enabled: true,
        },
      ],
    }),
    scanHistory: async (_scope, find) => {
      for (const page of pages) {
        const found = find(page)
        if (found !== undefined) return found
      }
      return undefined
    },
    client,
    logger: logs.logger,
    host: { transport: router, attach, invalidate },
  })
  for (const id of ["call-1", "call-2"])
    router.publish(completion(id, hosts ? `token-${id}` : undefined))
  /** The params of every `method` Hermes received. */
  const asked = (method: string) =>
    router.calls(method).map(({ params }) => params)
  return { mcpApps, router, client, logs, asked, invalidate }
}

describe("the Hermes MCP App host", () => {
  it("opens a view from the call Hermes committed and the resource its tool names, logging its policy", async () => {
    const { mcpApps, client, logs, asked } = hermesApps(HOSTING)

    await expect(mcpApps.open(scope, "call-1")).resolves.toEqual({
      html: "<p>Hermes view</p>",
      csp: CSP,
      prefersBorder: false,
      toolInput: { city: "Paris" },
      toolResult: { content: [{ type: "text", text: "Sunny" }] },
    })
    const call = {
      session_id: "stored-1",
      profile: "researcher",
      view_token: "token-call-1",
    }
    expect(asked("mcp.app.view")).toEqual([call])
    expect(asked("mcp.app.read_resource")).toEqual([{ ...call, uri: VIEW_URI }])
    expect(client.appResource).not.toHaveBeenCalled()
    expect(
      logs.records().filter(({ message }) => message === "mcp_app.view.opened")
    ).toEqual([
      {
        level: "info",
        message: "mcp_app.view.opened",
        fields: {
          agentId: "researcher",
          sessionId: "stored-1",
          toolCallId: "call-1",
          server: "weather",
          tool: "show_forecast",
          csp: CSP,
        },
      },
    ])
  })

  const forecast = {
    toolCallId: "call-1",
    toolName: "mcp__weather__show_forecast",
  }
  const completed = {
    ...forecast,
    result: { content: [{ type: "text", text: "Sunny" }] },
  }

  it("flags a call Hermes gave a token, on a server the gateway cannot reach", async () => {
    const { mcpApps } = hermesApps(HOSTING, { off: true })

    await expect(mcpApps.describe(scope, completed)).resolves.toBe(true)
  })

  it("shows no view for a call Hermes gave no token, on a server it could reach itself", async () => {
    const { mcpApps, client, router } = hermesApps({}, { hosts: false })

    await expect(mcpApps.describe(scope, completed)).resolves.toBe(false)
    await expect(mcpApps.open(scope, "call-1")).rejects.toBeInstanceOf(
      McpAppNotFoundError
    )
    expect(router.calls("mcp.app.view")).toEqual([])
    expect(client.appResource).not.toHaveBeenCalled()
  })

  it("refuses a view's read of anything but a ui:// resource without asking Hermes", async () => {
    const { mcpApps, asked } = hermesApps(HOSTING)

    await expect(
      mcpApps.readResource(scope, "call-1", "https://weather.example.com/raw")
    ).rejects.toBeInstanceOf(McpAppRefusedError)
    expect(asked("mcp.app.read_resource")).toEqual([])
  })

  const ownKey = mcpAppStableOriginKey(TOOLS_URL)
  it.each([
    [
      "keeps the domain its server's own URL keys",
      `${ownKey}.mcp-apps.example`,
      true,
    ],
    [
      "drops, and logs, a domain another URL keys",
      "c3d80a4ed901ee05b21755a88273b4a4.mcp-apps.example",
      false,
    ],
  ])("%s", async (_case, domain, kept) => {
    const { mcpApps, logs } = hermesApps({
      ...HOSTING,
      "mcp.app.read_resource": async ({ uri }) => ({
        contents: [
          {
            uri,
            mimeType: MCP_APP_MIME_TYPE,
            text: "<p>chart</p>",
            _meta: { ui: { domain } },
          },
        ],
      }),
    })

    const view = await mcpApps.open(scope, "call-2")

    expect(view.domain).toBe(kept ? domain : undefined)
    expect(
      logs
        .records()
        .filter(({ message }) => message === "mcp_app.domain.dropped")
    ).toEqual(
      kept
        ? []
        : [
            {
              level: "warn",
              message: "mcp_app.domain.dropped",
              fields: {
                server: "aos-ui",
                reason: "mismatch",
                label: domain.split(".", 1)[0],
              },
            },
          ]
    )
  })

  it("reads a view Hermes dropped as no view, and asks for it no more", async () => {
    const { mcpApps, asked } = hermesApps({
      ...HOSTING,
      "mcp.app.view": async () => {
        throw new HermesRpcRejectedError(4064, "unknown MCP App view")
      },
    })

    for (let attempt = 0; attempt < 2; attempt += 1)
      await expect(mcpApps.open(scope, "call-1")).rejects.toBeInstanceOf(
        McpAppNotFoundError
      )
    expect(asked("mcp.app.view")).toHaveLength(1)
    await expect(mcpApps.describe(scope, completed)).resolves.toBe(false)
  })

  it("passes a view's tool call through, and Hermes' refusal of a tool no view may call", async () => {
    const { mcpApps, asked } = hermesApps(HOSTING)

    await expect(
      mcpApps.callTool(scope, "call-1", "refresh", { city: "Oslo" })
    ).resolves.toEqual({ content: [{ type: "text", text: "Rain" }] })
    await expect(
      mcpApps.callTool(scope, "call-1", "delete_station", {})
    ).rejects.toBeInstanceOf(McpAppRefusedError)
    expect(asked("mcp.app.call_tool")[0]).toEqual({
      session_id: "stored-1",
      profile: "researcher",
      view_token: "token-call-1",
      name: "refresh",
      arguments: { city: "Oslo" },
    })
  })

  it("binds a Session whose binding Hermes refused again, and asks once more", async () => {
    let refused = true
    const attach = vi.fn(async () => undefined)
    const { mcpApps, asked, invalidate } = hermesApps(
      {
        ...HOSTING,
        "mcp.app.call_tool": async () => {
          if (!refused) return { content: [] }
          refused = false
          throw gatewayRefusal("permission_denied")
        },
      },
      { attach }
    )

    await mcpApps.callTool(scope, "call-1", "refresh", {})

    expect(invalidate).toHaveBeenCalledWith(scope)
    expect(attach).toHaveBeenCalledTimes(2)
    expect(asked("mcp.app.call_tool")).toHaveLength(2)
  })

  it("shows none of the views a restarted Hermes dropped", async () => {
    const { mcpApps, router } = hermesApps(HOSTING)

    router.connection.epochChanged()

    await expect(mcpApps.describe(scope, completed)).resolves.toBe(false)
  })

  it("reads a view's file and a published Artifact's view from their server itself", async () => {
    const { mcpApps, client } = hermesApps({}, { hosts: false })
    const tools = { name: "aos-ui", url: TOOLS_URL }
    const file = "https://tools.example.com/files/report.pdf"

    await mcpApps.fileResource!(scope, { toolCallId: "call-2" }, file)
    await mcpApps.serverView!(scope, "aos-ui", "ui://aos-ui/artifact")

    expect(client.readFile).toHaveBeenCalledWith(tools, file, undefined)
    expect(client.appResource).toHaveBeenCalledWith(
      tools,
      "ui://aos-ui/artifact"
    )
  })
})
