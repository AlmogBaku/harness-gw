// @vitest-environment node

import { createHash } from "node:crypto"

import { SignJWT } from "jose"
import { describe, expect, it, vi } from "vitest"

import { useFakeClock } from "../../test/support/fake-clock"
import { artifactIds } from "../../test/support/history-artifacts"
import { captureLogs } from "../../test/support/log-capture"
import { INTERACTION_PROTOCOL } from "../../protocol"
import type { McpAppFiles, McpAppView } from "../../protocol/mcp-apps"
import { artifactFileId, createViewIdentityVerifier } from "../../protocol/node"
import { MCP_APP_KEYS_PATH } from "../../protocol/view-identity"
import { createGatewayApp } from "../app"
import {
  createFileAccessTokenService,
  type FileAccessScope,
} from "../auth/file-access-token"
import {
  createGuestInvitationService,
  type GuestInvitationService,
} from "../auth/guest-invitation"
import { createViewIdentityService } from "../auth/view-identity"
import { createAppFileCalls } from "../core/app-files"
import type {
  RuntimeInstance,
  ServerFileReader,
  ServerMcpApps,
  ServerTurnEngine,
  ServerRuntime,
  SessionScope,
} from "../core/runtime"
import { failureOf } from "../core/failures"
import { withHistoryImageArtifacts } from "../core/history-image-artifacts"
import { providerSessionId } from "../core/ids"
import { SessionCoordinator } from "../core/session-coordinator"
import { READY_LINK } from "../core/link"
import { McpAppFileError } from "../mcp-apps/client"
import { McpAppNotFoundError } from "../mcp-apps/fallback"
import { appFileSettings, type AppFileOptions } from "../routes/app-files"
import { createGuestApp } from "./app"

const NOW = 1_700_000_000_000
const ORIGIN = "https://guest.example.test"
const AGENT = "researcher"
const REF = "guest_ref"
const STORED = "stored-session"
/** The invited Session's public id, as its own row names it. */
const PUBLIC = "public-session"
const KEY = new Uint8Array(32).fill(7)

function invitations() {
  return createGuestInvitationService({
    issuer: "aos-invite",
    audience: "aos-guest",
    deploymentId: "deployment-a",
    runtimeId: "hermes-primary",
    keys: [{ id: "current", secret: KEY }],
    now: () => NOW,
  })
}

function workspaceCapabilities() {
  return {
    workspace: {
      models: {
        status: "available",
        scope: "session",
        selection: "native-session",
        choices: "provider-reported",
      },
      context: {
        status: "available",
        scope: "session",
        source: "provider-usage-or-estimate",
        breakdown: "provider-categories",
      },
      todos: { status: "unavailable", reason: "not-supported" },
      activity: { status: "unavailable", reason: "not-supported" },
    },
    interactions: {
      steering: { status: "unavailable", reason: "not-supported" },
      rewind: { status: "available", scope: "user-turn" },
      approvals: {
        status: "available",
        protocol: INTERACTION_PROTOCOL,
        scope: "turn",
        choices: [
          { value: "once", scope: "request" },
          { value: "session", scope: "session" },
          { value: "always", scope: "agent" },
          { value: "deny", scope: "request" },
        ],
        maxPending: 1,
      },
      questions: {
        status: "available",
        protocol: INTERACTION_PROTOCOL,
        scope: "turn",
        answerModes: ["single", "multiple", "free-text"],
        cancellation: "native-empty-answer",
        maxQuestions: 10,
        maxChoicesPerQuestion: 10,
        maxAnswerValuesPerQuestion: 10,
        maxStringBytes: 2_000,
      },
      reactions: { status: "unavailable", reason: "not-supported" },
    },
    content: {
      attachments: {
        status: "available",
        scope: "session",
        inputs: ["image", "file"],
        imageMimeTypes: ["image/png"],
        fileMimeTypes: "valid-type/subtype",
        maxMimeTypeBytes: 256,
        maxFilenameBytes: 4_096,
        maxCount: 8,
        maxImageBytes: 1_000_000,
        maxFileBytes: 1_000_000,
        maxTotalBytes: 2_000_000,
      },
      artifacts: { status: "available", scope: "session", maxBytes: 1_000_000 },
      mcpApps: { status: "unavailable", reason: "not-supported" },
      transcription: { status: "unavailable", reason: "not-supported" },
      speech: { status: "unavailable", reason: "not-supported" },
    },
  }
}

function harness(options: { existing?: boolean; files?: AppFileOptions } = {}) {
  const engine: ServerTurnEngine = { start: vi.fn(), recover: vi.fn() }
  const resolveInvitedSession = vi.fn(
    async (_agent: string, _ref: string, create?: object) =>
      options.existing || create
        ? { providerSessionId: STORED, created: !options.existing }
        : undefined
  )
  const artifact = vi.fn(async () => ({
    bytes: Uint8Array.of(9, 8, 7),
    mimeType: "audio/mpeg",
    filename: "briefing.mp3",
  }))
  const publicError = vi.fn<ServerRuntime["publicError"]>(() => undefined)
  const speak = vi.fn(async () => ({
    bytes: Uint8Array.of(1, 2, 3),
    mimeType: "audio/mpeg",
  }))
  const runtime = {
    turns: engine,
    resolveInvitedSession,
    runtimeInfo: vi.fn(async () => ({
      runtime: { id: "hermes-primary", name: "Hermes" },
      status: "ready",
      capabilities: {
        agentCatalog: { status: "available" },
        agentVisibility: { status: "available" },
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
    })),
    workspaceCapabilities: vi.fn(workspaceCapabilities),
    resolveProviderSessionId: (_agentId: string, publicSessionId: string) =>
      publicSessionId === PUBLIC ? STORED : undefined,
    getSession: vi.fn(async () => ({
      id: PUBLIC,
      agentId: AGENT,
      title: "Invite",
      archived: false,
      updatedAt: "2026-09-15T00:00:00.000Z",
      status: "idle",
    })),
    history: vi.fn(async () => ({
      sessionId: STORED,
      messages: [
        {
          id: "assistant-1",
          role: "assistant",
          content: [
            { type: "text", text: "Safe answer" },
            { type: "reasoning", text: "private reasoning" },
          ],
          createdAt: "2026-09-15T00:00:00.000Z",
          status: { type: "requires-action", reason: "interrupt" },
        },
      ],
      total: 1,
      limit: 200,
      offset: 0,
      nextOffset: 1,
    })),
    stageAttachments: vi.fn(async () => ({
      public: [{ type: "file", filename: "note.txt", mimeType: "text/plain" }],
      appendTo: (text: string) => `${text}\n@file:note.txt`,
      cleanup: vi.fn(async () => undefined),
    })),
    transcribe: vi.fn(async () => "hello"),
    speak,
    artifact,
    publicError,
    link: READY_LINK,
  } as unknown as ServerRuntime
  const instance: RuntimeInstance = {
    id: "hermes-primary",
    // Composed as every factory composes its adapter.
    runtime: withHistoryImageArtifacts(runtime),
    sessions: new SessionCoordinator({
      engine,
      readings: runtime,
      maxActiveExecutions: 8,
      maxSubscriberEvents: 32,
      maxSubscriberBytes: 256 * 1024,
      logger: captureLogs().logger,
    }),
    close: vi.fn(async () => undefined),
  }
  const invitationService = invitations()
  return {
    app: createGuestApp({
      runtime: instance,
      invitations: invitationService,
      files: options.files,
      now: () => NOW,
    }),
    runtime,
    instance,
    served: instance.runtime,
    engine,
    resolveInvitedSession,
    artifact,
    publicError,
    speak,
    invitationService,
  }
}

type Harness = ReturnType<typeof harness>

function speakRequest(subject: Harness, invite: string) {
  return subject.app.request(`${ORIGIN}/api/v1/agents/${AGENT}/audio/speak`, {
    method: "POST",
    headers: { ...headers(invite, true), "content-type": "application/json" },
    body: JSON.stringify({ text: "Read this back." }),
  })
}

function transcribeRequest(subject: Harness, invite: string) {
  return subject.app.request(
    `${ORIGIN}/api/v1/agents/${AGENT}/audio/transcribe`,
    {
      method: "POST",
      headers: { ...headers(invite, true), "content-type": "application/json" },
      body: JSON.stringify({
        mimeType: "audio/webm",
        dataUrl: "data:audio/webm;base64,AQID",
      }),
    }
  )
}

async function token(service: GuestInvitationService) {
  return (
    await service.issue({
      agentId: AGENT,
      ref: REF,
      firstTurn: {
        instruction: "Load the interview skill.",
        prefill: "Hello",
      },
      ui: {
        lang: "he",
        name: "Interview host",
        logoUrl: "https://example.test/host.png",
        accent: "#2563eb",
        title: "Interview",
        message: "Welcome.",
      },
    })
  ).token
}

async function scopedToken(overrides: Record<string, unknown>) {
  return new SignJWT({
    v: 1,
    iss: "aos-invite",
    aud: "aos-guest",
    dep: "deployment-a",
    runtime: "hermes-primary",
    iat: NOW / 1_000,
    exp: NOW / 1_000 + 259_200,
    agent: AGENT,
    ref: REF,
    ...overrides,
  })
    .setProtectedHeader({
      alg: "HS256",
      kid: "current",
      typ: "aos-guest-invitation+jwt",
    })
    .sign(KEY)
}

function headers(value: string, withOrigin = false) {
  return {
    authorization: `Bearer ${value}`,
    ...(withOrigin ? { origin: ORIGIN } : {}),
  }
}

describe("guest app", () => {
  it("returns verified context without creating a missing Session", async () => {
    const subject = harness()
    const invite = await token(subject.invitationService)

    const response = await subject.app.request(`${ORIGIN}/api/v1/runtime`, {
      headers: headers(invite),
    })

    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body).toMatchObject({
      runtimeId: "hermes-primary",
      agentId: AGENT,
      conversationRef: REF,
      ui: {
        lang: "he",
        name: "Interview host",
        logoUrl: "https://example.test/host.png",
        accent: "#2563eb",
        title: "Interview",
        message: "Welcome.",
      },
      prefill: "Hello",
      expiresAt: "2023-11-17T22:13:20.000Z",
    })
    expect(JSON.stringify(body)).not.toContain("models")
    expect(subject.resolveInvitedSession).toHaveBeenCalledWith(AGENT, REF)
    expect(subject.resolveInvitedSession).not.toHaveBeenCalledWith(
      AGENT,
      REF,
      expect.anything()
    )
  })

  it("stages first-Send attachments without creating a Session", async () => {
    const subject = harness()
    const invite = await token(subject.invitationService)

    const response = await subject.app.request(
      `${ORIGIN}/api/v1/agents/${AGENT}/sessions/${REF}/attachments/stage`,
      {
        method: "POST",
        headers: {
          ...headers(invite, true),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          attachments: [
            {
              type: "file",
              filename: "note.txt",
              mimeType: "text/plain",
              dataUrl: "data:text/plain;base64,aGVsbG8=",
            },
          ],
        }),
      }
    )

    expect(response.status).toBe(201)
    await expect(response.json()).resolves.toMatchObject({
      stageId: expect.any(String),
    })
    // The invited Session is created by the first ACP prompt, not by staging.
    expect(subject.resolveInvitedSession).not.toHaveBeenCalled()
    expect(subject.runtime.stageAttachments).not.toHaveBeenCalled()
  })

  it("returns warm copy for an invalid invitation and exposes no browser wire", async () => {
    const subject = harness()

    const invalid = await subject.app.request(`${ORIGIN}/api/v1/runtime`, {
      headers: headers("invalid"),
    })

    expect(invalid.status).toBe(401)
    await expect(invalid.json()).resolves.toEqual({
      error: {
        code: "invitation_inactive",
        description:
          "This invitation link is no longer active. Please ask the person who invited you to send a new one.",
      },
    })

    // History, runs, and the invalidation socket all travel over guest ACP now.
    for (const path of [
      `${ORIGIN}/api/v1/events`,
      `${ORIGIN}/api/v1/agents/${AGENT}/sessions/${REF}/history`,
      `${ORIGIN}/api/v1/agents/${AGENT}/sessions/${REF}/runs`,
    ])
      expect(
        (await subject.app.request(path, { headers: headers("invalid") }))
          .status,
        path
      ).toBe(404)
  })

  // Both listeners share one prefix, so the guest's must not answer the operator's own routes.
  it.each([
    ["POST", "/api/v1/guest-invitations"],
    ["GET", "/api/v1/push"],
    ["PUT", "/api/v1/push/subscriptions"],
    ["DELETE", "/api/v1/push/subscriptions"],
    ["GET", "/api/v1/tailscale"],
  ])("answers the operator-only %s %s with 404", async (method, path) => {
    const subject = harness()
    const invite = await token(subject.invitationService)

    const response = await subject.app.request(`${ORIGIN}${path}`, {
      method,
      headers: { ...headers(invite, true), "content-type": "application/json" },
      ...(method === "GET" ? {} : { body: "{}" }),
    })

    expect(response.status).toBe(404)
  })

  it.each([
    ["wrong audience", { aud: "other" }],
    ["wrong Agent", { agent: "other-agent" }],
    ["wrong reference", { ref: "other-ref" }],
  ])("rejects %s before runtime access", async (_name, overrides) => {
    const subject = harness()
    const invite = await scopedToken(overrides)

    const response = await subject.app.request(
      `${ORIGIN}/api/v1/agents/${AGENT}/sessions/${REF}/attachments/stage`,
      {
        method: "POST",
        headers: {
          ...headers(invite, true),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          attachments: [
            {
              type: "file",
              filename: "note.txt",
              mimeType: "text/plain",
              dataUrl: "data:text/plain;base64,aGVsbG8=",
            },
          ],
        }),
      }
    )

    expect(response.status).toBe(401)
    expect(subject.resolveInvitedSession).not.toHaveBeenCalled()
    expect(subject.runtime.stageAttachments).not.toHaveBeenCalled()
  })

  it("returns a normalized friendly error when the selected runtime is unavailable", async () => {
    const subject = harness()
    subject.resolveInvitedSession.mockRejectedValueOnce(
      new Error("private provider failure")
    )
    const invite = await token(subject.invitationService)

    const response = await subject.app.request(`${ORIGIN}/api/v1/runtime`, {
      headers: headers(invite),
    })

    expect(response.status).toBe(503)
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "temporarily_unavailable",
        description:
          "The service is temporarily unavailable. Please try again.",
      },
    })
  })

  it("invokes Agent-scoped audio without resolving or creating a Session", async () => {
    const subject = harness()
    const invite = await token(subject.invitationService)
    const response = await subject.app.request(
      `${ORIGIN}/api/v1/agents/${AGENT}/audio/transcribe`,
      {
        method: "POST",
        headers: {
          ...headers(invite, true),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          mimeType: "audio/webm",
          dataUrl: "data:audio/webm;base64,AQID",
        }),
      }
    )

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ transcript: "hello" })
    expect(subject.runtime.transcribe).toHaveBeenCalledWith(
      AGENT,
      Uint8Array.of(1, 2, 3),
      "audio/webm",
      expect.any(AbortSignal)
    )
    expect(subject.resolveInvitedSession).not.toHaveBeenCalled()
  })

  it("tells an invited guest whether an artifact is gone or the provider is down", async () => {
    const subject = harness({ existing: true })
    const unreadable = new Error(
      "cannot read /home/synthetic/.hermes/cache/audio/tts_20260915_184023.mp3"
    )
    const outage = new Error("Hermes request failed")
    subject.publicError.mockImplementation((cause) =>
      cause === unreadable
        ? failureOf("gone", cause)
        : cause === outage
          ? failureOf("unavailable", cause)
          : undefined
    )
    const invite = await token(subject.invitationService)
    const url = `${ORIGIN}/api/v1/agents/${AGENT}/sessions/${REF}/artifacts/artifact-1`

    subject.artifact.mockRejectedValueOnce(unreadable)
    const gone = await subject.app.request(url, { headers: headers(invite) })
    const goneBody = await gone.text()

    expect(gone.status).toBe(404)
    expect(JSON.parse(goneBody)).toEqual({
      error: {
        code: "not_found",
        description: "The requested item was not found.",
      },
    })
    expect(goneBody).not.toContain(".hermes")

    subject.artifact.mockRejectedValueOnce(outage)
    const unavailable = await subject.app.request(url, {
      headers: headers(invite),
    })

    expect(unavailable.status).toBe(503)
    await expect(unavailable.json()).resolves.toEqual({
      error: {
        code: "temporarily_unavailable",
        description:
          "The service is temporarily unavailable. Please try again.",
      },
    })

    // The unchanged read still serves the bytes, read by the invited
    // Session's public id as the runtime contract names it.
    const served = await subject.app.request(url, { headers: headers(invite) })
    expect(served.status).toBe(200)
    expect(subject.artifact).toHaveBeenLastCalledWith(
      AGENT,
      PUBLIC,
      "artifact-1"
    )
  })

  it("serves an invited Session's stored image from its history, and one its history lacks as gone", async () => {
    const subject = harness({ existing: true })
    vi.spyOn(subject.runtime, "history").mockResolvedValue({
      sessionId: STORED,
      messages: [
        {
          id: "user-1",
          role: "user",
          content: [
            { type: "image", image: "data:image/png;base64,iVBORw0KGgo=" },
          ],
          createdAt: "2026-09-15T00:00:00.000Z",
        },
      ],
      total: 1,
      limit: 200,
      offset: 0,
      nextOffset: 1,
    })
    const [image] = artifactIds(
      await subject.served.history(AGENT, providerSessionId(STORED), 200, 0)
    )
    const invite = await token(subject.invitationService)
    const read = (artifactId: string) =>
      subject.app.request(
        `${ORIGIN}/api/v1/agents/${AGENT}/sessions/${REF}/artifacts/${artifactId}`,
        { headers: headers(invite) }
      )

    const served = await read(image!)

    expect(served.status).toBe(200)
    expect(served.headers.get("content-type")).toBe("image/png")
    expect(new Uint8Array(await served.arrayBuffer())).toEqual(
      Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)
    )
    const gone = await read(`hgw-image-${"0".repeat(32)}`)
    expect(gone.status).toBe(404)
    await expect(gone.json()).resolves.toEqual({
      error: {
        code: "not_found",
        description: "The requested item was not found.",
      },
    })
    expect(subject.artifact).not.toHaveBeenCalled()
  })

  it("holds an invitation's artifact reads to its allowance, and frees each read's slot once it settles", async () => {
    const subject = harness({ existing: true })
    const invite = await token(subject.invitationService)
    const gate =
      Promise.withResolvers<Awaited<ReturnType<typeof subject.artifact>>>()
    // Sixteen reads hold their slots until the gate opens; any later one is
    // answered at once.
    for (let slot = 0; slot < 16; slot += 1)
      subject.artifact.mockImplementationOnce(() => gate.promise)
    const read = () =>
      subject.app.request(
        `${ORIGIN}/api/v1/agents/${AGENT}/sessions/${REF}/artifacts/artifact-1`,
        { headers: headers(invite) }
      )
    const held = Array.from({ length: 16 }, read)
    await vi.waitFor(() => expect(subject.artifact).toHaveBeenCalledTimes(16))

    const refused = await read()

    expect(refused.status).toBe(503)
    await expect(refused.json()).resolves.toEqual({
      error: {
        code: "turn_capacity_exceeded",
        description: "Too many requests. Please try again shortly.",
      },
    })
    expect(subject.artifact).toHaveBeenCalledTimes(16)

    gate.resolve({
      bytes: Uint8Array.of(9, 8, 7),
      mimeType: "audio/mpeg",
      filename: "briefing.mp3",
    })
    for (const response of held) expect((await response).status).toBe(200)
    expect((await read()).status).toBe(200)
  })

  it("opens an MCP App view only from the invited Session's own calls", async () => {
    const subject = harness({ existing: true })
    const mcpApps: ServerMcpApps = {
      describe: vi.fn(async () => true),
      // The runtime finds a call only in the Session that made it.
      open: vi.fn(async (scope, toolCallId) => {
        if (scope.providerSessionId !== STORED || toolCallId !== "call-1")
          throw new McpAppNotFoundError()
        return { html: "<p>view</p>" }
      }),
      callTool: vi.fn(async () => {
        throw new McpAppNotFoundError()
      }),
      readResource: vi.fn(async () => ({ contents: [] })),
    }
    Object.assign(subject.runtime, { mcpApps })
    const invite = await token(subject.invitationService)
    const view = (toolCallId: string) =>
      `${ORIGIN}/api/v1/agents/${AGENT}/sessions/${REF}/tool-calls/${toolCallId}/app`

    const own = await subject.app.request(view("call-1"), {
      headers: headers(invite),
    })
    expect(own.status).toBe(200)
    expect(mcpApps.open).toHaveBeenLastCalledWith(
      { agentId: AGENT, providerSessionId: STORED, sessionId: REF },
      "call-1",
      expect.anything()
    )

    const foreign = await subject.app.request(view("call-elsewhere"), {
      headers: headers(invite),
    })
    expect(foreign.status).toBe(404)
    const call = await subject.app.request(
      `${view("call-elsewhere")}/tools/call`,
      {
        method: "POST",
        headers: {
          ...headers(invite, true),
          "content-type": "application/json",
        },
        body: JSON.stringify({ name: "refresh", arguments: {} }),
      }
    )
    expect(call.status).toBe(404)
  })

  it("tells a guest view that a runtime takes no context for its model", async () => {
    const subject = harness({ existing: true })
    const mcpApps: ServerMcpApps = {
      describe: vi.fn(async () => true),
      open: vi.fn(async () => ({ html: "<p>view</p>" })),
      callTool: vi.fn(async () => ({ content: [] })),
      readResource: vi.fn(async () => ({ contents: [] })),
    }
    Object.assign(subject.runtime, { mcpApps })
    const invite = await token(subject.invitationService)

    const update = await subject.app.request(
      `${ORIGIN}/api/v1/agents/${AGENT}/sessions/${REF}/tool-calls/call-1/app/ui/update-model-context`,
      {
        method: "POST",
        headers: {
          ...headers(invite, true),
          "content-type": "application/json",
        },
        body: JSON.stringify({ structuredContent: { city: "Paris" } }),
      }
    )

    expect(update.status).toBe(400)
    await expect(update.json()).resolves.toEqual({
      error: {
        code: "unsupported",
        description: "That is not supported here.",
      },
    })
  })

  it("holds one invitation to a shared audio allowance in both directions, apart from any other invitation", async () => {
    const subject = harness()
    const invite = await token(subject.invitationService)
    const other = (
      await subject.invitationService.issue({
        agentId: AGENT,
        ref: "other_guest_ref",
      })
    ).token
    const gate =
      Promise.withResolvers<Awaited<ReturnType<typeof subject.speak>>>()
    subject.speak
      .mockImplementationOnce(() => gate.promise)
      .mockImplementationOnce(() => gate.promise)
    const held = [speakRequest(subject, invite), speakRequest(subject, invite)]
    await vi.waitFor(() => expect(subject.speak).toHaveBeenCalledTimes(2))

    const refused = await speakRequest(subject, invite)

    expect(refused.status).toBe(503)
    await expect(refused.json()).resolves.toEqual({
      error: {
        code: "turn_capacity_exceeded",
        description: "Too many requests. Please try again shortly.",
      },
    })
    // Transcription spends the same allowance, so neither direction is a
    // loophole around the other.
    const crossed = await transcribeRequest(subject, invite)
    expect(crossed.status).toBe(503)
    expect(subject.runtime.transcribe).not.toHaveBeenCalled()
    expect(subject.speak).toHaveBeenCalledTimes(2)
    // Another invitation spends its own allowance.
    expect((await speakRequest(subject, other)).status).toBe(200)

    gate.resolve({ bytes: Uint8Array.of(1, 2, 3), mimeType: "audio/mpeg" })
    for (const response of held) expect((await response).status).toBe(200)

    expect((await speakRequest(subject, invite)).status).toBe(200)
  })

  it("frees the slot a rejected audio body never used", async () => {
    const subject = harness()
    const invite = await token(subject.invitationService)
    const gate =
      Promise.withResolvers<Awaited<ReturnType<typeof subject.speak>>>()
    subject.speak.mockImplementationOnce(() => gate.promise)
    const held = speakRequest(subject, invite)
    await vi.waitFor(() => expect(subject.speak).toHaveBeenCalledTimes(1))

    const rejected = await subject.app.request(
      `${ORIGIN}/api/v1/agents/${AGENT}/audio/speak`,
      {
        method: "POST",
        headers: {
          ...headers(invite, true),
          "content-type": "application/json",
        },
        body: JSON.stringify({ text: "" }),
      }
    )

    expect(rejected.status).toBe(400)
    // The rejected request left no slot behind: one more may run beside the
    // held one.
    expect((await speakRequest(subject, invite)).status).toBe(200)

    gate.resolve({ bytes: Uint8Array.of(1, 2, 3), mimeType: "audio/mpeg" })
    expect((await held).status).toBe(200)
  })

  it("spends nothing for an audio request outside its invitation's scope", async () => {
    const subject = harness()
    const invite = await scopedToken({ agent: "other-agent" })

    const response = await speakRequest(subject, invite)

    expect(response.status).toBe(401)
    expect(subject.speak).not.toHaveBeenCalled()
  })
})

/** One of an invited Session's calls' MCP App path on the guest listener. */
function guestApp(toolCallId = "call-1", ref = REF) {
  return `${ORIGIN}/api/v1/agents/${AGENT}/sessions/${ref}/tool-calls/${toolCallId}/app`
}

/** The invited Session's published Artifact's view path on the guest listener. */
function guestArtifact(artifactId = "artifact-1") {
  return `${ORIGIN}/api/v1/agents/${AGENT}/sessions/${REF}/artifacts/${artifactId}/app`
}

/**
 * A guest app under `configured` file settings whose invited Session holds
 * `call-1`, an `aos-ui` call naming a file in the Agent folder `/srv/agent`
 * and one in `/srv/guest`, on a runtime that reads files and, unless
 * `realPath` is false, reports each one's real path as written.
 */
function fileHarness(
  configured?: Parameters<typeof appFileSettings>[0],
  realPath = true
) {
  const files: AppFileOptions = {
    ...appFileSettings(configured),
    fileTokens: createFileAccessTokenService({ now: () => NOW }),
    viewIdentity: createViewIdentityService({ now: () => NOW }),
    calls: createAppFileCalls(),
    logger: captureLogs().logger,
  }
  const subject = harness({ existing: true, files })
  const input = {
    path: "/srv/agent/report.pdf",
    notes: "/srv/guest/notes.txt",
    title: "Q3",
  }
  const read = vi.fn<ServerFileReader["read"]>(
    async () =>
      new Response("%PDF-1", { headers: { "content-type": "application/pdf" } })
  )
  const fileResource = vi.fn<NonNullable<ServerMcpApps["fileResource"]>>(
    async (_scope, _owner, uri) => ({ contents: [{ uri, blob: "JVBERi0x" }] })
  )
  const mcpApps: ServerMcpApps = {
    describe: vi.fn(async () => true),
    open: vi.fn(async () => ({ html: "<p>view</p>", toolInput: input })),
    toolCall: vi.fn(async (scope, toolCallId) =>
      scope.providerSessionId === STORED && toolCallId === "call-1"
        ? { server: "aos-ui", tool: "present_artifact", input }
        : undefined
    ),
    callTool: vi.fn(async () => ({ content: [] })),
    readResource: vi.fn(async () => ({ contents: [] })),
    serverView: vi.fn(async () => ({ html: "<p>viewer</p>" })),
    serverResource: vi.fn(async () => ({ contents: [] })),
    fileResource,
  }
  const reader: ServerFileReader = realPath
    ? { read, realPath: async (_: SessionScope, path: string) => path }
    : { read }
  Object.assign(subject.runtime, {
    mcpApps,
    agentFolder: vi.fn(async () => "/srv/agent"),
    readFile: reader,
  })
  return { ...subject, files, read, fileResource }
}

/** Opens `call-1`'s view with the invitation `invite`. */
async function openGuestView(
  subject: ReturnType<typeof fileHarness>,
  invite: string
) {
  const response = await subject.app.request(guestApp(), {
    headers: headers(invite),
  })
  expect(response.status).toBe(200)
  return (await response.json()) as McpAppView
}

/**
 * The claims of `files`' identity, as the `aos-ui` server verifies them
 * against the keys `listener` serves to a request that sends nothing.
 */
function identityClaims(
  listener: { request: (url: string) => Response | Promise<Response> },
  files: McpAppFiles | undefined
) {
  return createViewIdentityVerifier({
    keysUrls: [`${ORIGIN}${MCP_APP_KEYS_PATH}`],
    audience: "aos-ui",
    fetch: async (url) => listener.request(url),
    now: () => NOW,
  }).verify(files?.identity?.token)
}

describe("guest MCP App files", () => {
  const address = (argument: string) =>
    expect.stringMatching(
      new RegExp(
        `^/api/v1/agents/${AGENT}/sessions/${REF}/tool-calls/call-1/app/files/${argument}\\?token=[\\w.-]+$`,
        "u"
      )
    )
  const fileScope: FileAccessScope = {
    role: "guest",
    agentId: AGENT,
    sessionId: REF,
    toolCallId: "call-1",
  }

  it.each<
    [
      string,
      Parameters<typeof appFileSettings>[0],
      boolean,
      McpAppFiles,
      number,
    ]
  >([
    ["no guest folders", undefined, true, { addresses: {} }, 403],
    [
      "a runtime that cannot report real paths",
      { guest: { agentFolder: true } },
      false,
      { addresses: {} },
      404,
    ],
    [
      "the Agent's folder",
      { guest: { agentFolder: true } },
      true,
      {
        addresses: { path: address("path"), notes: address("notes") },
        expiresAt: expect.any(String),
        identity: { token: expect.any(String), expiresAt: expect.any(String) },
      },
      200,
    ],
  ])(
    "offers a guest with %s only the files it may read",
    async (_, configured, realPath, files, status) => {
      const subject = fileHarness(configured, realPath)
      const invite = await token(subject.invitationService)

      const view = await openGuestView(subject, invite)

      expect(view.files).toEqual(files)
      expect(view.toolInput).toEqual({ title: "Q3" })
      const file = await subject.app.request(`${guestApp()}/files/path`, {
        headers: headers(invite),
      })
      expect(file.status).toBe(status)
    }
  )

  it("lets a token alone read what an operator may too, until the invitation or its Session ends", async () => {
    const subject = fileHarness({
      guest: { agentFolder: true, allow: ["/srv/guest"] },
    })
    // An invitation that ends sooner than any token would.
    const invite = await scopedToken({ exp: NOW / 1_000 + 60 })
    const ends = new Date(NOW + 60_000).toISOString()

    const { files } = await openGuestView(subject, invite)

    expect(files?.expiresAt).toBe(ends)
    // Its identity ends with the invitation too, and names only the file the
    // operator's folders allow as well.
    expect(files?.identity?.expiresAt).toBe(ends)
    expect(await identityClaims(subject.app, files)).toEqual({
      iss: "harness-gw",
      aud: "aos-ui",
      sub: `guest:${createHash("sha256").update(invite).digest("base64url")}`,
      agent: AGENT,
      session: expect.stringMatching(/^[0-9a-f]{16}$/u),
      files: { path: artifactFileId("/srv/agent/report.pdf") },
      iat: NOW / 1_000,
      exp: NOW / 1_000 + 60,
    })
    const read = (path?: string) => subject.app.request(`${ORIGIN}${path}`)
    expect((await read(files?.addresses.path)).status).toBe(200)
    // The guest folders allow it, but the operator's do not.
    const refused = await read(files?.addresses.notes)
    expect(refused.status).toBe(403)
    // The guest listener keeps the file route's own policy.
    expect(refused.headers.get("content-security-policy")).toBe(
      "default-src 'none'; frame-ancestors 'none'; sandbox"
    )
    // A Session the runtime no longer holds answers as a missing file.
    subject.resolveInvitedSession.mockResolvedValueOnce(undefined)
    expect((await read(files?.addresses.path)).status).toBe(404)
    const renew = (origin: string) =>
      subject.app.request(`${guestApp()}/files`, {
        method: "POST",
        headers: { ...headers(invite), origin },
      })
    const renewed = await renew(ORIGIN)
    expect(renewed.status).toBe(200)
    const renewal = (await renewed.json()) as McpAppFiles
    expect(renewal.expiresAt).toBe(ends)
    expect(renewal.identity?.expiresAt).toBe(ends)
  })

  it("names one Session alike in its guest's view identity and its operator's, and shows only the operator its title", async () => {
    const subject = fileHarness({ guest: { agentFolder: true } })
    const invite = await token(subject.invitationService)
    // The operator listener over the same runtime and file settings, as one
    // gateway process composes both.
    const operator = createGatewayApp({
      runtimeInstance: subject.instance,
      files: subject.files,
      logger: captureLogs().logger,
      health: () => ({
        links: [],
        gauges: {
          sockets: 0,
          memberships: 0,
          executions: 0,
          uncertain: 0,
          deadlinesFired: 0,
          journalBytes: 0,
        },
      }),
    })
    const opened = await operator.request(
      `${ORIGIN}/api/v1/agents/${AGENT}/sessions/${PUBLIC}/tool-calls/call-1/app`
    )
    expect(opened.status).toBe(200)

    const owner = await identityClaims(
      operator,
      ((await opened.json()) as McpAppView).files
    )
    const guest = await identityClaims(
      subject.app,
      (await openGuestView(subject, invite)).files
    )

    expect(owner).toMatchObject({ sub: "operator", sessionTitle: "Invite" })
    expect(guest?.sub).toMatch(/^guest:/u)
    expect(guest?.session).toBe(owner?.session)
    expect(guest).not.toHaveProperty("sessionTitle")
  })

  it("forwards a view's read of its own file address, and tells the guest why one failed", async () => {
    const subject = fileHarness({ guest: { agentFolder: true } })
    const invite = await token(subject.invitationService)
    const { files } = await openGuestView(subject, invite)
    const uri = `https://sandbox.example.com${files?.addresses.path}`
    const read = () =>
      subject.app.request(`${guestApp()}/resources/read`, {
        method: "POST",
        headers: {
          ...headers(invite, true),
          "content-type": "application/json",
        },
        body: JSON.stringify({ uri }),
      })

    const forwarded = await read()
    expect(forwarded.status).toBe(200)
    // Its answer holds the invitation's one turn until it is read.
    await forwarded.text()
    expect(subject.fileResource).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: AGENT, sessionId: REF }),
      { toolCallId: "call-1" },
      uri,
      expect.any(AbortSignal)
    )
    subject.fileResource.mockRejectedValueOnce(new McpAppFileError("denied"))
    const denied = await read()
    expect(denied.status).toBe(403)
    expect(await denied.json()).toEqual({
      error: {
        code: "forbidden",
        description: "You do not have permission to do that.",
        reason: "denied",
      },
    })
  })

  it("holds a stalled answer's turn for its invitation alone, refuses its third waiter, and ends it at 120 s", async () => {
    const clock = useFakeClock()
    const subject = fileHarness({ guest: { agentFolder: true } })
    const OTHER = "other_guest_ref"
    const invites: Record<string, string> = {
      [REF]: await token(subject.invitationService),
      [OTHER]: await scopedToken({ ref: OTHER }),
    }
    const addresses: Record<string, string> = {}
    for (const ref of [REF, OTHER]) {
      const opened = await subject.app.request(guestApp("call-1", ref), {
        headers: headers(invites[ref]!),
      })
      addresses[ref] = (
        (await opened.json()) as McpAppView
      ).files!.addresses.path!
    }
    const read = (ref: string) =>
      subject.app.request(`${guestApp("call-1", ref)}/resources/read`, {
        method: "POST",
        headers: {
          ...headers(invites[ref]!, true),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          uri: `https://sandbox.example.com${addresses[ref]}`,
        }),
      })
    const unreachable = async (response: Response) => {
      expect(response.status).toBe(503)
      expect(await response.json()).toMatchObject({
        error: { code: "temporarily_unavailable", reason: "unreachable" },
      })
    }

    // An answer its reader never takes holds its invitation's one turn.
    const stalled = await read(REF)
    expect(stalled.status).toBe(200)
    // Two more of its reads wait; a third is refused at once.
    const waiting = [read(REF), read(REF), read(REF)]
    const refused = await Promise.race(waiting)
    await unreachable(refused)
    // Another invitation's read proceeds.
    const other = await read(OTHER)
    expect(other.status).toBe(200)
    await other.text()
    // Its waiters give up at 30 s; the stalled answer ends at 120 s, which
    // frees its invitation's turn.
    await clock.advance(120_000)
    for (const response of waiting)
      if ((await response) !== refused) await unreachable(await response)
    await expect(stalled.text()).rejects.toMatchObject({ name: "TimeoutError" })
    const after = await read(REF)
    expect(after.status).toBe(200)
    await after.text()
    expect(subject.fileResource).toHaveBeenCalledTimes(3)
  })

  it("refuses an operator's token, even beside a valid invitation", async () => {
    const subject = fileHarness({ guest: { agentFolder: true } })
    const invite = await token(subject.invitationService)
    await openGuestView(subject, invite)
    const forged = (
      await subject.files.fileTokens.issue({ ...fileScope, role: "operator" })
    ).token

    const response = await subject.app.request(
      `${guestApp()}/files/path?token=${forged}`,
      { headers: headers(invite) }
    )

    expect(response.status).toBe(401)
    expect(await response.text()).toBe("")
    expect(subject.read).not.toHaveBeenCalled()
  })

  it.each<[string, () => Promise<Record<string, string>>]>([
    ["no invitation", async () => ({})],
    [
      "another Session's invitation",
      async () => headers(await scopedToken({ ref: "other_guest_ref" })),
    ],
    [
      "another Agent's invitation",
      async () => headers(await scopedToken({ agent: "other-agent" })),
    ],
    [
      "an expired invitation",
      async () =>
        headers(
          await scopedToken({ iat: NOW / 1_000 - 100, exp: NOW / 1_000 - 1 })
        ),
    ],
  ])("refuses a file read and a renewal with %s", async (_, sent) => {
    const subject = fileHarness({ guest: { agentFolder: true } })
    const login = await sent()

    // A call's view and a published Artifact's view guard their files alike.
    for (const base of [guestApp(), guestArtifact()]) {
      const file = await subject.app.request(`${base}/files/path`, {
        headers: login,
      })
      const renewal = await subject.app.request(`${base}/files`, {
        method: "POST",
        headers: { ...login, origin: ORIGIN },
      })

      expect(file.status).toBe(401)
      expect(await file.text()).toBe("")
      expect(renewal.status).toBe(401)
    }
    expect(
      (await subject.app.request(guestArtifact(), { headers: login })).status
    ).toBe(401)
    expect(subject.read).not.toHaveBeenCalled()
    expect(subject.artifact).not.toHaveBeenCalled()
  })

  it("opens the invited Session's published Artifact in the viewer, and a token alone reads its bytes", async () => {
    const subject = fileHarness({ guest: { agentFolder: true } })
    const invite = await token(subject.invitationService)

    const opened = await subject.app.request(guestArtifact(), {
      headers: headers(invite),
    })

    expect(opened.status).toBe(200)
    const view = (await opened.json()) as McpAppView
    expect(view.html).toBe("<p>viewer</p>")
    expect(view.toolResult?.structuredContent).toEqual({
      value: { filename: "briefing.mp3", mimeType: "audio/mpeg" },
    })
    expect(subject.artifact).toHaveBeenLastCalledWith(
      AGENT,
      PUBLIC,
      "artifact-1"
    )
    const bytes = await subject.app.request(
      `${ORIGIN}${view.files?.addresses.path}`
    )
    expect(bytes.status).toBe(200)
    expect(new Uint8Array(await bytes.arrayBuffer())).toEqual(
      Uint8Array.of(9, 8, 7)
    )
    // A call's token names the call, so it opens no Artifact file.
    const callToken = (await subject.files.fileTokens.issue(fileScope)).token
    const crossed = await subject.app.request(
      `${guestArtifact("call-1")}/files/path?token=${callToken}`
    )
    expect(crossed.status).toBe(401)
    expect(await crossed.text()).toBe("")
  })

  it("refuses a read by invitation alone of an Artifact the guest projection refuses", async () => {
    const subject = fileHarness({ guest: { agentFolder: true } })
    const invite = await token(subject.invitationService)
    subject.artifact.mockResolvedValue({
      bytes: Uint8Array.of(9, 8, 7),
      mimeType: "Not A Type",
      filename: "briefing.mp3",
    })

    const bytes = await subject.app.request(`${guestArtifact()}/files/path`, {
      headers: headers(invite),
    })

    expect(bytes.status).toBe(503)
    expect(await bytes.text()).toBe("")
  })
})
