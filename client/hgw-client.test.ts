import { describe, expect, it, vi } from "vitest"

import type { ErrorResponse } from "../protocol"
import {
  HgwClientError,
  HgwRemoteClient,
  McpAppFileReadError,
} from "./hgw-client"

const AGENT_ID = "researcher"
const SESSION_ID = "opaque-session-1"

/** The normalized deployment descriptor the REST runtime route serves. */
function runtimeInfo() {
  return {
    runtime: { id: "hermes", name: "Hermes" },
    status: "ready",
    capabilities: {
      agentCatalog: { status: "available" },
      agentVisibility: { status: "available", concurrency: "revision" },
      sessionCatalog: {
        status: "available",
        scope: "workspace",
        order: "recent",
        defaultPageSize: 50,
        maxPageSize: 100,
        maxWindow: 1_000,
      },
      sessionHistory: {
        status: "available",
        order: "chronological",
        compacted: true,
        loading: "on-open",
        defaultPageSize: 200,
        maxPageSize: 500,
      },
      sessionDetail: { status: "available" },
      sessionCreation: { status: "available" },
      sessionTitle: { status: "available" },
      sessionArchival: { status: "available" },
      sessionPin: { status: "available" },
      sessionDeletion: { status: "available" },
      sessionTurn: { status: "available" },
      sessionStop: { status: "available" },
      sessionSteer: { status: "available" },
      sessionReadState: { status: "available" },
    },
  }
}

/** Serves every byte route the client still owns, and nothing else. */
function byteFetcher() {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input)
    if (path.endsWith("/runtime")) return Response.json(runtimeInfo())
    if (path.endsWith("/attachments/stage")) {
      expect(init?.method).toBe("POST")
      return Response.json({
        stageId: "stage-1",
        attachments: [
          { type: "file", filename: "brief.pdf", mimeType: "application/pdf" },
        ],
      })
    }
    if (path.includes("/artifacts/"))
      return new Response(Uint8Array.from([1, 2, 3]), {
        headers: { "content-type": "application/pdf" },
      })
    if (path.endsWith("/audio/transcribe")) {
      expect(init?.method).toBe("POST")
      return Response.json({ transcript: "Hello" })
    }
    if (path.endsWith("/audio/speak"))
      return new Response(Uint8Array.from([1, 2]), {
        headers: { "content-type": "audio/mpeg" },
      })
    throw new Error(`Unexpected normalized request: ${path}`)
  })
}

describe("normalized AOS REST byte client", () => {
  it("reads the deployment descriptor from the same-origin runtime route", async () => {
    const fetcher = byteFetcher()
    const client = new HgwRemoteClient({ fetcher })

    await expect(client.runtimeInfo()).resolves.toMatchObject({
      status: "ready",
    })

    expect(fetcher.mock.calls.map(([input]) => String(input))).toEqual([
      "/api/v1/runtime",
    ])
    expect(fetcher.mock.calls[0]?.[1]).toMatchObject({
      credentials: "same-origin",
    })
  })

  it("reads a response carrying keys it does not know, top level and nested, as the fields it knows, and still refuses a known one it cannot read", async () => {
    const read = (body: unknown) =>
      new HgwRemoteClient({
        fetcher: vi.fn(async () => Response.json(body)),
      }).runtimeInfo()
    const known = runtimeInfo()
    const later = {
      ...known,
      region: "eu",
      runtime: { ...known.runtime, build: "7" },
      capabilities: {
        ...known.capabilities,
        sessionPin: { status: "available", since: 2 },
      },
    }

    await expect(read(later)).resolves.toEqual(known)
    for (const unreadable of [
      { ...later, status: 5 },
      // A value an enum does not name is no new key: it still fails.
      { ...later, status: "paused" },
    ])
      await expect(read(unreadable)).rejects.toMatchObject({
        kind: "gateway-failure",
      })
  })

  it("uses a normalized error description instead of gateway response details", async () => {
    const client = new HgwRemoteClient({
      fetcher: vi.fn(async () =>
        Response.json(
          {
            error: {
              code: "temporarily_unavailable",
              description:
                "The service is temporarily unavailable. Please try again.",
            },
          },
          { status: 503 }
        )
      ),
    })

    await expect(client.runtimeInfo()).rejects.toMatchObject({
      name: "HgwClientError",
      kind: "provider-unavailable",
      code: "temporarily_unavailable",
      message: "The service is temporarily unavailable. Please try again.",
    } satisfies Partial<HgwClientError>)
  })

  it("reports an unreachable gateway separately from a gateway failure", async () => {
    const offline = new HgwRemoteClient({
      fetcher: vi.fn(async () => {
        throw new Error("network down")
      }),
    })
    const invalid = new HgwRemoteClient({
      fetcher: vi.fn(async () => Response.json({ status: "ready" })),
    })

    await expect(offline.runtimeInfo()).rejects.toMatchObject({
      kind: "connection-interrupted",
    })
    await expect(invalid.runtimeInfo()).rejects.toMatchObject({
      kind: "gateway-failure",
    })
  })

  it("routes Session bytes through the Agent that owns the Session", async () => {
    const fetcher = byteFetcher()
    const client = new HgwRemoteClient({ fetcher })
    client.adoptSessionOwnership(SESSION_ID, AGENT_ID)

    await expect(
      client.stageAttachments(SESSION_ID, [
        {
          type: "file",
          filename: "brief.pdf",
          mimeType: "application/pdf",
          dataUrl: "data:application/pdf;base64,AQ==",
        },
      ])
    ).resolves.toMatchObject({ stageId: "stage-1" })
    await expect(
      client.readArtifact(SESSION_ID, "artifact-1")
    ).resolves.toBeInstanceOf(Blob)
    await expect(
      client.transcribe(SESSION_ID, new Blob(["audio"], { type: "audio/webm" }))
    ).resolves.toBe("Hello")
    await expect(client.speak(SESSION_ID, "Hello")).resolves.toBeInstanceOf(
      Blob
    )

    expect(fetcher.mock.calls.map(([input]) => String(input))).toEqual([
      "/api/v1/agents/researcher/sessions/opaque-session-1/attachments/stage",
      "/api/v1/agents/researcher/sessions/opaque-session-1/artifacts/artifact-1",
      "/api/v1/agents/researcher/audio/transcribe",
      "/api/v1/agents/researcher/audio/speak",
    ])
    expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toEqual({
      attachments: [
        {
          type: "file",
          filename: "brief.pdf",
          mimeType: "application/pdf",
          dataUrl: "data:application/pdf;base64,AQ==",
        },
      ],
    })
  })

  it("refuses Session bytes until ownership is known and never reassigns it", async () => {
    const fetcher = byteFetcher()
    const client = new HgwRemoteClient({ fetcher })

    await expect(
      client.readArtifact(SESSION_ID, "artifact-1")
    ).rejects.toThrow()
    client.adoptSessionOwnership(SESSION_ID, AGENT_ID)
    expect(() =>
      client.adoptSessionOwnership(SESSION_ID, AGENT_ID)
    ).not.toThrow()
    expect(() => client.adoptSessionOwnership(SESSION_ID, "other")).toThrow()
    expect(() => client.adoptSessionOwnership("", AGENT_ID)).toThrow()
    expect(fetcher).not.toHaveBeenCalled()
  })

  it("uses an Agent directly for draft voice without requiring Session ownership", async () => {
    const fetcher = byteFetcher()
    const client = new HgwRemoteClient({ fetcher })

    await expect(
      client.transcribeForAgent(
        AGENT_ID,
        new Blob(["audio"], { type: "audio/webm" })
      )
    ).resolves.toBe("Hello")
    await expect(
      client.speakForAgent(AGENT_ID, "Hello")
    ).resolves.toBeInstanceOf(Blob)

    expect(fetcher.mock.calls.map(([input]) => String(input))).toEqual([
      "/api/v1/agents/researcher/audio/transcribe",
      "/api/v1/agents/researcher/audio/speak",
    ])
  })

  it("serves an invited guest from its own base path and bearer invitation", async () => {
    const fetcher = byteFetcher()
    const client = new HgwRemoteClient({
      fetcher,
      basePath: "/api/v1",
      authorization: "Bearer invitation-token",
    })
    client.adoptSessionOwnership("guest_ref", AGENT_ID)

    await expect(
      client.readArtifact("guest_ref", "artifact-1")
    ).resolves.toBeInstanceOf(Blob)

    expect(String(fetcher.mock.calls[0]?.[0])).toBe(
      "/api/v1/agents/researcher/sessions/guest_ref/artifacts/artifact-1"
    )
    expect(
      new Headers(fetcher.mock.calls[0]?.[1]?.headers).get("authorization")
    ).toBe("Bearer invitation-token")
  })

  it("rejects byte requests and responses it cannot trust", async () => {
    const client = new HgwRemoteClient({
      fetcher: vi.fn(async () => new Response(Uint8Array.from([1]))),
    })
    client.adoptSessionOwnership(SESSION_ID, AGENT_ID)

    await expect(client.readArtifact(SESSION_ID, "   ")).rejects.toMatchObject({
      kind: "gateway-failure",
    })
    await expect(
      client.transcribe(SESSION_ID, new Blob([], { type: "" }))
    ).rejects.toMatchObject({ kind: "gateway-failure" })
    // A blob response without a declared media type cannot be presented safely.
    await expect(
      client.readArtifact(SESSION_ID, "artifact-1")
    ).rejects.toMatchObject({ kind: "gateway-failure" })
  })

  it("separates a pruned artifact from a gateway failure and a provider outage", async () => {
    const pruned = new HgwRemoteClient({
      fetcher: vi.fn(async () =>
        Response.json(
          { error: { code: "not_found", description: "Artifact not found" } },
          { status: 404 }
        )
      ),
    })
    pruned.adoptSessionOwnership(SESSION_ID, AGENT_ID)
    const outage = new HgwRemoteClient({
      fetcher: vi.fn(async () =>
        Response.json(
          { error: { code: "temporarily_unavailable", description: "Later" } },
          { status: 503 }
        )
      ),
    })
    outage.adoptSessionOwnership(SESSION_ID, AGENT_ID)

    await expect(
      pruned.readArtifact(SESSION_ID, "artifact-1")
    ).rejects.toMatchObject({
      name: "HgwClientError",
      kind: "artifact-missing",
      message: "Artifact not found",
    } satisfies Partial<HgwClientError>)
    // Only the artifact read reads a 404 as bytes the provider no longer holds.
    await expect(pruned.speak(SESSION_ID, "Hello")).rejects.toMatchObject({
      kind: "gateway-failure",
    })
    await expect(
      outage.readArtifact(SESSION_ID, "artifact-1")
    ).rejects.toMatchObject({ kind: "provider-unavailable" })
  })
})

describe("this device's push subscription", () => {
  const subscription = {
    endpoint: "https://push.example/endpoint-1",
    keys: { p256dh: "p".repeat(87), auth: "a".repeat(22) },
  }
  const registration = {
    subscription,
    locale: "he" as const,
    categories: { input: true, failure: true, completion: false },
  }

  it("reads what the deployment offers and refuses a descriptor it cannot trust", async () => {
    const available = new HgwRemoteClient({
      fetcher: vi.fn(async () =>
        Response.json({ status: "available", publicKey: "k".repeat(87) })
      ),
    })
    const malformed = new HgwRemoteClient({
      fetcher: vi.fn(async () =>
        Response.json({ status: "available", publicKey: "too-short" })
      ),
    })

    await expect(available.pushInfo()).resolves.toEqual({
      status: "available",
      publicKey: "k".repeat(87),
    })
    await expect(malformed.pushInfo()).rejects.toMatchObject({
      kind: "gateway-failure",
    })
  })

  it("registers and retires this device on the subscriptions route, by its transport", async () => {
    const fetcher = vi.fn<
      (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
    >(async () => new Response(null, { status: 204 }))
    const client = new HgwRemoteClient({ fetcher })
    const token = "0f".repeat(32)
    const apns = {
      transport: "apns" as const,
      token,
      environment: "sandbox" as const,
      locale: "en" as const,
      categories: registration.categories,
    }

    await client.putPushSubscription(registration)
    await client.deletePushSubscription({ endpoint: subscription.endpoint })
    await client.putPushSubscription(apns)
    await client.deletePushSubscription({ transport: "apns", token })

    expect(
      fetcher.mock.calls.map(([input, init]) => [
        String(input),
        init?.method,
        init?.body,
      ])
    ).toEqual([
      ["/api/v1/push/subscriptions", "PUT", JSON.stringify(registration)],
      [
        "/api/v1/push/subscriptions",
        "DELETE",
        JSON.stringify({ endpoint: subscription.endpoint }),
      ],
      ["/api/v1/push/subscriptions", "PUT", JSON.stringify(apns)],
      [
        "/api/v1/push/subscriptions",
        "DELETE",
        JSON.stringify({ transport: "apns", token }),
      ],
    ])
  })

  it("refuses a device it cannot name and reports gateway failures", async () => {
    const client = new HgwRemoteClient({
      fetcher: vi.fn(async () => new Response(null, { status: 500 })),
    })

    for (const device of [
      { endpoint: "" },
      { transport: "apns" as const, token: "not-a-token" },
    ])
      await expect(client.deletePushSubscription(device)).rejects.toMatchObject(
        { kind: "gateway-failure", message: "Invalid push subscription" }
      )
    await expect(
      client.putPushSubscription(registration)
    ).rejects.toMatchObject({ kind: "gateway-failure" })
  })
})

describe("MCP App routes", () => {
  const APP_PATH = "/tool-calls/call%2F1/app"

  function appFetcher() {
    return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input)
      if (path.endsWith("/app")) return Response.json({ html: "<p>app</p>" })
      if (path.endsWith("/app/tools/call")) {
        expect(init?.method).toBe("POST")
        return Response.json({ content: [{ type: "text", text: "ok" }] })
      }
      if (path.endsWith("/app/resources/read")) {
        expect(init?.method).toBe("POST")
        return Response.json({
          contents: [{ uri: "ui://board/data", text: "{}" }],
        })
      }
      if (path.endsWith("/app/ui/update-model-context")) {
        expect(init?.method).toBe("POST")
        return Response.json({})
      }
      throw new Error(`Unexpected normalized request: ${path}`)
    })
  }

  it("opens a view, calls its tools, reads its resources, and updates its model context by tool call", async () => {
    const fetcher = appFetcher()
    const client = new HgwRemoteClient({ fetcher })
    client.adoptSessionOwnership(SESSION_ID, AGENT_ID)

    await expect(
      client.openMcpApp(SESSION_ID, { toolCallId: "call/1" })
    ).resolves.toEqual({
      html: "<p>app</p>",
    })
    await expect(
      client.callMcpAppTool(SESSION_ID, "call/1", {
        name: "refresh",
        arguments: { board: "launch" },
      })
    ).resolves.toMatchObject({ content: [{ type: "text", text: "ok" }] })
    await expect(
      client.readMcpAppResource(
        SESSION_ID,
        { toolCallId: "call/1" },
        {
          uri: "ui://board/data",
        }
      )
    ).resolves.toMatchObject({ contents: [{ uri: "ui://board/data" }] })
    const context = {
      content: [{ type: "text" as const, text: "Launch board selected" }],
      structuredContent: { board: "launch" },
    }
    await expect(
      client.updateMcpAppModelContext(SESSION_ID, "call/1", context)
    ).resolves.toEqual({})

    const base = `/api/v1/agents/researcher/sessions/opaque-session-1${APP_PATH}`
    expect(fetcher.mock.calls.map(([input]) => String(input))).toEqual([
      base,
      `${base}/tools/call`,
      `${base}/resources/read`,
      `${base}/ui/update-model-context`,
    ])
    expect(JSON.parse(String(fetcher.mock.calls[3]?.[1]?.body))).toEqual(
      context
    )
    expect(JSON.parse(String(fetcher.mock.calls[1]?.[1]?.body))).toEqual({
      name: "refresh",
      arguments: { board: "launch" },
    })
    expect(JSON.parse(String(fetcher.mock.calls[2]?.[1]?.body))).toEqual({
      uri: "ui://board/data",
    })
  })

  it("serves an invited guest's App from its own base path and invitation", async () => {
    const fetcher = appFetcher()
    const client = new HgwRemoteClient({
      fetcher,
      basePath: "/api/v1",
      authorization: "Bearer invitation-token",
    })
    client.adoptSessionOwnership("guest_ref", AGENT_ID)

    await client.openMcpApp("guest_ref", { toolCallId: "call/1" })

    expect(String(fetcher.mock.calls[0]?.[0])).toBe(
      `/api/v1/agents/researcher/sessions/guest_ref${APP_PATH}`
    )
    expect(
      new Headers(fetcher.mock.calls[0]?.[1]?.headers).get("authorization")
    ).toBe("Bearer invitation-token")
  })

  it.each<[number, ErrorResponse["error"], boolean]>([
    [
      403,
      { code: "forbidden", description: "Refused.", reason: "denied" },
      true,
    ],
    [
      503,
      {
        code: "temporarily_unavailable",
        description: "Try again.",
        reason: "unreachable",
      },
      true,
    ],
    // A refused `ui://` read names no reason.
    [403, { code: "forbidden", description: "Refused." }, false],
  ])(
    "rejects a resource read answered %i with the reason it names",
    async (status, error, named) => {
      const client = new HgwRemoteClient({
        fetcher: vi.fn(async () => Response.json({ error }, { status })),
      })
      client.adoptSessionOwnership(SESSION_ID, AGENT_ID)

      const failure: unknown = await client
        .readMcpAppResource(
          SESSION_ID,
          { artifactId: "artifact-1" },
          { uri: "https://sandbox.example.com/files/path?token=synthetic" }
        )
        .catch((rejection: unknown) => rejection)

      expect(failure).toBeInstanceOf(HgwClientError)
      expect(failure instanceof McpAppFileReadError).toBe(named)
      expect(failure).toMatchObject({
        kind: status === 503 ? "provider-unavailable" : "gateway-failure",
        code: error.code,
        status,
        ...(named ? { reason: error.reason } : {}),
      })
    }
  )

  it("refuses an empty tool call id before asking the gateway", async () => {
    const fetcher = appFetcher()
    const client = new HgwRemoteClient({ fetcher })
    client.adoptSessionOwnership(SESSION_ID, AGENT_ID)

    await expect(
      client.openMcpApp(SESSION_ID, { toolCallId: "" })
    ).rejects.toMatchObject({
      kind: "gateway-failure",
    })
    expect(fetcher).not.toHaveBeenCalled()
  })

  it("hands a view absolute file addresses and its identity, and renews both with a bare POST", async () => {
    const files = `/api/v1/agents/researcher/sessions/opaque-session-1${APP_PATH}/files`
    const identity = (token: string) => ({
      token,
      expiresAt: "2026-09-30T12:10:00.000Z",
    })
    const fetcher = vi.fn<
      (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
    >(async (input) =>
      String(input).endsWith("/app/files")
        ? Response.json({
            addresses: { path: `${files}/path?token=next` },
            identity: identity("synthetic.next.identity"),
          })
        : Response.json({
            html: "<p>app</p>",
            files: {
              addresses: { path: `${files}/path?token=first` },
              expiresAt: "2026-09-30T12:10:00.000Z",
              identity: identity("synthetic.first.identity"),
            },
          })
    )
    const client = new HgwRemoteClient({
      fetcher,
      origin: "https://aos.example",
    })
    client.adoptSessionOwnership(SESSION_ID, AGENT_ID)

    await expect(
      client.openMcpApp(SESSION_ID, { toolCallId: "call/1" })
    ).resolves.toEqual({
      html: "<p>app</p>",
      files: {
        addresses: { path: `https://aos.example${files}/path?token=first` },
        expiresAt: "2026-09-30T12:10:00.000Z",
        identity: identity("synthetic.first.identity"),
      },
    })
    await expect(
      client.renewMcpAppFiles(SESSION_ID, { toolCallId: "call/1" })
    ).resolves.toEqual({
      addresses: { path: `https://aos.example${files}/path?token=next` },
      identity: identity("synthetic.next.identity"),
    })
    const [renewal, init] = fetcher.mock.calls[1] ?? []
    expect(String(renewal)).toBe(files)
    expect(init).toMatchObject({ method: "POST" })
    expect(init?.body).toBeUndefined()
  })
})

describe("the Tailscale node's state", () => {
  it("reads the node's state from its route, and refuses a sign-in URL that is not https", async () => {
    const signIn = "https://login.tailscale.com/a/0000synthetic"
    const fetcher = vi.fn<
      (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
    >(async () =>
      Response.json({ state: "needs_login", loginUrl: signIn, later: true })
    )
    const insecure = new HgwRemoteClient({
      fetcher: vi.fn(async () =>
        Response.json({
          state: "needs_login",
          loginUrl: "http://login.example.test/a/1",
        })
      ),
    })

    await expect(new HgwRemoteClient({ fetcher }).tailscale()).resolves.toEqual(
      { state: "needs_login", loginUrl: signIn }
    )
    expect(fetcher.mock.calls[0]![0]).toBe("/api/v1/tailscale")
    await expect(insecure.tailscale()).rejects.toMatchObject({
      kind: "gateway-failure",
    })
  })
})
