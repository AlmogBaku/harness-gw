import { createHash } from "node:crypto"

import { describe, expect, it, onTestFinished, vi } from "vitest"

import { useFakeClock } from "../test/support/fake-clock"
import { artifactIds } from "../test/support/history-artifacts"
import { captureLogs } from "../test/support/log-capture"
import type {
  McpAppFileReadFailure,
  McpAppFiles,
  McpAppView,
} from "../protocol/mcp-apps"
import { artifactFileId, createViewIdentityVerifier } from "../protocol/node"
import { MCP_APP_KEYS_PATH } from "../protocol/view-identity"
import { createGatewayApp, type GatewayAppOptions } from "./app"
import {
  HermesAuthenticationError,
  HermesHttpError,
} from "./adapters/hermes/gateway"
import {
  HermesServerAdapter,
  HermesSessionNotFoundError,
  type HermesRpcTransport,
} from "./adapters/hermes/adapter"
import { composeHermesRuntime } from "./adapters/hermes/factory"
import { HermesTurnPublicError } from "./adapters/hermes/run-failures"
import {
  fakeHermes,
  fakeHermesGateway,
} from "./adapters/hermes/test-utils/fake-hermes"
import {
  createFileAccessTokenService,
  type FileAccessScope,
} from "./auth/file-access-token"
import { createViewIdentityService } from "./auth/view-identity"
import { createAppFileCalls } from "./core/app-files"
import { AttachmentStageRegistry } from "./core/attachment-stages"
import {
  ServerSessionNotFoundError,
  type McpToolCall,
  type RuntimeInstance,
  type ServerFileReader,
  type ServerMcpApps,
  type SessionScope,
  type VerifiedDomain,
} from "./core/runtime"
import { SessionCoordinator } from "./core/session-coordinator"
import { McpAppFileError, McpAppResourceError } from "./mcp-apps/client"
import {
  McpAppNotFoundError,
  McpAppRefusedError,
  McpAppUnsupportedError,
} from "./mcp-apps/fallback"
import { appFileSettings, type AppFileOptions } from "./routes/app-files"

const origin = "http://127.0.0.1:3000"

/** Idle health readings, for an app whose liveness no case reads. */
const health = () => ({
  links: [],
  gauges: {
    sockets: 0,
    memberships: 0,
    executions: 0,
    uncertain: 0,
    deadlinesFired: 0,
    journalBytes: 0,
  },
})

function session(agentId = "researcher", id = "stored") {
  return {
    id,
    agentId,
    title: "Owned",
    archived: false,
    updatedAt: "2026-01-01T00:00:00.000Z",
    status: "idle" as const,
  }
}

function nativeProfile() {
  return {
    name: "researcher",
    display_name: "Researcher",
    ui_meta: { "hermes-bots": { hidden: false } },
    ui_meta_revisions: { "hermes-bots": 1 },
  }
}

function runtimeInstance(runtime: HermesServerAdapter): RuntimeInstance {
  const sessions = new SessionCoordinator({
    engine: runtime.turns,
    readings: runtime,
    maxActiveExecutions: 8,
    maxSubscriberEvents: 32,
    maxSubscriberBytes: 256 * 1024,
    logger: captureLogs().logger,
  })
  return {
    id: "hermes-main",
    runtime,
    sessions,
    close: vi.fn(async () => {
      sessions.close()
      await runtime.close()
    }),
  }
}

function app(
  runtime: HermesServerAdapter,
  options: Partial<GatewayAppOptions> = {}
) {
  return createGatewayApp({
    runtimeInstance: runtimeInstance(runtime),
    logger: captureLogs().logger,
    health,
    ...options,
  })
}

const stagedDataUrl = "data:text/plain;base64,bm90ZXM="

const stageRequest = {
  method: "POST",
  headers: { origin, "content-type": "application/json" },
  body: JSON.stringify({
    attachments: [
      {
        type: "file",
        filename: "notes.txt",
        mimeType: "text/plain",
        dataUrl: stagedDataUrl,
      },
    ],
  }),
}

describe("gateway", () => {
  it("serves runtime discovery without application authentication", async () => {
    const request = vi.fn(async (method: string) =>
      method === "profiles.list" ? { profiles: [nativeProfile()] } : undefined
    )

    const response = await app(new HermesServerAdapter({ request })).request(
      `${origin}/api/v1/runtime`
    )

    expect(response.status).toBe(200)
    expect(response.headers.get("set-cookie")).toBeNull()
    await expect(response.json()).resolves.toMatchObject({
      runtime: { id: "hermes" },
      status: "ready",
    })
  })

  it("stages operator attachments for the ACP listener to consume", async () => {
    const runtime = new HermesServerAdapter({ request: vi.fn() })
    vi.spyOn(runtime, "getSession").mockResolvedValue(session())
    const cleanup = vi.fn(async () => undefined)
    vi.spyOn(runtime, "stageAttachments").mockResolvedValue({
      public: [{ type: "file", filename: "notes.txt", mimeType: "text/plain" }],
      appendTo: (text) => `${text}\n\n[attachment]`,
      artifactIds: () => [undefined],
      cleanup,
    })

    // Room for exactly one batch's bytes, so a second one is over the cap.
    const gateway = app(runtime, {
      attachmentStages: new AttachmentStageRegistry(
        256,
        300_000,
        stagedDataUrl.length
      ),
    })
    const path = `${origin}/api/v1/agents/researcher/sessions/stored/attachments/stage`

    const response = await gateway.request(path, stageRequest)

    expect(response.status).toBe(201)
    await expect(response.json()).resolves.toMatchObject({
      stageId: expect.any(String),
      attachments: [
        { type: "file", filename: "notes.txt", mimeType: "text/plain" },
      ],
    })
    expect(cleanup).not.toHaveBeenCalled()

    expect((await gateway.request(path, stageRequest)).status).toBe(503)
    expect(cleanup).toHaveBeenCalledOnce()
  })

  it("serves the image a stored prompt inlines from its Session's own history", async () => {
    const hermes = fakeHermes()
    const { logger } = captureLogs()
    const { runtime, close } = composeHermesRuntime({
      transport: fakeHermesGateway(hermes, logger),
      logger,
      sessionIdleMs: 300_000,
    })
    onTestFinished(close)
    hermes.storeImagePrompt("data:image/png;base64,iVBORw0KGgo=")
    const { agentId, providerSessionId, sessionId } = hermes.scope
    const [image] = artifactIds(
      await runtime.history(agentId, providerSessionId, 500, 0)
    )

    const response = await app(runtime).request(
      `${origin}/api/v1/agents/${agentId}/sessions/${sessionId}/artifacts/${image}`
    )

    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toBe("image/png")
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(
      Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)
    )
  })

  it("does not expose invitation signing when the guest surface is disabled", async () => {
    const runtime = new HermesServerAdapter({ request: vi.fn() })
    const gateway = app(runtime)

    const response = await gateway.request(
      `${origin}/api/v1/guest-invitations`,
      {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({ agentId: "researcher", ref: "guest-ref" }),
      }
    )

    expect(response.status).toBe(404)
  })

  it("answers the Tailscale node's state on the operator listener, off where no node runs", async () => {
    const runtime = new HermesServerAdapter({ request: vi.fn() })
    const running = {
      state: "running",
      url: "https://aos.tail1234.ts.net",
    } as const

    const off = await app(runtime).request(`${origin}/api/v1/tailscale`)
    const on = await app(runtime, { tailscale: () => running }).request(
      `${origin}/api/v1/tailscale`
    )

    await expect(off.json()).resolves.toEqual({ state: "off" })
    await expect(on.json()).resolves.toEqual(running)
  })

  it("serves no browser wire beside runtime discovery and content", async () => {
    const runtime = new HermesServerAdapter({ request: vi.fn() })
    const gateway = app(runtime)
    const session = `${origin}/api/v1/agents/researcher/sessions/stored`

    // Sessions, history, models, context, visibility, runs, and the
    // invalidation socket all travel over ACP now.
    for (const path of [
      `${origin}/api/v1/agents`,
      `${origin}/api/v1/sessions`,
      `${origin}/api/v1/events`,
      session,
      `${session}/history`,
      `${session}/runs`,
      `${session}/runs/stop`,
      `${session}/runs/steer`,
      `${session}/workspace/capabilities`,
      `${session}/workspace/models`,
      `${session}/workspace/context`,
      `${session}/workspace/todos`,
      `${session}/interactions/pending`,
      `${session}/audio`,
    ])
      expect((await gateway.request(path)).status, path).toBe(404)
  })

  it("reports rejected credentials and keeps an unreachable provider discoverable", async () => {
    const failing = (error: Error) =>
      app(
        new HermesServerAdapter({
          request: vi.fn(async () => {
            throw error
          }),
        })
      ).request(`${origin}/api/v1/runtime`)

    const rejected = await failing(new HermesAuthenticationError())
    expect(rejected.status).toBe(401)
    await expect(rejected.json()).resolves.toMatchObject({
      error: {
        code: "runtime_authentication_required",
        description: expect.any(String),
      },
    })

    // Runtime discovery is how the browser learns a runtime is unreachable, so
    // it answers with unavailable state rather than an error.
    const unreachable = await failing(new HermesHttpError(503))
    expect(unreachable.status).toBe(200)
    await expect(unreachable.json()).resolves.toMatchObject({
      status: "unavailable",
    })
  })

  it("maps a provider failure on the content routes to a friendly error", async () => {
    const transport: HermesRpcTransport = {
      request: vi.fn(async () => {
        throw new HermesHttpError(503)
      }),
    }

    const path = `${origin}/api/v1/agents/researcher/sessions/stored/attachments/stage`
    const response = await app(new HermesServerAdapter(transport)).request(
      path,
      stageRequest
    )

    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({
      error: {
        code: "temporarily_unavailable",
        description: expect.any(String),
      },
    })

    // A write that may have landed is no caller error: the route answers it
    // 503, under the code that says to reconcile first.
    const uncertain = new HermesServerAdapter({ request: vi.fn() })
    vi.spyOn(uncertain, "getSession").mockRejectedValue(
      new HermesTurnPublicError("HGW_STOP_UNCERTAIN", "Stop was not confirmed.")
    )
    const reconcile = await app(uncertain).request(path, stageRequest)
    expect(reconcile.status).toBe(503)
    expect(await reconcile.json()).toMatchObject({
      error: { code: "uncertain_mutation" },
    })
  })

  it("maps an owned Session miss to a friendly not-found response", async () => {
    const runtime = new HermesServerAdapter({ request: vi.fn() })
    vi.spyOn(runtime, "getSession").mockRejectedValue(
      new HermesSessionNotFoundError()
    )

    const response = await app(runtime).request(
      `${origin}/api/v1/agents/researcher/sessions/stored/attachments/stage`,
      stageRequest
    )

    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({
      error: { code: "not_found", description: expect.any(String) },
    })
  })

  it("keeps liveness independent from provider readiness", async () => {
    const runtime = new HermesServerAdapter({
      request: vi.fn(async () => {
        throw new Error("offline")
      }),
    })
    const gateway = app(runtime)

    expect((await gateway.request(`${origin}/api/v1/healthz`)).status).toBe(200)
    expect((await gateway.request(`${origin}/api/v1/readyz`)).status).toBe(503)
  })

  it("logs the request path without its query on a completed and a failed request", async () => {
    const runtime = new HermesServerAdapter({
      request: vi.fn(async () => {
        throw new HermesHttpError(503)
      }),
    })
    const logs = captureLogs()
    const gateway = createGatewayApp({
      runtimeInstance: runtimeInstance(runtime),
      logger: logs.logger,
      health,
    })

    // An artifact read is a REST route that reaches the provider, so an outage
    // there is the failure a log line has to name its path for.
    const path = "/api/v1/agents/researcher/sessions/stored/artifacts/art-1"
    expect(
      (await gateway.request(`${origin}${path}?token=secret`)).status
    ).toBe(503)

    expect(logs.records()).toContainEqual({
      level: "error",
      message: "request.failed",
      fields: expect.objectContaining({
        code: "temporarily_unavailable",
        path,
      }),
    })
    expect(logs.records()).toContainEqual({
      level: "info",
      message: "request.completed",
      fields: expect.objectContaining({ method: "GET", status: 503, path }),
    })
  })

  it("opens an MCP App view only from the Session that holds its call", async () => {
    const runtime = new HermesServerAdapter({ request: vi.fn() })
    vi.spyOn(runtime, "getSession").mockImplementation(async (agentId, id) =>
      session(agentId, id)
    )
    // A call the runtime finds only in the Session that made it.
    const owned = (sessionId: string, toolCallId: string) => {
      if (sessionId !== "stored" || toolCallId !== "call-1")
        throw new McpAppNotFoundError()
    }
    const mcpApps: ServerMcpApps = {
      describe: vi.fn(async () => true),
      open: vi.fn(async (scope, toolCallId) => {
        owned(scope.providerSessionId, toolCallId)
        return { html: "<p>view</p>" }
      }),
      callTool: vi.fn(async (scope, toolCallId) => {
        owned(scope.providerSessionId, toolCallId)
        return { content: [] }
      }),
      readResource: vi.fn(async () => ({ contents: [] })),
    }
    Object.defineProperty(runtime, "mcpApps", { value: mcpApps })
    const gateway = app(runtime)
    const view = (sessionId: string) =>
      `${origin}/api/v1/agents/researcher/sessions/${sessionId}/tool-calls/call-1/app`

    expect((await gateway.request(view("stored"))).status).toBe(200)
    expect((await gateway.request(view("other"))).status).toBe(404)
    const call = await gateway.request(`${view("other")}/tools/call`, {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ name: "refresh", arguments: {} }),
    })
    expect(call.status).toBe(404)
    expect(await call.json()).toMatchObject({ error: { code: "not_found" } })
  })

  const context = {
    content: [{ type: "text", text: "Paris is selected" }],
    structuredContent: { city: "Paris" },
  }

  it.each<[string, ServerMcpApps["updateModelContext"], number, unknown]>([
    ["takes it", async () => undefined, 200, {}],
    [
      "takes none",
      undefined,
      400,
      { error: { code: "unsupported", description: expect.any(String) } },
    ],
    [
      "takes none for this view",
      async () => {
        throw new McpAppUnsupportedError()
      },
      400,
      { error: { code: "unsupported", description: expect.any(String) } },
    ],
  ])(
    "hands a view's context for the model to its call's runtime, which %s",
    async (_case, updateModelContext, status, body) => {
      const runtime = new HermesServerAdapter({ request: vi.fn() })
      vi.spyOn(runtime, "getSession").mockImplementation(async (agentId, id) =>
        session(agentId, id)
      )
      const update = updateModelContext && vi.fn(updateModelContext)
      const mcpApps: ServerMcpApps = {
        describe: vi.fn(async () => true),
        open: vi.fn(async () => ({ html: "<p>view</p>" })),
        callTool: vi.fn(async () => ({ content: [] })),
        readResource: vi.fn(async () => ({ contents: [] })),
        ...(update ? { updateModelContext: update } : {}),
      }
      Object.defineProperty(runtime, "mcpApps", { value: mcpApps })

      const response = await app(runtime).request(
        `${origin}/api/v1/agents/researcher/sessions/stored/tool-calls/call-1/app/ui/update-model-context`,
        {
          method: "POST",
          headers: { origin, "content-type": "application/json" },
          body: JSON.stringify(context),
        }
      )

      expect(response.status).toBe(status)
      expect(await response.json()).toEqual(body)
      if (update)
        expect(update).toHaveBeenCalledWith(
          expect.objectContaining({ providerSessionId: "stored" }),
          "call-1",
          context
        )
    }
  )
})

const REPORT = "/srv/agent/report.pdf"
/** The operator listener's own headers on every answer. */
const LISTENER_HEADERS = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
}
/** The policy the file route sets on every answer but a PDF's. */
const SANDBOX = "default-src 'none'; frame-ancestors 'none'; sandbox"
/** Every refusal's answer, whatever refused it. */
const REFUSAL = {
  headers: { ...LISTENER_HEADERS, "content-security-policy": SANDBOX },
  body: "",
}

/** The stored call most cases read: `aos-ui`'s `present_artifact` of REPORT. */
const reportCall: McpToolCall = {
  server: "aos-ui",
  tool: "present_artifact",
  input: { path: REPORT, title: "Q3" },
}

/** One call's MCP App path on the operator listener. */
function appPath(sessionId = "stored", toolCallId = "call-1") {
  return `/api/v1/agents/researcher/sessions/${sessionId}/tool-calls/${toolCallId}/app`
}

/** An answer as a client can tell it apart, its request id aside. */
async function observed(response: Response) {
  return {
    status: response.status,
    headers: Object.fromEntries(
      [...response.headers].filter(([name]) => name !== "x-request-id")
    ),
    body: await response.text(),
  }
}

/** The token an offered address carries. */
function tokenOf(address: string) {
  return new URL(address, origin).searchParams.get("token") ?? ""
}

/** A stable origin the runtime verified the viewer's view on. */
const VIEWER_DOMAIN =
  "5c25e9af9fca8071e322bd227eaaa176.mcp-apps.example" as VerifiedDomain

/** The Artifact Session `stored` publishes as `artifact-1`, read from no path. */
const NOTES = {
  bytes: new TextEncoder().encode("# Notes"),
  mimeType: "text/markdown",
  filename: "notes.md",
}

/** One published Artifact's MCP App path on the operator listener. */
function artifactPath(sessionId = "stored", artifactId = "artifact-1") {
  return `/api/v1/agents/researcher/sessions/${sessionId}/artifacts/${artifactId}/app`
}

/**
 * An operator app serving files under the default settings, over a runtime
 * whose Session `stored` holds `call-1` as `call` describes it: `null` is a
 * call no server matches, and a `null` reader a runtime that reads no files.
 * Its view gets the call's own input unless `viewInput` differs. The Session
 * publishes NOTES as `artifact-1`. Any server's view opens as one viewer page
 * on a stable origin, and its other `ui://` resources read as scripts, and a
 * view's read of its own file address is forwarded, unless `viewer` is `null`,
 * a runtime like OpenClaw's that reads no resource without a call and forwards
 * no file read. A call's server reads only its `ui://` resources, as the
 * fallback's does.
 */
function fileGateway(
  setup: {
    call?: McpToolCall | null
    viewInput?: Record<string, unknown>
    reader?: ServerFileReader | null
    files?: Partial<AppFileOptions>
    clock?: () => number
    viewer?: null
    principalOf?: GatewayAppOptions["principalOf"]
  } = {}
) {
  const runtime = new HermesServerAdapter({ request: vi.fn() })
  const getSession = vi
    .spyOn(runtime, "getSession")
    .mockImplementation(async (agentId, id) => session(agentId, id))
  vi.spyOn(runtime, "agentFolder").mockResolvedValue("/srv/agent")
  const call = setup.call === undefined ? reportCall : setup.call
  const toolCall = vi.fn<NonNullable<ServerMcpApps["toolCall"]>>(
    async (scope, toolCallId) =>
      scope.providerSessionId === "stored" && toolCallId === "call-1"
        ? (call ?? undefined)
        : undefined
  )
  const open = vi.fn<ServerMcpApps["open"]>(async () => ({
    html: "<p>view</p>",
    toolInput: setup.viewInput ?? (call ?? reportCall).input,
  }))
  const serverView = vi.fn<NonNullable<ServerMcpApps["serverView"]>>(
    async () => ({ html: "<p>viewer</p>", domain: VIEWER_DOMAIN })
  )
  const serverResource = vi.fn<NonNullable<ServerMcpApps["serverResource"]>>(
    async (_scope, _server, uri) => ({
      contents: [{ uri, mimeType: "text/javascript", text: "onmessage=0" }],
    })
  )
  const readResource = vi.fn<ServerMcpApps["readResource"]>(
    async (_scope, _toolCallId, uri) => {
      if (!uri.startsWith("ui://")) throw new McpAppRefusedError()
      return { contents: [] }
    }
  )
  const fileResource = vi.fn<NonNullable<ServerMcpApps["fileResource"]>>(
    async (_scope, _owner, uri) => ({ contents: [{ uri, blob: "JVBERi0x" }] })
  )
  const mcpApps: ServerMcpApps = {
    describe: vi.fn(async () => true),
    open,
    toolCall,
    callTool: vi.fn(async () => ({ content: [] })),
    readResource,
    ...(setup.viewer === null
      ? {}
      : { serverView, serverResource, fileResource }),
  }
  Object.defineProperty(runtime, "mcpApps", { value: mcpApps })
  const artifact = vi
    .spyOn(runtime, "artifact")
    .mockImplementation(async (_agentId, sessionId, artifactId) => {
      if (sessionId === "stored" && artifactId === "artifact-1") return NOTES
      throw new ServerSessionNotFoundError()
    })
  const read = vi.fn<ServerFileReader["read"]>(
    async () =>
      new Response("%PDF-1", {
        headers: { "content-type": "application/pdf", "content-length": "6" },
      })
  )
  Object.defineProperty(runtime, "readFile", {
    value: setup.reader === null ? undefined : (setup.reader ?? { read }),
  })
  const logs = captureLogs()
  const files: AppFileOptions = {
    ...appFileSettings(undefined),
    // Tokens read one instant, so a renewal gives back its view's own token
    // however slowly the case runs.
    fileTokens: createFileAccessTokenService({
      now: () => Date.UTC(2026, 0, 1),
    }),
    viewIdentity: createViewIdentityService({
      now: () => Date.UTC(2026, 0, 1),
    }),
    calls: createAppFileCalls(),
    logger: logs.logger,
    ...setup.files,
  }
  const gateway = app(runtime, {
    files,
    logger: logs.logger,
    ...(setup.clock ? { clock: setup.clock } : {}),
    ...(setup.principalOf ? { principalOf: setup.principalOf } : {}),
  })
  return {
    gateway,
    getSession,
    toolCall,
    open,
    read,
    files,
    logs,
    artifact,
    serverView,
    serverResource,
    readResource,
    fileResource,
  }
}

/** Opens `call-1`'s view in `sessionId`, as the workspace does. */
async function openView(gateway: ReturnType<typeof app>, sessionId = "stored") {
  const response = await gateway.request(`${origin}${appPath(sessionId)}`)
  expect(response.status).toBe(200)
  return (await response.json()) as McpAppView
}

/** A view's POST to `path`, as the browser sends it. */
function post(gateway: ReturnType<typeof app>, path: string, body?: unknown) {
  return gateway.request(`${origin}${path}`, {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

/** The sandbox origin a view reads its file addresses from. */
const SANDBOX_ORIGIN = "https://sandbox.example.com"

describe("MCP App files", () => {
  /** `call-1`'s address for its `path`, with no identity beside it. */
  const unsigned = {
    addresses: {
      path: expect.stringMatching(
        /^\/api\/v1\/agents\/researcher\/sessions\/stored\/tool-calls\/call-1\/app\/files\/path\?token=[\w.-]+$/u
      ),
    },
    expiresAt: expect.any(String),
  }
  const offer = {
    ...unsigned,
    identity: { token: expect.any(String), expiresAt: expect.any(String) },
  }
  const chart: McpToolCall = {
    server: "aos-ui",
    tool: "render_chart",
    input: { series: [1, 2] },
  }
  const fileScope: FileAccessScope = {
    role: "operator",
    agentId: "researcher",
    sessionId: "stored",
    toolCallId: "call-1",
  }

  it.each<
    [string, Parameters<typeof fileGateway>[0], McpAppFiles | undefined, number]
  >([
    [
      "a call from a server named aos_ui",
      { call: { ...reportCall, server: "aos_ui" } },
      offer,
      200,
    ],
    ["a call that names no file", { call: chart }, undefined, 404],
    [
      "a call that names no file, though its view's copy does",
      { call: chart, viewInput: reportCall.input },
      { addresses: {} },
      404,
    ],
    [
      "a call from a server outside servers",
      { call: { ...reportCall, server: "search" } },
      { addresses: {} },
      404,
    ],
    // Its address is offered, but with no file to read, no identity.
    [
      "a call whose one file lies outside the folders",
      { call: { ...reportCall, input: { path: "/srv/other/report.pdf" } } },
      unsigned,
      403,
    ],
    [
      "a native tool named present_artifact",
      { call: null },
      { addresses: {} },
      404,
    ],
    [
      "a call on a runtime without readFile",
      { reader: null },
      { addresses: {} },
      404,
    ],
  ])("gives %s only the files it may read", async (_, setup, files, status) => {
    const { gateway } = fileGateway(setup)

    expect((await openView(gateway)).files).toEqual(files)
    expect(
      (await gateway.request(`${origin}${appPath()}/files/path`)).status
    ).toBe(status)
  })

  it("refuses a path outside the folders with an empty 403, and every other argument and Session it may not serve with one empty 404, before any read", async () => {
    const input = {
      path: REPORT,
      outside: "/srv/other/report.pdf",
      nested: { path: REPORT },
      home: "~/report.pdf",
      doubled: "/srv/agent//report.pdf",
      dotted: "/srv/agent/./report.pdf",
      parent: "/srv/agent/../agent/report.pdf",
      nul: "/srv/agent/report.pdf\u0000.txt",
    }
    const { gateway, getSession, read } = fileGateway({
      call: { ...reportCall, input },
    })
    const file = async (argument: string) =>
      observed(await gateway.request(`${origin}${appPath()}/files/${argument}`))

    // The folders refuse this one by its written path alone, so it says so;
    // every other refusal answers alike.
    expect(await file("outside")).toEqual({ status: 403, ...REFUSAL })
    const refusal = await file("missing")
    expect(refusal).toEqual({ status: 404, ...REFUSAL })
    for (const argument of [
      "nested",
      "__proto__",
      "constructor",
      "home",
      "doubled",
      "dotted",
      "parent",
      "nul",
    ])
      expect(await file(argument), argument).toEqual(refusal)
    getSession.mockRejectedValueOnce(new ServerSessionNotFoundError())
    expect(await file("path"), "a Session gone").toEqual(refusal)
    expect(read).not.toHaveBeenCalled()
  })

  it.each<[string, ServerFileReader["read"], number]>([
    [
      "a missing file",
      async () => new Response(`no file at ${REPORT}`, { status: 404 }),
      404,
    ],
    [
      "a runtime refusal",
      async () => new Response(`${REPORT} is outside`, { status: 403 }),
      404,
    ],
    [
      "a runtime that does not answer",
      async () => {
        throw new Error(`timed out on ${REPORT}`)
      },
      503,
    ],
    [
      "a runtime's 401",
      async () => new Response(`no login for ${REPORT}`, { status: 401 }),
      503,
    ],
    [
      "a runtime's 500",
      async () => new Response(`crashed on ${REPORT}`, { status: 500 }),
      503,
    ],
    [
      "a range past the file's end",
      async () =>
        new Response(`past the end of ${REPORT}`, {
          status: 416,
          headers: { "content-length": "37" },
        }),
      416,
    ],
  ])("answers %s with an empty %i", async (_, read, status) => {
    const { gateway } = fileGateway({ reader: { read } })

    expect(
      await observed(await gateway.request(`${origin}${appPath()}/files/path`))
    ).toEqual({ status, ...REFUSAL })
  })

  it("masks a view's input and result, and still serves the file its call names", async () => {
    const secret = "abcdefgh1234"
    const note = `use ${["token", secret].join("=")}`
    const { gateway, open } = fileGateway({
      call: { ...reportCall, input: { path: REPORT, note } },
    })
    open.mockResolvedValueOnce({
      html: "<p>view</p>",
      toolInput: { path: REPORT, note, apiKey: secret },
      toolResult: { content: [{ type: "text", text: note }] },
    })

    const view = await openView(gateway)

    expect(JSON.stringify(view)).not.toContain(secret)
    expect(view).toMatchObject({
      toolInput: {
        note: "use token=[credential redacted]",
        apiKey: "[credential redacted]",
      },
      toolResult: {
        content: [{ type: "text", text: "use token=[credential redacted]" }],
      },
    })
    expect(
      (await gateway.request(`${origin}${view.files?.addresses.path}`)).status
    ).toBe(200)
  })

  it("passes on only the runtime headers a file needs, and lets no other origin read the answer, token or not", async () => {
    const { gateway, read } = fileGateway({
      call: {
        ...reportCall,
        input: { path: REPORT, notes: "/srv/agent/notes.txt" },
      },
    })
    read.mockImplementation(
      async (_scope, path) =>
        new Response("body", {
          headers: {
            "content-type": path.endsWith(".pdf")
              ? "application/pdf"
              : "text/plain",
            "content-length": "4",
            "accept-ranges": "bytes",
            "access-control-allow-credentials": "true",
            "cache-control": "max-age=3600",
            "content-encoding": "gzip",
            "set-cookie": "native=synthetic",
            "x-native-path": path,
          },
        })
    )
    const { files } = await openView(gateway)
    const passed = { "accept-ranges": "bytes", "content-length": "4" }

    // A browser renders no sandboxed PDF, so a PDF keeps the listener's policy.
    expect(
      await observed(await gateway.request(`${origin}${files?.addresses.path}`))
    ).toEqual({
      status: 200,
      headers: {
        ...LISTENER_HEADERS,
        ...passed,
        "content-disposition": "inline; filename*=UTF-8''report.pdf",
        "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
        "content-type": "application/pdf",
      },
      body: "body",
    })
    expect(
      await observed(await gateway.request(`${origin}${appPath()}/files/notes`))
    ).toEqual({
      status: 200,
      headers: {
        ...LISTENER_HEADERS,
        ...passed,
        "content-disposition": "inline; filename*=UTF-8''notes.txt",
        "content-security-policy": SANDBOX,
        "content-type": "text/plain",
      },
      body: "body",
    })
  })

  it.each([
    [
      "page.html",
      "text/html; charset=utf-8",
      "text/plain; charset=utf-8",
      "page.html",
    ],
    ["image.svg", "image/svg+xml", "application/octet-stream", "image.svg"],
    ["feed.xml", "application/xml", "application/octet-stream", "feed.xml"],
    ["report.pdf", "application/pdf", "application/pdf", "report.pdf"],
    ["photo.png", "IMAGE/PNG", "image/png", "photo.png"],
    ["memo.mp3", "audio/mpeg", "audio/mpeg", "memo.mp3"],
    ["clip.mp4", "video/mp4; codecs=avc1", "video/mp4", "clip.mp4"],
    ["feed.svg", "video/x-foo+xml", "application/octet-stream", "feed.svg"],
    ["list.m3u", "audio/mpegurl", "application/octet-stream", "list.m3u"],
    [
      'notes "v2"; (final).txt',
      "text/plain",
      "text/plain",
      "notes%20%22v2%22%3B%20%28final%29.txt",
    ],
  ])(
    "serves %s, reported as %s, as %s",
    async (name, reported, served, filename) => {
      const { gateway, read } = fileGateway({
        call: { ...reportCall, input: { path: `/srv/agent/${name}` } },
      })
      read.mockResolvedValue(
        new Response("x", { headers: { "content-type": reported } })
      )

      const response = await gateway.request(`${origin}${appPath()}/files/path`)

      expect(response.headers.get("content-type")).toBe(served)
      expect(response.headers.get("content-disposition")).toBe(
        `inline; filename*=UTF-8''${filename}`
      )
    }
  )

  it("streams one byte range and stops the read once the client leaves", async () => {
    const { gateway, read } = fileGateway()
    const url = `${origin}${appPath()}/files/path`
    read.mockResolvedValueOnce(
      new Response("PD", {
        status: 206,
        headers: {
          "content-type": "application/pdf",
          "content-range": "bytes 1-2/6",
          "content-length": "2",
        },
      })
    )

    const ranged = await gateway.request(url, {
      headers: { range: "bytes=1-2" },
    })
    expect(ranged.status).toBe(206)
    expect(ranged.headers.get("content-range")).toBe("bytes 1-2/6")
    expect(await ranged.text()).toBe("PD")
    expect(read.mock.lastCall?.[2]).toMatchObject({ range: "bytes=1-2" })
    // Several ranges are more than a runtime reads, so the file is read whole.
    await gateway.request(url, { headers: { range: "bytes=0-1,4-5" } })
    expect(read.mock.lastCall?.[2]).not.toHaveProperty("range")

    const cancelled = vi.fn()
    const first = new TextEncoder().encode("%PDF-")
    read.mockImplementationOnce(
      async () =>
        new Response(
          new ReadableStream({
            start: (controller) => controller.enqueue(first),
            cancel: cancelled,
          }),
          { headers: { "content-type": "application/pdf" } }
        )
    )
    const client = new AbortController()
    const streamed = await gateway.request(url, { signal: client.signal })
    const body = streamed.body!.getReader()
    // The first bytes arrive while the runtime still holds the file open.
    expect((await body.read()).value).toEqual(first)
    const signal = read.mock.lastCall![2].signal
    expect(signal.aborted).toBe(false)
    client.abort()
    expect(signal.aborted).toBe(true)
    await body.cancel()
    expect(cancelled).toHaveBeenCalled()

    // A HEAD answer drops the body, so its read stops at once.
    const dropped = vi.fn()
    read.mockImplementationOnce(
      async () =>
        new Response(new ReadableStream({ cancel: dropped }), {
          headers: { "content-type": "application/pdf" },
        })
    )
    expect((await gateway.request(url, { method: "HEAD" })).status).toBe(200)
    expect(dropped).toHaveBeenCalled()
  })

  it("renews a call's addresses only for a call the Session holds", async () => {
    const { gateway } = fileGateway()
    const renew = (from: string, path = appPath()) =>
      gateway.request(`${origin}${path}/files`, {
        method: "POST",
        headers: { origin: from },
      })

    expect((await renew(origin, appPath("stored", "call-2"))).status).toBe(404)
    const renewed = await renew(origin)
    expect(renewed.status).toBe(200)
    const files = (await renewed.json()) as McpAppFiles
    expect(files).toEqual(offer)
    expect(
      (await gateway.request(`${origin}${files.addresses.path}`)).status
    ).toBe(200)
  })

  it("signs the view an identity its server verifies against the listener's keys, on open and on renewal, naming only the files the operator may read", async () => {
    const principal = "operator:dana@example.com"
    const { gateway } = fileGateway({
      call: {
        ...reportCall,
        // A harness's own name for `aos-ui`, which the identity normalizes.
        server: "aos_ui",
        input: { path: REPORT, outside: "/srv/other/report.pdf", title: "Q3" },
      },
      principalOf: () => principal,
    })
    const verifier = createViewIdentityVerifier({
      keysUrls: [`${origin}${MCP_APP_KEYS_PATH}`],
      audience: "aos-ui",
      fetch: async (url) => gateway.request(url),
      now: () => Date.UTC(2026, 0, 1),
    })
    const signed = async (files: McpAppFiles | undefined) => {
      // It ends when the addresses beside it do.
      expect(files?.identity?.expiresAt).toBe(files?.expiresAt)
      expect(await verifier.verify(files?.identity?.token)).toEqual({
        iss: "harness-gw",
        aud: "aos-ui",
        sub: principal,
        agent: "researcher",
        session: createHash("sha256")
          .update("researcher\u0000stored")
          .digest("hex")
          .slice(0, 16),
        sessionTitle: "Owned",
        files: { path: artifactFileId(REPORT) },
        iat: Date.UTC(2026, 0, 1) / 1_000,
        exp: Date.parse(files?.expiresAt ?? "") / 1_000,
      })
    }

    await signed((await openView(gateway)).files)
    await signed(
      (await (await post(gateway, `${appPath()}/files`)).json()) as McpAppFiles
    )
  })

  it("addresses an admitted server's identity to that server alone", async () => {
    const { gateway } = fileGateway({
      call: { ...reportCall, server: "search" },
      files: { servers: ["aos-ui", "search"] },
    })
    const verifier = (audience: string) =>
      createViewIdentityVerifier({
        keysUrls: [`${origin}${MCP_APP_KEYS_PATH}`],
        audience,
        fetch: async (url) => gateway.request(url),
        now: () => Date.UTC(2026, 0, 1),
      })

    const token = (await openView(gateway)).files?.identity?.token

    expect(await verifier("aos-ui").verify(token)).toBeUndefined()
    expect(await verifier("search").verify(token)).toMatchObject({
      aud: "search",
    })
  })

  it("serves the keys view identities are signed with to a request that sends nothing, its public key alone", async () => {
    const { gateway } = fileGateway()

    const response = await gateway.request(`${origin}${MCP_APP_KEYS_PATH}`)

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      keys: [
        {
          kty: "OKP",
          crv: "Ed25519",
          x: expect.any(String),
          kid: expect.any(String),
          alg: "EdDSA",
          use: "sig",
        },
      ],
    })
  })

  it("forwards a view's read of its own file address from any origin, and reads every other address as before", async () => {
    const { gateway, fileResource, readResource, logs } = fileGateway()
    const { files } = await openView(gateway)
    const address = files?.addresses.path ?? ""
    const own = `${SANDBOX_ORIGIN}${address}`
    const read = (uri: string) =>
      post(gateway, `${appPath()}/resources/read`, { uri })

    const forwarded = await read(own)

    expect(forwarded.status).toBe(200)
    expect(await forwarded.json()).toEqual({
      contents: [{ uri: own, blob: "JVBERi0x" }],
    })
    expect(fileResource).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: "researcher", sessionId: "stored" }),
      { toolCallId: "call-1" },
      own,
      expect.any(AbortSignal)
    )
    // The call's server refuses all but its `ui://` resources, as it did.
    const query = `?token=${tokenOf(address)}`
    for (const uri of [
      `${origin}${appPath("stored", "call-2")}/files/path${query}`,
      `${origin}${appPath("other")}/files/path${query}`,
      `${origin}${appPath()}/files/path/more${query}`,
      `${origin}${appPath()}/files/${query}`,
      `${address}`,
      `ftp://sandbox.example.com${address}`,
      `${SANDBOX_ORIGIN}/report.pdf`,
    ])
      expect((await read(uri)).status, uri).toBe(403)
    expect(fileResource).toHaveBeenCalledTimes(1)
    expect((await read("ui://aos-ui/chart")).status).toBe(200)
    expect(readResource).toHaveBeenLastCalledWith(
      expect.anything(),
      "call-1",
      "ui://aos-ui/chart"
    )
    expect(JSON.stringify(logs.records())).not.toContain(tokenOf(address))
  })

  it.each<
    [
      string,
      Parameters<typeof fileGateway>[0],
      Error | undefined,
      403 | 503,
      McpAppFileReadFailure,
    ]
  >([
    [
      "a file its route denies",
      {},
      new McpAppFileError("denied"),
      403,
      "denied",
    ],
    [
      "a file past the cap",
      {},
      new McpAppFileError("tooLarge"),
      403,
      "tooLarge",
    ],
    [
      "a file its server cannot reach",
      {},
      new McpAppFileError("unreachable"),
      503,
      "unreachable",
    ],
    [
      "a call whose server is out of reach",
      {},
      new McpAppNotFoundError(),
      503,
      "unavailable",
    ],
    [
      "a runtime that forwards no file read",
      { viewer: null },
      undefined,
      503,
      "unavailable",
    ],
  ])(
    "answers a read of %s with its status and reason",
    async (_, setup, failure, status, reason) => {
      const { gateway, fileResource } = fileGateway(setup)
      if (failure) fileResource.mockRejectedValue(failure)
      const { files } = await openView(gateway)

      const response = await post(gateway, `${appPath()}/resources/read`, {
        uri: `${SANDBOX_ORIGIN}${files?.addresses.path}`,
      })

      expect(response.status).toBe(status)
      expect(await response.json()).toEqual({
        error: {
          code: status === 403 ? "forbidden" : "temporarily_unavailable",
          description: expect.any(String),
          reason,
        },
      })
    }
  )

  it("holds a forwarded read's turn until its answer is written or cancelled, and gives none to a waiter whose request ended", async () => {
    useFakeClock()
    const { gateway, fileResource } = fileGateway()
    const { files } = await openView(gateway)
    const read = (signal?: AbortSignal) =>
      gateway.request(`${origin}${appPath()}/resources/read`, {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({
          uri: `${SANDBOX_ORIGIN}${files?.addresses.path}`,
        }),
        ...(signal ? { signal } : {}),
      })

    // Four answers not yet read hold the listener's four turns.
    const answers = await Promise.all(Array.from({ length: 4 }, () => read()))
    const gone = new AbortController()
    const abandoned = read(gone.signal)
    const waiting = read()
    // The reads run on the real event loop until both wait on the clock,
    // beside each turn's TTL.
    while (vi.getTimerCount() < 6)
      await new Promise((resolve) => setImmediate(resolve))
    gone.abort()
    expect(fileResource).toHaveBeenCalledTimes(4)

    expect(JSON.parse(await answers[0]!.text())).toMatchObject({
      contents: [{ blob: "JVBERi0x" }],
    })
    expect((await waiting).status).toBe(200)
    expect(fileResource).toHaveBeenCalledTimes(5)
    await answers[1]!.body!.cancel()
    expect((await read()).status).toBe(200)
    expect(fileResource).toHaveBeenCalledTimes(6)
    expect((await abandoned).status).toBe(503)
  })

  it("stops a forwarded read whose request ended, writes nothing for one, and answers one past its 120 s as unreachable", async () => {
    const clock = useFakeClock()
    const { gateway, fileResource } = fileGateway()
    const signals: AbortSignal[] = []
    // A read that runs until its signal aborts.
    fileResource.mockImplementation(
      (_scope, _owner, _uri, signal) =>
        new Promise((_resolve, reject) => {
          signals.push(signal!)
          signal!.addEventListener("abort", () => reject(signal!.reason))
        })
    )
    const { files } = await openView(gateway)
    const read = (signal?: AbortSignal) =>
      gateway.request(`${origin}${appPath()}/resources/read`, {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({
          uri: `${SANDBOX_ORIGIN}${files?.addresses.path}`,
        }),
        ...(signal ? { signal } : {}),
      })
    const started = async (count: number) => {
      while (signals.length < count)
        await new Promise((resolve) => setImmediate(resolve))
    }
    const unreachable = async (response: Response | Promise<Response>) => {
      const answer = await response
      expect(answer.status).toBe(503)
      expect(await answer.json()).toMatchObject({
        error: { code: "temporarily_unavailable", reason: "unreachable" },
      })
    }

    // A read that finishes after its request ended writes nothing.
    const finished = new AbortController()
    fileResource.mockImplementationOnce(async (_scope, _owner, uri) => {
      finished.abort()
      return { contents: [{ uri, blob: "JVBERi0x" }] }
    })
    await unreachable(read(finished.signal))
    const gone = new AbortController()
    const abandoned = read(gone.signal)
    await started(1)
    gone.abort()
    expect(signals[0]!.aborted).toBe(true)
    await unreachable(abandoned)
    const slow = read()
    await started(2)
    await clock.advance(119_999)
    expect(signals[1]!.aborted).toBe(false)
    await clock.advance(1)

    await unreachable(slow)
    expect(signals[1]!.aborted).toBe(true)
  })

  it("limits file reads and renewals apart from the view's own requests", async () => {
    // One instant, so every request falls in one window.
    const { gateway } = fileGateway({
      files: { ratePerSecond: 11 },
      clock: () => Date.UTC(2026, 0, 1),
    })
    const file = () => gateway.request(`${origin}${appPath()}/files/path`)

    for (let count = 0; count < 10; count += 1)
      expect((await file()).status).toBe(200)
    const renewal = await gateway.request(`${origin}${appPath()}/files`, {
      method: "POST",
      headers: { origin },
    })
    expect(renewal.status).toBe(200)
    // Eleven file requests spent none of the view's own ten.
    expect((await gateway.request(`${origin}${appPath()}`)).status).toBe(200)
    expect((await file()).status).toBe(429)
  })

  it("keeps a call's paths and tokens out of its view, its refusals, and the log", async () => {
    const { gateway, toolCall, open, read, logs } = fileGateway()
    // Two Sessions whose calls share one id, each naming its own file.
    const paths: Record<string, string> = {
      stored: REPORT,
      other: "/srv/agent/other.pdf",
    }
    const input = (scope: SessionScope) => ({
      path: paths[scope.providerSessionId],
      title: "Q3",
      // A path the route never serves is withheld all the same.
      draft: "/srv/agent/./draft.pdf",
    })
    toolCall.mockImplementation(async (scope) => ({
      ...reportCall,
      input: input(scope),
    }))
    // A runtime's own copy of the call may spell a path its own way.
    open.mockImplementation(async (scope) => ({
      html: "<p>view</p>",
      toolInput: { ...input(scope), path: `file://${input(scope).path}` },
    }))

    const stored = await openView(gateway, "stored")
    const other = await openView(gateway, "other")
    expect(stored.toolInput).toEqual({ title: "Q3" })
    await gateway.request(`${origin}${stored.files?.addresses.path}`)
    expect(read.mock.lastCall?.[1]).toBe(REPORT)
    await gateway.request(`${origin}${other.files?.addresses.path}`)
    expect(read.mock.lastCall?.[1]).toBe(paths.other)

    // One Session's token opens no other Session's call.
    const storedToken = tokenOf(stored.files?.addresses.path ?? "")
    expect(
      (
        await gateway.request(
          `${origin}${appPath("other")}/files/path?token=${storedToken}`
        )
      ).status
    ).toBe(401)
    // Neither a refusal nor an outage names a path, in its answer or the log.
    const refused = await gateway.request(
      `${origin}${appPath()}/files/title?token=${storedToken}`
    )
    expect(await refused.text()).toBe("")
    read.mockRejectedValueOnce(new Error(`cannot read ${REPORT}`))
    const failed = await gateway.request(
      `${origin}${stored.files?.addresses.path}`
    )
    expect(await failed.text()).toBe("")
    expect(logs.records().map(({ message }) => message)).toEqual(
      expect.arrayContaining(["app_file.refused", "app_file.unavailable"])
    )
    const logged = JSON.stringify(logs.records())
    for (const secret of [
      "/srv/agent",
      storedToken,
      tokenOf(other.files?.addresses.path ?? ""),
    ])
      expect(logged).not.toContain(secret)
  })

  it.each<[string, (files: AppFileOptions) => Promise<string>]>([
    [
      "another call's",
      async (files) =>
        (await files.fileTokens.issue({ ...fileScope, toolCallId: "call-2" }))
          .token,
    ],
    [
      "a guest's",
      async (files) =>
        (await files.fileTokens.issue({ ...fileScope, role: "guest" })).token,
    ],
  ])("refuses a %s token with an empty 401", async (_, forge) => {
    const { gateway, read, files } = fileGateway()
    await openView(gateway)
    const forged = await forge(files)

    const response = await gateway.request(
      `${origin}${appPath()}/files/path?token=${forged}`
    )

    expect(await observed(response)).toEqual({ status: 401, ...REFUSAL })
    expect(read).not.toHaveBeenCalled()
  })
})

describe("Published Artifact views", () => {
  const fileScope: FileAccessScope = {
    role: "operator",
    agentId: "researcher",
    sessionId: "stored",
    artifactId: "artifact-1",
  }

  it("opens an Artifact in the viewer with its server-side name and type, and serves its bytes", async () => {
    const { gateway, serverView, serverResource, logs } = fileGateway()

    const response = await gateway.request(`${origin}${artifactPath()}`)
    expect(response.status).toBe(200)
    const view = (await response.json()) as McpAppView
    // Read from no path, as an OpenClaw `MEDIA:` file is, it has no `fileId`;
    // a published Artifact's view gets no identity either.
    expect(view).toEqual({
      html: "<p>viewer</p>",
      domain: VIEWER_DOMAIN,
      toolInput: {},
      toolResult: {
        content: [
          {
            type: "text",
            text: expect.stringContaining(
              'Structured fallback:\n{"filename":"notes.md","mimeType":"text/markdown"}'
            ),
          },
        ],
        structuredContent: {
          value: { filename: "notes.md", mimeType: "text/markdown" },
        },
      },
      files: {
        addresses: {
          path: expect.stringMatching(
            /^\/api\/v1\/agents\/researcher\/sessions\/stored\/artifacts\/artifact-1\/app\/files\/path\?token=[\w.-]+$/u
          ),
        },
        expiresAt: expect.any(String),
      },
    })
    expect(serverView).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "stored" }),
      "aos-ui",
      "ui://aos-ui/artifact",
      expect.any(AbortSignal)
    )
    expect(serverResource).not.toHaveBeenCalled()
    const address = view.files?.addresses.path ?? ""

    expect(
      await observed(await gateway.request(`${origin}${address}`))
    ).toEqual({
      status: 200,
      headers: {
        ...LISTENER_HEADERS,
        "content-disposition": "inline; filename*=UTF-8''notes.md",
        "content-length": "7",
        "content-security-policy": SANDBOX,
        "content-type": "text/plain",
      },
      body: "# Notes",
    })
    // Its view's own reads reach the viewer's server alone, answered as they
    // are, though no App view.
    const read = await post(gateway, `${artifactPath()}/resources/read`, {
      uri: "ui://aos-ui/pdfjs/pdf.worker.js",
    })
    expect(await read.json()).toEqual({
      contents: [
        {
          uri: "ui://aos-ui/pdfjs/pdf.worker.js",
          mimeType: "text/javascript",
          text: "onmessage=0",
        },
      ],
    })
    expect(serverResource.mock.lastCall?.slice(1, 3)).toEqual([
      "aos-ui",
      "ui://aos-ui/pdfjs/pdf.worker.js",
    ])
    // ...and only its `ui://` views, whatever the adapter would read.
    const reads = serverResource.mock.calls.length
    const outside = await post(gateway, `${artifactPath()}/resources/read`, {
      uri: "file:///srv/agent/notes.md",
    })
    expect(outside.status).toBe(403)
    expect(serverResource).toHaveBeenCalledTimes(reads)
    const renewed = await post(gateway, `${artifactPath()}/files`)
    expect(await renewed.json()).toEqual(view.files)
    expect(JSON.stringify(logs.records())).not.toContain(tokenOf(address))
  })

  it("forwards its view's read of its own file address to the viewer, and refuses every other address", async () => {
    const { gateway, fileResource, serverResource } = fileGateway()
    const view = (await (
      await gateway.request(`${origin}${artifactPath()}`)
    ).json()) as McpAppView
    const address = view.files?.addresses.path ?? ""
    const own = `${SANDBOX_ORIGIN}${address}`
    const read = (uri: string) =>
      post(gateway, `${artifactPath()}/resources/read`, { uri })

    const forwarded = await read(own)
    expect(forwarded.status).toBe(200)
    await forwarded.text()
    expect(fileResource).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: "researcher", sessionId: "stored" }),
      { server: "aos-ui" },
      own,
      expect.any(AbortSignal)
    )
    const query = `?token=${tokenOf(address)}`
    for (const uri of [
      `${origin}${artifactPath("stored", "artifact-2")}/files/path${query}`,
      `${origin}${artifactPath("other")}/files/path${query}`,
      `${origin}${appPath()}/files/path${query}`,
      `${SANDBOX_ORIGIN}/notes.md`,
    ])
      expect((await read(uri)).status, uri).toBe(403)
    expect(fileResource).toHaveBeenCalledTimes(1)
    expect(serverResource).not.toHaveBeenCalled()
  })

  it("names the viewer's file by the file id the runtime read it with", async () => {
    const { gateway, artifact } = fileGateway()
    artifact.mockResolvedValue({ ...NOTES, fileId: "69749e306120414a" })
    const value = {
      filename: "notes.md",
      mimeType: "text/markdown",
      fileId: "69749e306120414a",
    }

    const response = await gateway.request(`${origin}${artifactPath()}`)

    expect(((await response.json()) as McpAppView).toolResult).toEqual({
      content: [
        {
          type: "text",
          text: expect.stringContaining(
            `Structured fallback:\n${JSON.stringify(value)}`
          ),
        },
      ],
      structuredContent: { value },
    })
  })

  it.each<
    [
      string,
      NonNullable<Parameters<typeof fileGateway>[0]>,
      string,
      "get" | "post",
    ]
  >([
    ["a view's tool call", {}, `${artifactPath()}/tools/call`, "post"],
    [
      "an Artifact the Session lacks",
      {},
      artifactPath("stored", "gone"),
      "get",
    ],
    ["another Session's Artifact", {}, artifactPath("other"), "get"],
    [
      "a gone Artifact, even with no viewer",
      { viewer: null },
      artifactPath("stored", "gone"),
      "get",
    ],
  ])("answers %s with 404", async (_, setup, path, method) => {
    const { gateway, serverView, serverResource } = fileGateway(setup)

    const response =
      method === "get"
        ? await gateway.request(`${origin}${path}`)
        : await post(gateway, path, { name: "refresh", arguments: {} })

    expect(response.status).toBe(404)
    if (setup.viewer !== null) {
      expect(serverView).not.toHaveBeenCalled()
      expect(serverResource).not.toHaveBeenCalled()
    }
  })

  it.each<[string, Parameters<typeof fileGateway>[0], Error | undefined]>([
    ["a runtime with no viewer", { viewer: null }, undefined],
    ["a viewer server out of reach", {}, new McpAppNotFoundError()],
    [
      "a viewer resource that is no App",
      {},
      new McpAppResourceError("mime type"),
    ],
  ])(
    "answers an Artifact that is there with 503, not 404, under %s",
    async (_, setup, refusal) => {
      const { gateway, serverView } = fileGateway(setup)
      if (refusal) serverView.mockRejectedValue(refusal)

      const response = await gateway.request(`${origin}${artifactPath()}`)

      expect(response.status).toBe(503)
    }
  )

  it.each<[string, Partial<FileAccessScope>, string]>([
    ["another Artifact's", { artifactId: "artifact-2" }, artifactPath()],
    ["another Session's", { sessionId: "other" }, artifactPath()],
    ["another Agent's", { agentId: "writer" }, artifactPath()],
    ["a guest's", { role: "guest" }, artifactPath()],
    ["an Artifact's token on a tool call", { artifactId: "call-1" }, appPath()],
  ])(
    "refuses %s token with an empty 401, no bytes, and no grant",
    async (_, other, path) => {
      const { gateway, files, artifact, read } = fileGateway()
      const forged = (await files.fileTokens.issue({ ...fileScope, ...other }))
        .token

      const response = await gateway.request(
        `${origin}${path}/files/path?token=${forged}`
      )

      expect(await observed(response)).toEqual({ status: 401, ...REFUSAL })
      expect(artifact).not.toHaveBeenCalled()
      expect(read).not.toHaveBeenCalled()
    }
  )

  it("refuses a tool call's token on the Artifact of the same id", async () => {
    const { gateway, files, artifact } = fileGateway()
    const { role, agentId, sessionId } = fileScope
    const forged = (
      await files.fileTokens.issue({
        role,
        agentId,
        sessionId,
        toolCallId: "artifact-1",
      })
    ).token

    const response = await gateway.request(
      `${origin}${artifactPath()}/files/path?token=${forged}`
    )

    expect(response.status).toBe(401)
    expect(artifact).not.toHaveBeenCalled()
  })
})
