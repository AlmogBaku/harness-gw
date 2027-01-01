import { describe, expect, it, onTestFinished, vi } from "vitest"
import type { AgentUpdatePatch } from "../../../protocol"

import {
  HermesAgentNotFoundError,
  HermesRevisionConflictError,
  HermesSessionConflictError,
  HermesSessionNotFoundError,
  HermesUnavailableError,
  HermesServerAdapter,
  type HermesRpcTransport,
} from "./adapter"
import {
  HermesAuthenticationError,
  HermesHttpError,
  HermesRpcRejectedError,
  HermesRpcUncertainError,
} from "./gateway"
import { createHermesHttp } from "./http"
import { asFetch, type FetchInput } from "./test-utils/fetcher"
import { jsonObject } from "./test-utils/json-object"
import {
  gatewayRefusal,
  gatewaySession,
  rpcRouter,
  type RpcHandler,
} from "./test-utils/rpc-router"
import {
  fakeHermes,
  fakeHermesGateway,
  type FakeHermes,
} from "./test-utils/fake-hermes"
import { useFakeClock } from "../../../test/support/fake-clock"
import { captureLogs } from "../../../test/support/log-capture"
import { coordinatedRuntime } from "../create-coordinator"
import { until } from "../../core/runtime-contract"
import { PendingRequestKind, TurnEventKind } from "../../core/events"
import { CONCEALED_FRAME } from "./guest-setup"
import { providerSessionId, sessionId } from "../../core/ids"
import {
  ServerAgentUpdateUnsupportedError,
  type SessionScope,
} from "../../core/runtime"
import { HermesTurnPublicError } from "./run"
import { HermesInteractionPublicError } from "./interactions"
import {
  HermesContentScopeError,
  HermesContentUnavailableError,
  HermesContentUnreadableError,
} from "./content"
import {
  HermesModelChoiceRefusedError,
  HermesWorkspaceScopeError,
  HermesWorkspaceUnavailableError,
} from "./workspace"

/** The researcher's Session scope whose public and provider ids are both `id`. */
function researcherScope(id: string): SessionScope {
  return {
    agentId: "researcher",
    providerSessionId: providerSessionId(id),
    sessionId: sessionId(id),
  }
}

function profile(
  hidden = false,
  revision: number | null = 7,
  aos: {
    avatar?: unknown
    muted?: unknown
    position?: unknown
    revision?: number
  } = {}
) {
  return {
    name: "researcher",
    display_name: "Researcher",
    description: "Investigates primary sources",
    // Native fields a real row carries and no catalog entry may.
    path: "/srv/hermes/canary-path",
    model: "canary-model",
    provider: "canary-provider",
    previous_names: ["canary-previous-name"],
    ui_meta: {
      aos: {
        role: "agent",
        ...(aos.avatar === undefined ? {} : { avatar: aos.avatar }),
        ...(aos.muted === undefined ? {} : { muted: aos.muted }),
        ...(aos.position === undefined ? {} : { position: aos.position }),
      },
      "hermes-bots": { hidden, nativeOnly: "canary-bots" },
      "other-client": { note: "canary-other-namespace" },
    },
    ...(revision === null
      ? {}
      : {
          ui_meta_revisions: {
            "hermes-bots": revision,
            ...(aos.revision === undefined ? {} : { aos: aos.revision }),
          },
        }),
  }
}

/**
 * The dashboard HTTP API for the researcher's owned Session `stored`: its
 * detail row and, when given, its stored `messages`. `other` answers any
 * further path; everything else is unexpected.
 */
function ownedSessionHttp(
  messages?: readonly unknown[],
  other?: (path: string) => unknown,
  title = "Owned"
) {
  return vi.fn(async (path: string) => {
    if (path.startsWith("/api/sessions/stored?"))
      return { id: "stored", profile: "researcher", title, source: "acp" }
    if (messages && path.includes("/messages?"))
      return { session_id: "stored", messages }
    if (other) return other(path)
    throw new Error(`unexpected ${path}`)
  })
}

describe("Hermes server adapter", () => {
  it("binds workspace models, context, Todos, and activity to the owned stored Session", async () => {
    const router = rpcRouter({
      "session.resume": async () =>
        gatewaySession("stored", {
          running: true,
          status: "working",
          info: {
            running: true,
            usage: {
              context_source: "provider_usage",
              context_estimated: false,
              context_used: 20,
              context_max: 100,
            },
          },
        }),
      "model.options": async () => ({
        provider: "native",
        model: "small",
        providers: [{ slug: "native", name: "Native", models: ["small"] }],
      }),
    })
    const http = ownedSessionHttp([
      {
        role: "assistant",
        tool_calls: [{ id: "todo-call", function: { name: "todo" } }],
      },
      {
        role: "tool",
        tool_call_id: "todo-call",
        content: JSON.stringify({
          todos: [{ id: "one", content: "Inspect", status: "active" }],
        }),
      },
    ])
    const adapter = new HermesServerAdapter({ ...router, http })
    const sessionId = "stored"

    await expect(adapter.models("researcher", sessionId)).resolves.toEqual({
      selectedId: '["native","small"]',
      options: [{ id: '["native","small"]', label: "small", group: "Native" }],
    })
    await expect(adapter.context("researcher", sessionId)).resolves.toEqual({
      usedTokens: 20,
      maxTokens: 100,
      source: "provider-usage",
    })
    await expect(adapter.todos("researcher", sessionId)).resolves.toEqual([
      { id: "one", label: "Inspect", status: "active" },
    ])
    await expect(adapter.activity("researcher", sessionId)).resolves.toEqual({
      status: "available",
      scope: "active-session",
      coverage: "active-session-only",
      state: "running",
    })
    vi.spyOn(adapter, "slashCommands").mockResolvedValue([])
    // Hermes rewinds the stored turns from the one an Edit or Retry names.
    await expect(
      adapter.workspaceCapabilities("researcher", sessionId)
    ).resolves.toMatchObject({
      interactions: { rewind: { status: "available", scope: "user-turn" } },
    })
  })

  it("refreshes the Session's reported model from its own writes and events", async () => {
    const router = rpcRouter({
      "session.resume": async () =>
        gatewaySession("stored", {
          info: { provider: "native", model: "small" },
        }),
      "model.options": async () => ({
        provider: "native",
        model: "small",
        providers: [
          { slug: "native", name: "Native", models: ["small", "large"] },
        ],
      }),
    })
    const adapter = new HermesServerAdapter({
      ...router,
      http: ownedSessionHttp(),
    })

    await adapter.native.resume(researcherScope("stored"))
    await adapter.native.subscribe(researcherScope("stored"), vi.fn())
    await expect(adapter.models("researcher", "stored")).resolves.toMatchObject(
      { selectedId: '["native","small"]' }
    )
    // A write is authoritative for its own answer, before Hermes echoes it.
    await expect(
      adapter.updateModel("researcher", "stored", {
        selectedId: '["native","large"]',
      })
    ).resolves.toEqual({ selectedId: '["native","large"]' })
    // Hermes then pushes session.info for every model or effort change, and
    // attach-time state would otherwise name the model for the life of the
    // connection.
    router.publish({
      type: "session.info",
      session_id: "stored",
      payload: {
        provider: "native",
        model: "large-2026-09",
        reasoning_effort: "high",
        running: false,
      },
    })

    await expect(adapter.models("researcher", "stored")).resolves.toMatchObject(
      {
        selectedId: '["native","large-2026-09"]',
        effortId: "high",
      }
    )
  })

  it("stages owned attachments and reads the attached image through its artifact id", async () => {
    const router = rpcRouter({
      "image.attach_bytes": async () => ({
        attached: true,
        path: "/private/image.png",
      }),
    })
    const http = ownedSessionHttp(undefined, (path) => {
      if (path.startsWith("/api/fs/read-data-url?"))
        return { dataUrl: "data:image/png;base64,aGVsbG8=" }
      throw new Error(`unexpected ${path}`)
    })
    const adapter = new HermesServerAdapter({ ...router, http })
    const sessionId = "stored"

    const staged = await adapter.stageAttachments("researcher", sessionId, [
      { type: "image", dataUrl: "data:image/png;base64,aGVsbG8=" },
    ])
    expect(router.calls("image.attach_bytes")).toEqual([
      {
        params: {
          session_id: "stored",
          profile: "researcher",
          content_base64: "data:image/png;base64,aGVsbG8=",
          filename: "image.png",
        },
        maxResponseBytes: 65_536,
      },
    ])

    const [imageId] = staged.artifactIds?.() ?? []
    await expect(
      adapter.artifact("researcher", sessionId, imageId!)
    ).resolves.toMatchObject({ filename: "image.png" })
    expect(http.mock.calls.at(-1)?.[0]).toContain(
      `path=${encodeURIComponent("/private/image.png")}`
    )
  })

  it("reads what an assistant MEDIA line published, and leaves the line as text when media artifacts are off", async () => {
    const chartPath = "/home/alice/reports/chart.png"
    const messages = [
      {
        id: "assistant-final",
        role: "assistant",
        content: `Here is the chart.\nMEDIA:${chartPath}`,
      },
    ]
    const http = ownedSessionHttp(messages, (path) => {
      if (path.startsWith("/api/fs/read-data-url?"))
        return { dataUrl: "data:application/octet-stream;base64,aGVsbG8=" }
      throw new Error(`unexpected ${path}`)
    })
    const adapter = new HermesServerAdapter({ ...rpcRouter(), http })
    const history = await adapter.history("researcher", "stored", 200, 0)
    const artifacts = history.messages.flatMap((message) =>
      message.role === "activity"
        ? []
        : message.content.flatMap((part) => {
            const data =
              part.type === "data" && part.name === "hgw.artifact"
                ? jsonObject(part.data)
                : undefined
            return typeof data?.id === "string" &&
              typeof data.filename === "string"
              ? [{ id: data.id, filename: data.filename }]
              : []
          })
    )

    expect(artifacts.map(({ filename }) => filename)).toEqual(["chart.png"])
    expect(JSON.stringify(history)).not.toContain("/home/alice")
    await expect(
      adapter.artifact("researcher", "stored", artifacts[0]!.id)
    ).resolves.toMatchObject({ filename: "chart.png" })
    expect(http.mock.calls.at(-1)?.[0]).toContain(
      `path=${encodeURIComponent(chartPath)}&profile=researcher`
    )

    const off = new HermesServerAdapter(
      { ...rpcRouter(), http },
      { media: { mediaArtifacts: false } }
    )
    const plain = await off.history("researcher", "stored", 200, 0)
    expect(plain.messages.flatMap<unknown>(({ content }) => content)).toEqual([
      { type: "text", text: messages[0]!.content },
    ])
  })

  it("reports a media artifact the provider can no longer read as not found", async () => {
    // A default `text_to_speech` file lands in the media cache Hermes prunes
    // at a 24-hour age, so the reply's MEDIA line outlives its bytes and
    // `read-data-url` answers 404.
    const audioPath = "/home/alice/.hermes/cache/audio/tts_20260915_184023.mp3"
    const messages = [
      {
        id: "assistant-tools",
        role: "assistant",
        tool_calls: [
          {
            id: "tts-call",
            function: {
              name: "text_to_speech",
              arguments: '{"speed":1.05,"text":"Interview brief"}',
            },
          },
        ],
      },
      {
        role: "tool",
        tool_call_id: "tts-call",
        tool_name: "text_to_speech",
        content: JSON.stringify({
          success: true,
          file_path: audioPath,
          file_paths: [audioPath],
          media_tag: `MEDIA:${audioPath}`,
          provider: "elevenlabs",
          voice_compatible: false,
          chunk_count: 1,
          delivery_file_count: 1,
          combined_chunks: false,
        }),
      },
      {
        id: "assistant-final",
        role: "assistant",
        content: `MEDIA:${audioPath}`,
      },
    ]
    let audioFailure = new HermesHttpError(404)
    const http = ownedSessionHttp(messages, (path) => {
      if (path.startsWith("/api/fs/read-data-url?")) {
        if (path.includes(encodeURIComponent(audioPath))) throw audioFailure
        throw new Error(`unexpected ${path}`)
      }
      throw new Error(`unexpected ${path}`)
    })
    const adapter = new HermesServerAdapter({ ...rpcRouter(), http })
    const history = await adapter.history("researcher", "stored", 200, 0)
    const mediaId = history.messages
      .flatMap((message) =>
        message.role === "assistant" ? message.content : []
      )
      .find(
        (part) =>
          part.type === "data" &&
          part.name === "hgw.artifact" &&
          jsonObject(part.data)?.mimeType === "audio/mpeg"
      )
    const mediaArtifactId =
      mediaId?.type === "data" ? jsonObject(mediaId.data)?.id : undefined
    if (typeof mediaArtifactId !== "string")
      throw new Error("Expected a projected TTS artifact")

    const unreadable = await adapter
      .artifact("researcher", "stored", mediaArtifactId)
      .then(() => undefined)
      .catch((error: unknown) => error)
    expect(unreadable).toBeInstanceOf(HermesContentUnreadableError)
    expect(adapter.publicError(unreadable)?.kind).toBe("gone")
    expect(String(unreadable)).not.toContain(audioPath)

    // A file Hermes refuses on its own merits answers 403, not 401: reporting
    // that as a credential failure would send the operator to fix a gateway
    // token that is working.
    audioFailure = new HermesHttpError(403)
    const refused = await adapter
      .artifact("researcher", "stored", mediaArtifactId)
      .then(() => undefined)
      .catch((error: unknown) => error)
    expect(refused).toBeInstanceOf(HermesContentUnreadableError)
    expect(adapter.publicError(refused)?.kind).toBe("gone")

    // An output grown past the read bound is gone the same way.
    audioFailure = new HermesHttpError(413)
    await expect(
      adapter.artifact("researcher", "stored", mediaArtifactId)
    ).rejects.toBeInstanceOf(HermesContentUnreadableError)

    // A provider outage stays retryable: only a refusal of the file itself is
    // reported as the output being gone.
    audioFailure = new HermesHttpError(500)
    const outage = await adapter
      .artifact("researcher", "stored", mediaArtifactId)
      .then(() => undefined)
      .catch((error: unknown) => error)
    expect(outage).toBeInstanceOf(HermesContentUnavailableError)
    expect(adapter.publicError(outage)?.kind).toBe("unavailable")
  })

  it("restores pending interactions from owned Session state and reconciles them through a fresh resume that lists what is still open", async () => {
    // A heal rebinds the Session, so reconciliation must ask Hermes again: only
    // its own `prompts` listing confirms the prompt is still open, and a cached
    // binding would expire a card the user can still answer.
    const router = rpcRouter({
      "session.resume": async () =>
        gatewaySession("stored", {
          running: true,
          prompts: [
            {
              kind: "clarify",
              prompt_id: "prompt-1",
              execution_generation: 1,
              question: "Which region?",
              choices: [],
              multi_select: false,
            },
          ],
        }),
    })
    const adapter = new HermesServerAdapter({
      ...router,
      http: ownedSessionHttp(),
    })

    await adapter.pendingInteractions("researcher", "stored")
    const reconciled = await adapter.pendingInteractions("researcher", "stored")

    expect(router.calls("session.resume")).toHaveLength(2)
    // No source: a Session begun elsewhere runs as Hermes adopted it.
    expect(router.calls("session.resume")[0]?.params).toEqual({
      session_id: "stored",
      profile: "researcher",
      omit_messages: true,
    })
    expect(reconciled).toMatchObject({
      turnId: "aos-hermes-restored-interaction",
      running: true,
      status: "waiting-for-input",
      requests: [
        { requestId: "prompt-1", kind: PendingRequestKind.Elicitation },
      ],
    })
    // The listed prompt is never answered on the gateway's behalf.
    expect(router.calls("clarify.respond")).toEqual([])
  })

  it("lists the other Agents' Sessions when one profile cannot be read, and fails only when none can", async () => {
    const request = vi.fn(async () => ({
      profiles: [
        { name: "alpha", ui_meta: {}, ui_meta_revisions: {} },
        { name: "beta", ui_meta: {}, ui_meta_revisions: {} },
      ],
    }))
    const broken = new Set(["beta"])
    const http = vi.fn(async (path: string) => {
      const profileName = new URL(path, "http://native.test").searchParams.get(
        "profile"
      )!
      // Hermes answers 500 for a profile whose session store does not exist yet.
      if (broken.has(profileName)) throw new HermesHttpError(500)
      return {
        sessions: [
          { id: `${profileName}-1`, profile: profileName, last_active: 1 },
        ],
        total: 1,
      }
    })
    const logs = captureLogs()
    const adapter = new HermesServerAdapter(
      { request, http },
      { log: logs.logger }
    )

    const catalog = await adapter.listAllSessions(50, 0)

    expect(catalog.sessions.map(({ id }) => id)).toEqual(["alpha-1"])
    expect(catalog.total).toBe(1)
    expect(
      logs.records().map(({ message, fields }) => [message, fields.profile])
    ).toEqual([["hermes.profile.unavailable", "beta"]])

    broken.add("alpha")
    await expect(adapter.listAllSessions(50, 0)).rejects.toBeInstanceOf(
      HermesUnavailableError
    )
  })

  it("lists the other Agents when one profile row is malformed, and fails only when none can be read", async () => {
    const profile = (name: string, extra: object = {}) => ({
      name,
      ui_meta: {},
      ui_meta_revisions: {},
      ...extra,
    })
    let profiles: unknown[] = [
      profile("alpha"),
      profile(""),
      // A warning names a skipped row by its ids alone, never its content.
      profile("beta", {
        display_name: "b".repeat(257),
        env: { API_KEY: "fake-key-for-test" },
      }),
      "not a profile",
      profile("alpha", { display_name: "Second alpha" }),
    ]
    const request = vi.fn(async () => ({ profiles }))
    const logs = captureLogs()
    const adapter = new HermesServerAdapter(
      { request, http: vi.fn() },
      { log: logs.logger }
    )

    const catalog = await adapter.listAgents()

    expect(catalog.agents.map(({ summary }) => summary.name)).toEqual(["alpha"])
    expect(
      logs.records().map(({ message, fields }) => [message, fields])
    ).toEqual([
      ["hermes.profile.skipped", {}],
      ["hermes.profile.skipped", { profile: "beta" }],
      ["hermes.profile.skipped", {}],
      ["hermes.profile.skipped", { profile: "alpha" }],
    ])

    profiles = [profile(""), "not a profile"]
    await expect(adapter.listAgents()).rejects.toBeInstanceOf(
      HermesUnavailableError
    )
    // What survives a skip holds no Agent a person can pick.
    profiles = [
      profile("hidden", { ui_meta: { "hermes-bots": { hidden: true } } }),
      profile(""),
    ]
    await expect(adapter.listAgents()).rejects.toBeInstanceOf(
      HermesUnavailableError
    )
  })

  it("merges multiple Agent catalogs into deterministic bounded global pages", async () => {
    const rows = (profileName: string, newest: number, count: number) =>
      Array.from({ length: count }, (_, index) => ({
        id: `${profileName}-${newest - index}`,
        profile: profileName,
        title: `${profileName} ${newest - index}`,
        last_active: newest - index,
      }))
    const alpha = rows("alpha", 120, 60)
    const beta = rows("beta", 60, 60)
    const request = vi.fn(async () => ({
      profiles: [
        { name: "alpha", ui_meta: {}, ui_meta_revisions: {} },
        { name: "beta", ui_meta: {}, ui_meta_revisions: {} },
      ],
    }))
    const http = vi.fn(async (path: string) => {
      const url = new URL(path, "http://native.test")
      const profileName = url.searchParams.get("profile")!
      const limit = Number(url.searchParams.get("limit"))
      const offset = Number(url.searchParams.get("offset"))
      const source = profileName === "alpha" ? alpha : beta
      return {
        sessions: source.slice(offset, offset + limit),
        total: source.length,
      }
    })
    const adapter = new HermesServerAdapter({ request, http })

    const first = await adapter.listAllSessions(50, 0)
    const second = await adapter.listAllSessions(50, 50)

    expect(first.sessions).toHaveLength(50)
    expect(first.sessions[0]?.id).toBe("alpha-120")
    expect(first.sessions.at(-1)?.id).toBe("alpha-71")
    expect(second.sessions).toHaveLength(50)
    expect(second.sessions.slice(0, 10).map(({ id }) => id)).toEqual(
      Array.from({ length: 10 }, (_, index) => `alpha-${70 - index}`)
    )
    expect(second.sessions[10]?.id).toBe("beta-60")
    expect(
      new Set([...first.sessions, ...second.sessions].map(({ id }) => id)).size
    ).toBe(100)
    expect(first.total).toBe(120)
    expect(second.total).toBe(120)
  })

  describe("searching Sessions natively", () => {
    const searching = (results: (profile: string) => unknown) => {
      const request = vi.fn(async () => ({
        profiles: ["alpha", "beta"].map((name) => ({
          name,
          ui_meta: {},
          ui_meta_revisions: {},
        })),
      }))
      const http = vi.fn(async (path: string) =>
        results(
          new URL(path, "http://native.test").searchParams.get("profile")!
        )
      )
      return { adapter: new HermesServerAdapter({ request, http }), http }
    }

    it("asks one profile's search for the query and projects its rows without inventing read state", async () => {
      const { adapter, http } = searching((profile) => ({
        results: [
          { id: "s-1", profile, title: "Quarterly plan", last_active: 5 },
        ],
      }))

      const { sessions } = await adapter.searchSessions("alpha", "plan")

      expect(http.mock.calls.map(([path]) => path)).toEqual([
        "/api/sessions/search?q=plan&profile=alpha&limit=100&exclude_sources=cron%2Ctool%2Ckanban%2Coneshot%2Csubagent",
      ])
      expect(sessions).toHaveLength(1)
      expect(sessions[0]).toMatchObject({
        agentId: "alpha",
        title: "Quarterly plan",
      })
      expect(sessions[0]).not.toHaveProperty("unread")
      expect(sessions[0]).not.toHaveProperty("pinned")
    })

    it("leaves a delegated child out of the matches and keeps a fork", async () => {
      const { adapter } = searching((profile) => ({
        results: [
          {
            id: "20261013_101500_c0ffee",
            profile,
            source: "subagent",
            parent_session_id: "s-1",
            last_active: 30,
          },
          {
            id: "s-fork",
            profile,
            source: "aos-ui",
            parent_session_id: "s-1",
            last_active: 20,
          },
          { id: "s-1", profile, source: "aos-ui", last_active: 10 },
        ],
      }))

      const { sessions } = await adapter.searchSessions("alpha", "notes")

      expect(sessions.map(({ id }) => id)).toEqual(["s-fork", "s-1"])
    })

    it("merges every profile's matches newest first", async () => {
      const { adapter } = searching((profile) => ({
        results: (profile === "alpha" ? [30, 10] : [20]).map((last_active) => ({
          id: `${profile}-${last_active}`,
          profile,
          last_active,
        })),
      }))

      const { sessions } = await adapter.searchSessions(undefined, "notes")

      expect(sessions.map(({ id }) => id)).toEqual([
        "alpha-30",
        "beta-20",
        "alpha-10",
      ])
    })

    it.each([
      ["a payload without results", { sessions: [] }],
      [
        "a row of another profile",
        { results: [{ id: "s-1", profile: "beta" }] },
      ],
    ])("refuses %s", async (_case, payload) => {
      const { adapter } = searching(() => payload)

      await expect(
        adapter.searchSessions("alpha", "plan")
      ).rejects.toBeInstanceOf(HermesUnavailableError)
    })
  })

  describe("with Hermes back-filling pinned Sessions onto every page", () => {
    // Hermes's dashboard list appends every pinned Session a page missed,
    // after the `limit` rows, on every page; `total` counts each Session once.
    const catalog = (counts: Record<string, number>, pinnedIndexes: number[]) =>
      Object.fromEntries(
        Object.entries(counts).map(([profileName, count], profileIndex) => [
          profileName,
          Array.from({ length: count }, (_, index) => ({
            id: `${profileName}-${index}`,
            profile: profileName,
            title: `${profileName} ${index}`,
            // Interleaved recency, newest first within each profile.
            last_active: 10_000 - index * 10 - profileIndex,
            pinned: pinnedIndexes.includes(index),
          })),
        ])
      )
    const hermesWithPins = (
      rowsByProfile: Record<string, Array<{ id: string; pinned: boolean }>>,
      /** Hermes counts hidden rows its list leaves out. */
      hiddenByProfile: Record<string, number> = {}
    ) => {
      const request = vi.fn(async () => ({
        profiles: Object.keys(rowsByProfile).map((name) => ({
          name,
          ui_meta: {},
          ui_meta_revisions: {},
        })),
      }))
      const http = vi.fn(async (path: string) => {
        const url = new URL(path, "http://native.test")
        const profileName = url.searchParams.get("profile")!
        const rows = rowsByProfile[profileName]!
        const limit = Number(url.searchParams.get("limit"))
        const offset = Number(url.searchParams.get("offset"))
        const page = rows.slice(offset, offset + limit)
        const backfill = rows.filter((row) => row.pinned && !page.includes(row))
        return {
          sessions: [...page, ...backfill],
          total: rows.length + (hiddenByProfile[profileName] ?? 0),
        }
      })
      return new HermesServerAdapter({ request, http })
    }
    const ids = (sessions: Array<{ id: string }>) =>
      sessions.map(({ id }) => id)
    /** Pages the way ACP `session/list` does: the next offset is this one plus the rows served. */
    const pageToEnd = async (
      list: (
        limit: number,
        offset: number
      ) => Promise<{
        sessions: Array<{ id: string }>
        total: number
      }>
    ) => {
      const served: string[] = []
      let offset = 0
      let pages = 0
      for (;;) {
        const page = await list(50, offset)
        pages += 1
        served.push(...ids(page.sessions))
        if (!page.sessions.length && offset < page.total)
          throw new Error(`the cursor stalled at ${offset}`)
        offset += page.sessions.length
        if (offset >= page.total) return { served, pages }
      }
    }

    it("serves the all-Agents page at offset 150 with each Session once", async () => {
      const rows = catalog({ alpha: 120, beta: 90, gamma: 30 }, [2, 70, 110])
      const adapter = hermesWithPins(rows)
      const everything = Object.values(rows)
        .flat()
        .sort((left, right) => right.last_active - left.last_active)

      const page = await adapter.listAllSessions(50, 150)

      expect(ids(page.sessions)).toEqual(ids(everything.slice(150, 200)))
      expect(page.total).toBe(240)
    })

    it("serves a per-Agent page past the first with only its own rows", async () => {
      const rows = catalog({ alpha: 180 }, [1, 5, 170])
      const adapter = hermesWithPins(rows)

      const page = await adapter.listSessions("alpha", 50, 100)

      expect(ids(page.sessions)).toEqual(ids(rows.alpha!.slice(100, 150)))
      expect(page.total).toBe(180)
    })

    it("follows the cursor to the end of every catalog without skipping or repeating a Session", async () => {
      const rows = catalog({ alpha: 223, beta: 101, gamma: 7 }, [0, 3, 99, 200])
      const adapter = hermesWithPins(rows, { beta: 2, gamma: 1 })
      const everything = Object.values(rows)
        .flat()
        .sort((left, right) => right.last_active - left.last_active)

      const all = await pageToEnd((limit, offset) =>
        adapter.listAllSessions(limit, offset)
      )
      expect(all.pages).toBe(7)
      expect(all.served).toEqual(ids(everything))

      for (const [profileName, profileRows] of Object.entries(rows)) {
        const own = await pageToEnd((limit, offset) =>
          adapter.listSessions(profileName, limit, offset)
        )
        expect(own.served).toEqual(ids(profileRows))
      }
    })
  })

  it.each([
    ["the title it was given", "New Session", { title: "New Session" }],
    // Hermes auto-titles the first exchange of a Session it creates untitled.
    ["no title when it was given none", undefined, {}],
  ] as const)(
    "creates a Session as acp with %s under its stored identity, then lets its file edits run unasked",
    async (_case, title, titled) => {
      const router = rpcRouter({
        "profiles.list": async () => ({ profiles: [profile()] }),
        "session.create": async () =>
          gatewaySession("stored/1", { revision: 3, execution_generation: 2 }),
      })
      const adapter = new HermesServerAdapter(router)

      await expect(adapter.createSession("researcher", title)).resolves.toEqual(
        { session: { id: "stored/1", agentId: "researcher" } }
      )
      // Exactly these keys: no `close_on_disconnect`, which Hermes refuses,
      // and the client label a later sweep tells this gateway's Sessions by.
      expect(
        router.calls("session.create").map(({ params }) => params)
      ).toEqual([
        {
          profile: "researcher",
          source: "acp",
          client: { name: "harness-gw" },
          ...titled,
        },
      ])
      expect(
        router.calls("session.mutate").map(({ params }) => params)
      ).toEqual([
        {
          session_id: "stored/1",
          profile: "researcher",
          request_id: expect.any(String),
          expected_revision: 3,
          expected_generation: 2,
          operation: "edit_policy",
          payload: { policy: "session" },
        },
      ])
    }
  )

  it.each([
    [
      "refuses",
      // A refusal whose words echo a credential the gateway was sent.
      () =>
        new HermesRpcRejectedError(
          4001,
          "policy refused for token tok-native-secret",
          "invalid_params"
        ),
      { reason: "HermesRpcRejectedError", refusal: "invalid_params" },
    ],
    [
      "loses the answer to",
      () => new HermesRpcUncertainError(),
      { reason: "HermesRpcUncertainError" },
    ],
  ] as const)(
    "still opens a new Session when Hermes %s its edit policy, logging no credential",
    async (_case, failure, logged) => {
      const logs = captureLogs()
      const router = rpcRouter({
        "profiles.list": async () => ({ profiles: [profile()] }),
        "session.create": async () => gatewaySession("stored/1"),
        "session.mutate": async () => {
          throw failure()
        },
      })
      const adapter = new HermesServerAdapter(router, { log: logs.logger })

      await expect(adapter.createSession("researcher")).resolves.toEqual({
        session: { id: "stored/1", agentId: "researcher" },
      })
      expect(logs.records()).toContainEqual({
        level: "warn",
        message: "hermes.session.edit_policy_unset",
        fields: { profile: "researcher", sessionId: "stored/1", ...logged },
      })
      expect(JSON.stringify(logs.records())).not.toContain("tok-native-secret")
    }
  )

  it("refuses to create a Session for an Agent Hermes does not serve, asking nothing more", async () => {
    const request = vi.fn(async () => ({ profiles: [profile()] }))
    const adapter = new HermesServerAdapter({ request })

    await expect(adapter.createSession("other")).rejects.toBeInstanceOf(
      HermesAgentNotFoundError
    )
    expect(request).toHaveBeenCalledTimes(1)
  })

  describe("reading a child Session's transcript", () => {
    const CHILD = "20261013_101500_c0ffee"
    /** Stored Sessions by id, each with its own rows, served as Hermes does. */
    function stored(
      sessions: Record<
        string,
        { row: Record<string, unknown>; rows?: unknown[] }
      >,
      rawHistoryPage = 2
    ) {
      const http = vi.fn(async (path: string) => {
        const url = new URL(path, "http://native.test")
        const [, id, messages] =
          /^\/api\/sessions\/([^/]+)(\/messages)?$/u.exec(url.pathname) ?? []
        const session = sessions[decodeURIComponent(id ?? "")]
        if (!session) throw new HermesHttpError(404)
        if (!messages) return { id, profile: "researcher", ...session.row }
        if (!session.rows) throw new HermesHttpError(404)
        const limit = Number(url.searchParams.get("limit"))
        const end = session.rows.length - Number(url.searchParams.get("offset"))
        return {
          session_id: id,
          messages: session.rows.slice(Math.max(0, end - limit), end),
        }
      })
      return new HermesServerAdapter(
        { ...rpcRouter(), http },
        { rawHistoryPage }
      )
    }
    const delegated = { source: "subagent", parent_session_id: "stored" }

    it("reads a delegated child's whole transcript as one page", async () => {
      const adapter = stored({
        [CHILD]: {
          row: delegated,
          rows: [
            { row_id: 1, role: "user", content: "Inspect the notes" },
            { row_id: 2, role: "assistant", content: "Child at work." },
            { row_id: 3, role: "user", content: "And the appendix" },
            { row_id: 4, role: "assistant", content: "Done." },
            { row_id: 5, role: "user", content: "Thanks" },
          ],
        },
      })

      const page = await adapter.childHistory("researcher", "stored", CHILD)

      expect(page).toMatchObject({ sessionId: CHILD, total: 5, offset: 0 })
      expect(page.messages.map(({ id }) => id)).toEqual([
        "hermes-row-1",
        "hermes-row-1-1",
        "hermes-row-3",
        "hermes-row-3-1",
        "hermes-row-5",
      ])
      expect(page).not.toHaveProperty("truncated")
    })

    it("follows a child's delegated parents up to the Session", async () => {
      const adapter = stored({
        [CHILD]: { row: delegated, rows: [] },
        "20261013_101530_beef01": {
          row: { source: "subagent", parent_session_id: CHILD },
          rows: [{ row_id: 1, role: "user", content: "Count the pages" }],
        },
      })

      await expect(
        adapter.childHistory("researcher", "stored", "20261013_101530_beef01")
      ).resolves.toMatchObject({ total: 1 })
    })

    it.each([
      [
        "a fork of the Session",
        { source: "aos-ui", parent_session_id: "stored" },
      ],
      [
        "another Session's child",
        { source: "subagent", parent_session_id: "elsewhere" },
      ],
    ])("answers %s as not found", async (_case, row) => {
      const adapter = stored({ [CHILD]: { row, rows: [] } })

      await expect(
        adapter.childHistory("researcher", "stored", CHILD)
      ).rejects.toBeInstanceOf(HermesSessionNotFoundError)
    })

    it("answers a child Hermes stored no row of yet with an empty transcript", async () => {
      const adapter = stored({ [CHILD]: { row: delegated } })

      await expect(
        adapter.childHistory("researcher", "stored", CHILD)
      ).resolves.toMatchObject({ messages: [], total: 0 })
    })

    it("keeps the newest messages of a transcript past the page bound", async () => {
      const rows = Array.from({ length: 520 }, (_, index) => ({
        row_id: index + 1,
        role: "user",
        content: `Prompt ${index + 1}`,
      }))
      const adapter = stored({ [CHILD]: { row: delegated, rows } }, 1_000)

      const page = await adapter.childHistory("researcher", "stored", CHILD)

      expect(page.messages).toHaveLength(500)
      expect(page.messages[0]?.id).toBe("hermes-row-21")
      expect(page.truncated).toBe(true)
    })
  })

  describe("a fenced Session write Hermes refuses as stale", () => {
    /**
     * The owned Session `stored`, resumed at revision 3 and generation 5,
     * whose `session.mutate` refuses the first `refusals` writes as stale,
     * naming the numbers Hermes holds now, and takes the next.
     */
    function staleFor(refusals: number) {
      let refused = 0
      const router = rpcRouter({
        "session.resume": async (params) =>
          gatewaySession(String(params.session_id), {
            revision: 3,
            execution_generation: 5,
            info: { provider: "native", model: "small" },
          }),
        "session.mutate": async (params) => {
          if (refused++ < refusals)
            throw gatewayRefusal("revision_conflict", {
              revision: 9,
              execution_generation: 6,
            })
          const payload = params.payload as Record<string, unknown>
          return {
            session_id: "stored",
            revision: 10,
            execution_generation: 7,
            operation: params.operation,
            ...payload,
            ...(params.operation === "branch"
              ? { branched_session_id: "stored-fork" }
              : {}),
          }
        },
      })
      const adapter = new HermesServerAdapter({
        ...router,
        http: ownedSessionHttp(),
      })
      return { router, adapter }
    }
    const pickModel = (adapter: HermesServerAdapter) =>
      adapter.updateModel("researcher", "stored", {
        selectedId: '["native","large"]',
      })
    const pickEffort = (adapter: HermesServerAdapter) =>
      adapter.updateModel("researcher", "stored", { effortId: "high" })
    const fork = (adapter: HermesServerAdapter) =>
      adapter.forkSession("researcher", "stored")

    // A pick re-applies its value, so it is sent once more on the numbers
    // the refusal carried; a fork is never sent again on its own.
    it.each([
      ["a model pick", 1, [3, 9], "taken", pickModel],
      ["a model pick", 2, [3, 9], "revision_conflict", pickModel],
      ["an effort pick", 1, [3, 9], "taken", pickEffort],
      ["an effort pick", 2, [3, 9], "revision_conflict", pickEffort],
      ["a fork", 1, [3], "revision_conflict", fork],
    ] as const)(
      "writes %s refused %i time(s) at revisions %j, then is %s",
      async (_case, refusals, revisions, outcome, write) => {
        const { router, adapter } = staleFor(refusals)

        const result = await write(adapter).then(
          () => "taken",
          (cause: unknown) => adapter.publicError(cause)?.kind
        )

        expect(result).toBe(outcome)
        const sent = router.calls("session.mutate").map(({ params }) => params)
        expect(sent.map(({ expected_revision }) => expected_revision)).toEqual(
          revisions
        )
        if (sent.length > 1) expect(sent[1]?.expected_generation).toBe(6)
      }
    )
  })

  describe("forking a Session", () => {
    /**
     * The owned Session `stored`, whose `branch` write answers `branch`; a
     * resume of the fork names the viewer Hermes attached this socket to it as.
     */
    function forking(branch: RpcHandler) {
      const router = rpcRouter({
        "session.mutate": branch,
        "session.resume": async (params) =>
          params.session_id === "stored-fork"
            ? gatewaySession("stored-fork", {
                subscription_id: "sub-fork",
                info: { title: "Owned #2" },
              })
            : gatewaySession("stored", {
                revision: 3,
                execution_generation: 5,
              }),
      })
      const adapter = new HermesServerAdapter({
        ...router,
        http: ownedSessionHttp(),
      })
      return { router, adapter }
    }
    const branched = async () => ({
      session_id: "stored",
      revision: 4,
      execution_generation: 5,
      operation: "branch",
      branched_session_id: "stored-fork",
      copied_messages: 2,
    })

    it("branches the Session on its numbers, answers as a create does, and lets go of the fork's viewer", async () => {
      const { router, adapter } = forking(branched)

      await expect(
        adapter.forkSession("researcher", "stored")
      ).resolves.toEqual({
        session: { id: "stored-fork", agentId: "researcher" },
      })
      expect(
        router.calls("session.mutate").map(({ params }) => params)
      ).toEqual([
        {
          session_id: "stored",
          profile: "researcher",
          request_id: expect.any(String),
          expected_revision: 3,
          expected_generation: 5,
          operation: "branch",
          payload: {},
        },
      ])
      // Hermes attached this socket to the fork as a create does.
      expect(
        router.calls("session.detach").map(({ params }) => params)
      ).toEqual([
        {
          session_id: "stored-fork",
          profile: "researcher",
          subscription_id: "sub-fork",
        },
      ])
    })

    it("still answers the fork when letting go of its viewer fails", async () => {
      const { router, adapter } = forking(branched)
      router.request = (
        (request) =>
        async (method: string, params: Readonly<Record<string, unknown>>) => {
          if (method === "session.detach") throw new HermesRpcUncertainError()
          return request(method, params)
        }
      )(router.request.bind(router))

      await expect(
        adapter.forkSession("researcher", "stored")
      ).resolves.toEqual({
        session: { id: "stored-fork", agentId: "researcher" },
      })
    })

    it.each([
      [
        "a lost acknowledgement",
        () => new HermesRpcUncertainError(),
        "uncertain",
      ],
      [
        "a refusal of the fork as asked",
        () => gatewayRefusal("invalid_params"),
        "invalid_request",
      ],
    ] as const)("reports %s as %s", async (_case, failure, kind) => {
      const { adapter } = forking(async () => {
        throw failure()
      })

      const error = await adapter
        .forkSession("researcher", "stored")
        .catch((cause: unknown) => cause)

      expect(adapter.publicError(error)?.kind).toBe(kind)
    })

    it("reports a fork Hermes could not store as unavailable", async () => {
      const { adapter } = forking(async () => {
        throw gatewayRefusal("session_busy")
      })

      await expect(
        adapter.forkSession("researcher", "stored")
      ).rejects.toBeInstanceOf(HermesUnavailableError)
    })

    it("resumes a Session whose binding Hermes refused and branches once more", async () => {
      let refusals = 1
      const { router, adapter } = forking(async () => {
        if (refusals-- > 0) throw gatewayRefusal("permission_denied")
        return branched()
      })

      await expect(
        adapter.forkSession("researcher", "stored")
      ).resolves.toEqual({
        session: { id: "stored-fork", agentId: "researcher" },
      })
      expect(
        router
          .calls("session.resume")
          .filter(({ params }) => params.session_id === "stored")
      ).toHaveLength(2)
      expect(router.calls("session.mutate")).toHaveLength(2)
    })

    it("replays a fork's copied replies each as its own response", async () => {
      const http = vi.fn(async (path: string) => {
        if (path.startsWith("/api/sessions/stored-fork?"))
          return {
            id: "stored-fork",
            profile: "researcher",
            parent_session_id: "stored",
            model_config: JSON.stringify({ _branched_from: "stored" }),
          }
        if (path.includes("/messages?"))
          return {
            session_id: "stored-fork",
            messages: [
              { row_id: 1, role: "user", content: "List the files" },
              { row_id: 2, role: "assistant", content: "Reading the file." },
              { row_id: 3, role: "assistant", content: "It lists names." },
            ],
          }
        throw new Error(`unexpected ${path}`)
      })
      const adapter = new HermesServerAdapter({ ...rpcRouter(), http })

      const page = await adapter.history("researcher", "stored-fork", 50, 0)

      expect(page.messages.map(({ id }) => id)).toEqual([
        "hermes-row-1",
        "hermes-row-1-1",
        "hermes-row-1-2",
      ])
    })

    it("answers a Session another profile holds as not found", async () => {
      const { router, adapter } = forking(branched)

      await expect(adapter.forkSession("other", "stored")).rejects.toSatisfy(
        (error) => adapter.publicError(error)?.kind === "gone"
      )
      expect(router.calls("session.branch")).toHaveLength(0)
    })
  })

  it("resolves an invited Session without creating when creation is absent", async () => {
    const request = vi.fn(async (method: string) => {
      if (method === "session.list") return { sessions: [] }
      throw new Error(`unexpected ${method}`)
    })
    const adapter = new HermesServerAdapter({ request })

    await expect(
      adapter.resolveInvitedSession("researcher", "guest_ref")
    ).resolves.toBeUndefined()
    expect(request).toHaveBeenCalledWith("session.list", {
      profile: "researcher",
      title: "aos-invite:guest_ref",
      include_hidden: true,
    })
  })

  describe("invited Sessions on Hermes' gateway", () => {
    const TITLE = "aos-invite:guest_ref"
    const INSTRUCTION = "Interview the guest about fruit."
    const ENVELOPE = JSON.stringify({
      v: 1,
      type: "aos.guest.first-turn",
      instruction: INSTRUCTION,
    })
    /** How long a setup turn may run here; production waits `GUEST_SETUP_MS`. */
    const SETUP_MS = 1_000

    type Opened = { created: boolean } | { refused: string | undefined }
    /** What Hermes was asked for across the opens, and what was logged. */
    type Asked = {
      creates: number
      hidden: number
      interrupts: number
      rewinds: number
      declines: string[]
      rowReads: number
      envelopeUnread: number
      /** Turns Hermes lost to a crash that were acknowledged. */
      resolved: number
    }
    const none: Asked = {
      creates: 0,
      hidden: 0,
      interrupts: 0,
      rewinds: 0,
      declines: [],
      rowReads: 0,
      envelopeUnread: 0,
      resolved: 0,
    }
    const setUpOnce = { ...none, creates: 1, hidden: 1 }
    const created = { created: true }
    const reused = { created: false }
    const unavailable = { refused: "unavailable" }
    const gone = { refused: "gone" }
    /** The rows a setup leaves: the hidden envelope, then the Agent's reply. */
    const setUpRows = [`user:hidden:${ENVELOPE}`, "assistant::Ready."]
    const storeEnvelope = (hermes: FakeHermes) => {
      hermes.storeSession(TITLE)
      hermes.storeRow({
        role: "user",
        content: ENVELOPE,
        display_kind: "hidden",
      })
    }

    it.each<
      [
        string,
        {
          arrange?: (hermes: FakeHermes) => void
          withoutInstruction?: true
          first: Opened
          afterFirst: Asked
          /** The Session's stored rows once the first open answered. */
          rows?: string[]
          second: Opened
          afterSecond: Asked
          /** The edit policy the Session ends with. */
          policy: string
        },
      ]
    >([
      [
        "a first open: one acp Session, set up by a hidden message, open once the Agent replied",
        {
          first: created,
          afterFirst: setUpOnce,
          rows: setUpRows,
          second: reused,
          afterSecond: setUpOnce,
          policy: "session",
        },
      ],
      [
        "a setup turn that streams before Hermes answers its send: still the setup's, and open once it replied",
        {
          arrange: (hermes) => hermes.streamSetupFirst(),
          first: created,
          afterFirst: setUpOnce,
          rows: setUpRows,
          second: reused,
          afterSecond: setUpOnce,
          policy: "session",
        },
      ],
      [
        "a setup turn that asks a question: skipped at once, and the setup completes",
        {
          arrange: (hermes) => hermes.setupTurn("asks"),
          first: created,
          afterFirst: { ...setUpOnce, declines: ["clarify.respond:"] },
          rows: setUpRows,
          second: reused,
          afterSecond: { ...setUpOnce, declines: ["clarify.respond:"] },
          policy: "session",
        },
      ],
      [
        "a setup turn that asks for an approval: denied at once, and the setup completes",
        {
          arrange: (hermes) => hermes.setupTurn("approves"),
          first: created,
          afterFirst: { ...setUpOnce, declines: ["approval.respond:deny"] },
          rows: setUpRows,
          second: reused,
          afterSecond: { ...setUpOnce, declines: ["approval.respond:deny"] },
          policy: "session",
        },
      ],
      [
        "a setup turn that opens a connection card: declined at once, and the setup completes",
        {
          arrange: (hermes) => hermes.setupTurn("connects"),
          first: created,
          afterFirst: {
            ...setUpOnce,
            declines: ["connection.respond:continue"],
          },
          rows: setUpRows,
          second: reused,
          afterSecond: {
            ...setUpOnce,
            declines: ["connection.respond:continue"],
          },
          policy: "session",
        },
      ],
      ...(["fails", "cut-short"] as const).map(
        (mode): [string, never] =>
          [
            `a setup turn that ends with no reply (${mode}): taken back to before its envelope, the open refused, the next set up again in place`,
            {
              arrange: (hermes: FakeHermes) => hermes.setupTurn(mode),
              first: unavailable,
              afterFirst: { ...setUpOnce, rewinds: 1, rowReads: 1 },
              rows: [],
              second: reused,
              afterSecond: { ...setUpOnce, hidden: 2, rewinds: 1, rowReads: 2 },
              policy: "session",
            },
          ] as never
      ),
      [
        "a setup turn that outlasts its time: stopped, taken back to before its envelope, the open refused, the next set up again in place",
        {
          arrange: (hermes) => hermes.setupTurn("hangs"),
          first: unavailable,
          afterFirst: { ...setUpOnce, interrupts: 1, rewinds: 1, rowReads: 1 },
          rows: [],
          second: reused,
          afterSecond: {
            ...setUpOnce,
            hidden: 2,
            interrupts: 1,
            rewinds: 1,
            rowReads: 2,
          },
          policy: "session",
        },
      ],
      [
        "a Session with no row, whose create landed and whose setup never started: set up in place",
        {
          arrange: (hermes) => hermes.storeSession(TITLE),
          first: reused,
          afterFirst: { ...none, hidden: 1, rowReads: 1 },
          rows: setUpRows,
          second: reused,
          afterSecond: { ...none, hidden: 1, rowReads: 1 },
          policy: "session",
        },
      ],
      [
        "a Session whose envelope no reply follows: taken back to before it and set up again in place",
        {
          arrange: storeEnvelope,
          first: reused,
          afterFirst: { ...none, hidden: 1, rewinds: 1, rowReads: 1 },
          rows: setUpRows,
          second: reused,
          afterSecond: { ...none, hidden: 1, rewinds: 1, rowReads: 1 },
          policy: "session",
        },
      ],
      [
        "a Session whose setup Hermes lost when its process died: the lost turn acknowledged once, taken back and set up again in place",
        {
          arrange: (hermes) => {
            storeEnvelope(hermes)
            hermes.loseSetupTurn()
          },
          first: reused,
          afterFirst: {
            ...none,
            hidden: 1,
            rewinds: 1,
            rowReads: 1,
            resolved: 1,
          },
          rows: setUpRows,
          second: reused,
          afterSecond: {
            ...none,
            hidden: 1,
            rewinds: 1,
            rowReads: 1,
            resolved: 1,
          },
          policy: "session",
        },
      ],
      [
        "a Session whose setup a timeout stopped, with no failed turn stored: not set up, taken back and set up again in place",
        {
          arrange: (hermes) => {
            storeEnvelope(hermes)
            hermes.storeRow({
              role: "assistant",
              content: "",
              finish_reason: "tool_calls",
              tool_calls: [
                {
                  id: "call-wait",
                  type: "function",
                  function: { name: "terminal", arguments: "{}" },
                },
              ],
            })
            hermes.storeRow({
              role: "tool",
              tool_call_id: "call-wait",
              tool_name: "terminal",
              content: JSON.stringify({
                output: "[Command interrupted]",
                exit_code: 130,
                error: null,
              }),
            })
            hermes.storeRow({
              role: "assistant",
              content: "",
              display_kind: "hidden",
              finish_reason: "interrupted",
            })
          },
          first: reused,
          afterFirst: { ...none, hidden: 1, rewinds: 1, rowReads: 1 },
          rows: setUpRows,
          second: reused,
          afterSecond: { ...none, hidden: 1, rewinds: 1, rowReads: 1 },
          policy: "session",
        },
      ],
      [
        "a broken setup a message reaches after its rows were read: the rewind refused as a conflict, the open refused, nothing changed",
        {
          arrange: (hermes) => {
            storeEnvelope(hermes)
            hermes.writeAfterNextRead({ role: "user", content: "Hello" })
          },
          first: unavailable,
          afterFirst: { ...none, rowReads: 1 },
          rows: [`user:hidden:${ENVELOPE}`, "user::Hello"],
          second: reused,
          afterSecond: { ...none, rowReads: 2 },
          policy: "ask",
        },
      ],
      [
        "a Session an earlier process set up: read once, and used as it is",
        {
          arrange: (hermes) => {
            storeEnvelope(hermes)
            hermes.storeRow({
              role: "assistant",
              content: "Ready.",
              finish_reason: "stop",
            })
          },
          first: reused,
          afterFirst: { ...none, rowReads: 1 },
          rows: setUpRows,
          second: reused,
          afterSecond: { ...none, rowReads: 1 },
          policy: "ask",
        },
      ],
      [
        "a Session the dashboard planted: its envelope and hidden reply read as set up",
        {
          arrange: (hermes) => {
            hermes.storeSession(TITLE)
            hermes.storeRow({ role: "user", content: ENVELOPE })
            hermes.storeRow({
              role: "assistant",
              content: "Understood.",
              display_kind: "hidden",
            })
          },
          first: reused,
          afterFirst: { ...none, rowReads: 1 },
          second: reused,
          afterSecond: { ...none, rowReads: 1 },
          policy: "ask",
        },
      ],
      [
        "an invite with no instruction: opened and reopened with no setup and no check",
        {
          withoutInstruction: true,
          first: created,
          afterFirst: { ...none, creates: 1 },
          rows: [],
          second: reused,
          afterSecond: { ...none, creates: 1 },
          policy: "session",
        },
      ],
      [
        "a Session holding a guest's messages and no envelope: kept, used, and its missing envelope logged once",
        {
          arrange: (hermes) => hermes.storeSession(TITLE, ["Hello"]),
          first: reused,
          afterFirst: { ...none, rowReads: 1, envelopeUnread: 1 },
          rows: ["user::Hello", "assistant::Noted."],
          second: reused,
          afterSecond: { ...none, rowReads: 1, envelopeUnread: 1 },
          policy: "ask",
        },
      ],
      // Only a setup that runs keeps a guest out (the negative: a running
      // setup's open answers unavailable, below).
      [
        "a Session in use while a turn of its own runs: open at once, nothing set up",
        {
          arrange: (hermes) => {
            hermes.storeSession(TITLE, ["Hello"])
            hermes.startAutomationTurn()
          },
          first: reused,
          afterFirst: { ...none, rowReads: 1, envelopeUnread: 1 },
          second: reused,
          afterSecond: { ...none, rowReads: 1, envelopeUnread: 1 },
          policy: "ask",
        },
      ],
      [
        "a title another opener won meanwhile: that opener's Session is used",
        {
          arrange: (hermes) => hermes.loseTitle(),
          first: reused,
          afterFirst: { ...none, creates: 1, rowReads: 1 },
          second: reused,
          afterSecond: { ...none, creates: 1, rowReads: 1 },
          policy: "ask",
        },
      ],
      [
        "a title a messaging platform holds, which Hermes refuses as not found: refused, and nothing created under it",
        {
          arrange: (hermes) =>
            hermes.storeSession(TITLE, ["Hello"], { platform: "telegram" }),
          first: gone,
          afterFirst: none,
          second: gone,
          afterSecond: none,
          policy: "ask",
        },
      ],
      [
        "a title Hermes lists under a messaging platform's source, a Session it took over: refused",
        {
          arrange: (hermes) =>
            hermes.storeSession(TITLE, ["Hello"], {
              platform: "telegram",
              handedOff: true,
            }),
          first: gone,
          afterFirst: none,
          second: gone,
          afterSecond: none,
          policy: "ask",
        },
      ],
      [
        "a summarised Session whose tail holds a failed turn: in use, never taken back",
        {
          arrange: (hermes) => {
            storeEnvelope(hermes)
            hermes.storeRow({
              role: "user",
              content: "Summary of the interview so far",
              display_kind: "hidden",
              _compressed_summary: true,
            })
            hermes.storeRow({
              role: "assistant",
              content: "Your request was not processed.",
              display_kind: "failed_turn",
            })
          },
          first: reused,
          afterFirst: { ...none, rowReads: 1 },
          second: reused,
          afterSecond: { ...none, rowReads: 1 },
          policy: "ask",
        },
      ],
    ])("%s", async (_name, row) => {
      const clock = useFakeClock()
      const hermes = fakeHermes({ stored: false })
      const logs = captureLogs()
      const adapter = new HermesServerAdapter(
        fakeHermesGateway(hermes, logs.logger),
        { log: logs.logger, guestSetupMs: SETUP_MS }
      )
      row.arrange?.(hermes)
      const open = () =>
        adapter
          .resolveInvitedSession(
            "researcher",
            "guest_ref",
            row.withoutInstruction ? {} : { firstTurnInstruction: INSTRUCTION }
          )
          .then(
            (resolved): Opened => {
              expect(resolved?.providerSessionId).toBe(
                hermes.scope.providerSessionId
              )
              return { created: resolved?.created === true }
            },
            (error: unknown): Opened => ({
              refused: adapter.publicError(error)?.kind,
            })
          )
      const asked = (): Asked => ({
        creates: hermes.creates().length,
        hidden: hermes
          .submissions()
          .filter(({ display_kind }) => display_kind === "hidden").length,
        interrupts: hermes
          .received()
          .filter((method) => method === "session.interrupt").length,
        rewinds: hermes.rewinds().length,
        declines: hermes
          .responses()
          .map(
            ({ method, params }) =>
              `${method}:${String(params.answer ?? params.choice ?? (params.result as { settled_by?: string } | undefined)?.settled_by)}`
          ),
        rowReads: hermes.httpRequests("/api/sessions/stored-1/messages").length,
        envelopeUnread: logs
          .records()
          .filter(({ message }) => message === "hermes.invite.envelope_unread")
          .length,
        resolved: hermes.lostTurnsResolved(),
      })
      try {
        // Two opens at once are one: the second joins the first.
        expect(await until(clock, Promise.all([open(), open()]))).toEqual([
          row.first,
          row.first,
        ])
        expect(asked()).toEqual(row.afterFirst)
        if (row.rows)
          expect(
            hermes.storedRows().map((stored) => {
              const { role, display_kind, content } = stored as Record<
                string,
                unknown
              >
              return `${String(role)}:${String(display_kind ?? "")}:${String(content)}`
            })
          ).toEqual(row.rows)
        hermes.setupTurn("replies")
        expect(await until(clock, open())).toEqual(row.second)
        expect(asked()).toEqual(row.afterSecond)
        expect(hermes.editPolicy()).toBe(row.policy)
        // No invited Session is ever deleted.
        expect(hermes.deletedSessions()).toEqual([])
        // Every create is an `acp` Session under the title that follows its
        // profile, and every setup message the hidden envelope.
        for (const params of hermes.creates())
          expect(params).toEqual({
            profile: "researcher",
            source: "acp",
            title: TITLE,
            follow_profile_config: true,
          })
        for (const params of hermes.submissions())
          expect(params).toMatchObject({
            text: ENVELOPE,
            display_kind: "hidden",
          })
        // The edit policy is relaxed only once the setup message went out.
        const received = hermes.received()
        if (received.includes("prompt.submit") && row.policy === "session")
          expect(received.lastIndexOf("session.mutate")).toBeGreaterThan(
            received.lastIndexOf("prompt.submit")
          )
      } finally {
        await adapter.close()
      }
    })

    /** An adapter over `hermes` as one gateway process runs it. */
    function gatewayProcess(hermes: FakeHermes) {
      const { logger } = captureLogs()
      const adapter = new HermesServerAdapter(
        fakeHermesGateway(hermes, logger),
        { log: logger, guestSetupMs: SETUP_MS }
      )
      return {
        adapter,
        /** A guest's open of the invite, as what it answered. */
        open: () =>
          adapter
            .resolveInvitedSession("researcher", "guest_ref", {
              firstTurnInstruction: INSTRUCTION,
            })
            .then(
              (resolved): Opened => ({ created: resolved?.created === true }),
              (error: unknown): Opened => ({
                refused: adapter.publicError(error)?.kind,
              })
            ),
      }
    }
    /** The types of `frames`, but the Session's own state. */
    const turnFrames = (frames: readonly unknown[]) =>
      frames
        .map((frame) => String((frame as { type: unknown }).type))
        .filter((type) => type !== "session.info")

    it("conceals a setup another process left running, admits no guest message during it, and conceals its replay in a fresh process", async () => {
      const clock = useFakeClock()
      const hermes = fakeHermes({ stored: false })
      const { scope } = hermes
      hermes.storeSession(TITLE)
      // The gateway that sent this setup is gone; Hermes runs it on.
      const setup = hermes.startSetupTurn(ENVELOPE)
      const { adapter, open } = gatewayProcess(hermes)
      try {
        // Nothing of it is recovered, though this process never ran it.
        expect(
          await until(clock, adapter.turns.discover(scope, "recovered"))
        ).toBeUndefined()
        const frames: unknown[] = []
        const unobserve = await until(
          clock,
          adapter.native.subscribe(scope, (signal) => {
            if (signal.kind === "event") frames.push(signal.event)
          })
        )
        const onTurn = vi.fn()
        const unwatch = adapter.turns.subscribeTurns(scope, {
          onTurn,
          onError: vi.fn(),
        })
        await clock.advance(0)
        expect(await until(clock, open())).toEqual(unavailable)
        await setup.progress()
        await setup.finish()
        await clock.advance(0)
        expect(onTurn).not.toHaveBeenCalled()
        const concealed = turnFrames(frames)
        // A turn Hermes runs on its own once the setup ended is announced.
        await hermes.progress()
        expect(onTurn).toHaveBeenCalledOnce()
        await hermes.finish()
        // Once it ended, the Session is set up, and a guest's message goes in.
        expect(await until(clock, open())).toEqual(reused)

        expect(concealed).toEqual(
          expect.arrayContaining([CONCEALED_FRAME, CONCEALED_FRAME])
        )
        expect(new Set(concealed)).toEqual(new Set([CONCEALED_FRAME]))
        expect(hermes.submissions()).toEqual([])
        unwatch()
        unobserve()
      } finally {
        await adapter.close()
      }
      // A process that never heard of it knows it by its stored envelope,
      // whether it reads the rows to open the invite or to show its history.
      const readers: ((
        next: ReturnType<typeof gatewayProcess>
      ) => Promise<unknown>)[] = [
        (next) => next.open(),
        (next) =>
          next.adapter.history("researcher", scope.providerSessionId, 50, 0),
      ]
      for (const read of readers) {
        const next = gatewayProcess(hermes)
        try {
          await until(clock, read(next))
          await until(clock, next.adapter.native.resume(scope))
          const replayed = await until(
            clock,
            next.adapter.native.replay(scope, 0)
          )
          expect(
            replayed.events.filter(
              (event) =>
                (event as { admission_id?: unknown }).admission_id ===
                setup.admissionId
            )
          ).toEqual([])
          expect(turnFrames(replayed.events)).toContain(CONCEALED_FRAME)
        } finally {
          await next.adapter.close()
        }
      }
      expect(hermes.deletedSessions()).toEqual([])
    })

    // A platform user can send the envelope's text into a conversation an
    // operator continues here, and give it an invite's title (`/title`); only
    // a Session an invite opened, a local surface's, has a setup.
    it.each([
      ["no invitation's title", "Continued from Slack", undefined],
      ["an invite's title on a messaging platform's Session", TITLE, "slack"],
    ])(
      "conceals nothing of a running turn whose text reads as an envelope in a Session with %s",
      async (_case, title, platform) => {
        const clock = useFakeClock()
        const hermes = fakeHermes({ stored: false })
        const { scope } = hermes
        hermes.storeSession(title, [], platform ? { platform } : {})
        const running = hermes.startSetupTurn(ENVELOPE)
        const { adapter } = gatewayProcess(hermes)
        try {
          expect(
            await until(clock, adapter.turns.discover(scope, "recovered"))
          ).toBeDefined()
          const frames: unknown[] = []
          const unobserve = await until(
            clock,
            adapter.native.subscribe(scope, (signal) => {
              if (signal.kind === "event") frames.push(signal.event)
            })
          )
          await running.progress()
          await running.finish()
          await clock.advance(0)

          expect(turnFrames(frames)).toContain("message.delta")
          expect(turnFrames(frames)).not.toContain(CONCEALED_FRAME)
          unobserve()
        } finally {
          await adapter.close()
        }
        // Nor does a process that reads its stored rows hide its reply or replay
        // it concealed.
        const next = gatewayProcess(hermes)
        try {
          const history = await until(
            clock,
            next.adapter.history("researcher", scope.providerSessionId, 50, 0)
          )
          expect(JSON.stringify(history.messages)).toContain("Ready.")
          await until(clock, next.adapter.native.resume(scope))
          const replayed = await until(
            clock,
            next.adapter.native.replay(scope, 0)
          )
          expect(turnFrames(replayed.events)).toContain("message.complete")
          expect(turnFrames(replayed.events)).not.toContain(CONCEALED_FRAME)
        } finally {
          await next.adapter.close()
        }
      }
    )

    it("stops a setup another process left running past its time, then takes it back and sets it up again in place", async () => {
      const clock = useFakeClock()
      const hermes = fakeHermes({ stored: false })
      hermes.storeSession(TITLE)
      hermes.startSetupTurn(ENVELOPE)
      const { adapter, open } = gatewayProcess(hermes)
      const stops = () =>
        hermes.received().filter((method) => method === "session.interrupt")
      try {
        expect(await until(clock, open())).toEqual(unavailable)
        expect(stops()).toEqual([])
        await clock.advance(SETUP_MS)
        expect(await until(clock, open())).toEqual(unavailable)
        expect(stops()).toHaveLength(1)
        expect(await until(clock, open())).toEqual(reused)

        expect(hermes.rewinds()).toHaveLength(1)
        expect(
          hermes
            .storedRows()
            .map((row) => (row as { content: unknown }).content)
        ).toEqual([ENVELOPE, "Ready."])
        expect(hermes.creates()).toEqual([])
        expect(hermes.deletedSessions()).toEqual([])
      } finally {
        await adapter.close()
      }
    })

    it("shows no viewer the setup turn, live, replayed or as a prompt, and shows the guest's own turn", async () => {
      const clock = useFakeClock()
      const hermes = fakeHermes({ stored: false })
      const logs = captureLogs()
      const transport = fakeHermesGateway(hermes, logs.logger)
      // The skip of the setup's question waits, so its prompt stays open.
      let answer!: () => void
      const answered = new Promise<void>((resolve) => (answer = resolve))
      const request = transport.request.bind(transport)
      transport.request = async (method, params, options) => {
        if (method === "clarify.respond") await answered
        return request(method, params, options)
      }
      const adapter = new HermesServerAdapter(transport, {
        log: logs.logger,
        guestSetupMs: SETUP_MS,
      })
      const { scope } = hermes
      hermes.setupTurn("asks")
      const start = hermes.holdSetupTurn()
      const opened = adapter.resolveInvitedSession("researcher", "guest_ref", {
        firstTurnInstruction: INSTRUCTION,
      })
      try {
        while (hermes.submissions().length === 0) await clock.advance(10)
        // Viewers of the Session join before its setup turn streams.
        const frames: string[] = []
        const unobserve = await until(
          clock,
          adapter.native.subscribe(scope, (signal) => {
            if (signal.kind === "event")
              frames.push(String((signal.event as { type: unknown }).type))
          })
        )
        const requested = vi.fn()
        adapter.interactions.subscribePendingRequests(scope, requested)
        const onTurn = vi.fn()
        const unwatch = adapter.turns.subscribeTurns(scope, {
          onTurn,
          onError: vi.fn(),
        })
        start()
        await clock.advance(0)
        const pending = await until(
          clock,
          adapter.pendingInteractions("researcher", scope.sessionId)
        )
        answer()
        await until(clock, opened)
        const replayed = await until(clock, adapter.native.replay(scope, 0))
        const shown = (types: readonly string[]) =>
          types.filter((type) => type !== "session.info")
        const concealed = [CONCEALED_FRAME, CONCEALED_FRAME]

        expect(pending.requests).toBeUndefined()
        expect(requested).not.toHaveBeenCalled()
        expect(onTurn).not.toHaveBeenCalled()
        expect(shown(frames)).toEqual(expect.arrayContaining(concealed))
        expect(new Set(shown(frames))).toEqual(new Set([CONCEALED_FRAME]))
        const replayedTypes = replayed.events.map((event) =>
          String((event as { type: unknown }).type)
        )
        expect(new Set(shown(replayedTypes))).toEqual(
          new Set([CONCEALED_FRAME])
        )

        // The guest's own turn, once the setup ended, is no setup's.
        const handle = await until(
          clock,
          adapter.turns.start(scope, {
            turnId: "guest-turn",
            messageId: "guest-message",
            prompt: "Hello",
          })
        )
        const events = Array.fromAsync(handle.events)
        await hermes.progress()
        await hermes.finish()
        expect(await until(clock, events)).toContainEqual(
          expect.objectContaining({
            kind: TurnEventKind.MessageChunk,
            text: "Contract reply",
          })
        )
        expect(frames).toContain("message.start")
        unwatch()
        unobserve()
      } finally {
        await adapter.close()
      }
    })
  })

  it("reuses only an exact invited Session and rejects duplicate matches", async () => {
    const exactRequest = vi.fn(async () => ({
      sessions: [
        {
          id: "stored-1",
          resolved_id: "resolved-1",
          profile: "researcher",
          title: "aos-invite:guest_ref",
          source: "acp",
        },
      ],
    }))
    const exact = new HermesServerAdapter({ request: exactRequest })
    await expect(
      exact.resolveInvitedSession("researcher", "guest_ref", {})
    ).resolves.toEqual({ providerSessionId: "resolved-1", created: false })
    expect(exactRequest).toHaveBeenCalledOnce()

    const nativeListShape = new HermesServerAdapter({
      request: vi.fn(async () => ({
        sessions: [
          {
            id: "stored-2",
            resolved_id: "stored-2",
            title: "aos-invite:guest_ref",
            preview: "Hello",
            message_count: 1,
            // A Session the dashboard made, as Hermes' gateway adopted it.
            source: "desktop",
          },
        ],
      })),
    })
    await expect(
      nativeListShape.resolveInvitedSession("researcher", "guest_ref")
    ).resolves.toEqual({ providerSessionId: "stored-2", created: false })

    const ambiguous = new HermesServerAdapter({
      request: vi.fn(async () => ({
        sessions: [
          { id: "one", profile: "researcher", title: "aos-invite:guest_ref" },
          { id: "two", profile: "researcher", title: "aos-invite:guest_ref" },
        ],
      })),
    })
    await expect(
      ambiguous.resolveInvitedSession("researcher", "guest_ref")
    ).rejects.toBeInstanceOf(HermesSessionConflictError)
  })

  it("fails closed when Hermes does not return the exact invited profile and title", async () => {
    const wrongProfile = new HermesServerAdapter({
      request: vi.fn(async () => ({
        sessions: [
          {
            id: "stored-1",
            profile: "other",
            title: "aos-invite:guest_ref",
          },
        ],
      })),
    })
    await expect(
      wrongProfile.resolveInvitedSession("researcher", "guest_ref")
    ).rejects.toBeInstanceOf(HermesUnavailableError)

    const wrongTitle = new HermesServerAdapter({
      request: vi.fn(async () => ({
        sessions: [
          {
            id: "stored-1",
            profile: "researcher",
            title: "aos-invite:other_ref",
          },
        ],
      })),
    })
    await expect(
      wrongTitle.resolveInvitedSession("researcher", "guest_ref")
    ).rejects.toBeInstanceOf(HermesUnavailableError)
  })

  /** An adapter whose dashboard has no row for any Session yet. */
  const unstoredAdapter = (resume: Record<string, unknown>) => {
    const router = rpcRouter({ "session.resume": async () => resume })
    const http = vi.fn<
      (path: string, init?: { method?: string }) => Promise<unknown>
    >(async () => {
      throw new HermesHttpError(404)
    })
    const adapter = new HermesServerAdapter({ ...router, http })
    return { adapter, router, http }
  }

  it.each([
    [
      "untitled and idle, as no message reached it",
      gatewaySession("stored/1"),
      {
        // No turn named it or ran in it.
        id: "stored/1",
        agentId: "researcher",
        archived: false,
        status: "idle",
      },
    ],
    // A resume proves only that no message reached the Session.
    [
      "not found once it holds messages",
      gatewaySession("stored/1", { message_count: 2 }),
      undefined,
    ],
  ] as const)(
    "reads a Session the dashboard holds no row of from a resume, %s",
    async (_case, resume, session) => {
      const { adapter, router } = unstoredAdapter(resume)

      const read = adapter.getSession("researcher", "stored/1")

      if (session) await expect(read).resolves.toEqual(session)
      else await expect(read).rejects.toBeInstanceOf(HermesSessionNotFoundError)
      // Not lazy: Hermes' gateway refuses a lazy resume.
      expect(router.calls("session.resume")[0]?.params).toEqual({
        session_id: "stored/1",
        profile: "researcher",
        omit_messages: true,
      })
    }
  )

  it("lets go of what waited in a Session once it is deleted", async () => {
    const router = rpcRouter({
      "session.resume": async () =>
        gatewaySession("stored", {
          pending: [{ admission_id: "a1", text: "Later", status: "queued" }],
        }),
    })
    const adapter = new HermesServerAdapter({
      ...router,
      http: async (path: string) =>
        path.includes("/mutation-snapshot?")
          ? { exists: true, runtime_revision: 0, runtime_generation: 0 }
          : { id: "stored", profile: "researcher", title: "Owned" },
    })
    const scope = researcherScope("stored")
    const waiting = () => {
      const seen: string[][] = []
      adapter.turns.queue!.watch(scope, (list) =>
        seen.push(list.map(({ id }) => id))
      )()
      return seen
    }

    await adapter.native.resume(scope)
    expect(waiting()).toEqual([["a1"]])
    await adapter.deleteSession("researcher", "stored")
    expect(waiting()).toEqual([[]])
  })

  it("finds a Session Hermes holds no record of gone when it is deleted, writing nothing", async () => {
    const router = rpcRouter({
      "session.resume": async () => {
        throw gatewayRefusal("not_found")
      },
    })
    const http = vi.fn<
      (path: string, init?: { method?: string }) => Promise<unknown>
    >(async () => {
      throw new HermesHttpError(404)
    })
    const adapter = new HermesServerAdapter({ ...router, http })

    const failure = await adapter
      .deleteSession("researcher", "stored/1")
      .catch((cause: unknown) => cause)

    expect(adapter.publicError(failure)?.kind).toBe("gone")
    expect(http.mock.calls.flatMap(([, init]) => init?.method ?? [])).toEqual(
      []
    )
  })

  it("returns empty Todos for a Session Hermes holds unused and the dashboard holds no row of", async () => {
    const { adapter } = unstoredAdapter(gatewaySession("stored/1"))

    await expect(adapter.todos("researcher", "stored/1")).resolves.toEqual([])
  })

  it("distinguishes missing and conflicting stored Session operations from outages", async () => {
    // Hermes' gateway refuses a resume of a Session it holds no record of as
    // `not_found`.
    const unknown = new HermesServerAdapter({
      request: vi.fn(async () => {
        throw gatewayRefusal("not_found")
      }),
      http: vi.fn(async () => {
        throw new HermesHttpError(404)
      }),
    })
    await expect(
      unknown.getSession("researcher", "missing")
    ).rejects.toBeInstanceOf(HermesSessionNotFoundError)
    await expect(
      unknown.updateSession("researcher", "missing", { title: "Renamed" })
    ).rejects.toBeInstanceOf(HermesSessionNotFoundError)

    const conflict = new HermesServerAdapter({
      request: vi.fn(),
      http: vi
        .fn()
        .mockResolvedValueOnce({
          id: "stored",
          profile: "researcher",
          title: "Owned",
        })
        .mockRejectedValueOnce(new HermesHttpError(409)),
    })
    await expect(
      conflict.updateSession("researcher", "stored", {
        archived: true,
      })
    ).rejects.toBeInstanceOf(HermesSessionConflictError)
  })

  // A delegated child is its parent's, as no list shows it.
  it("refuses a delegated child's Session named by id before any native mutation", async () => {
    const http = vi.fn<
      (path: string, init?: { method?: string }) => Promise<unknown>
    >(async () => ({
      id: "child",
      profile: "researcher",
      title: "Review the notes",
      source: "subagent",
    }))
    const adapter = new HermesServerAdapter({ request: vi.fn(), http })

    for (const refused of [
      adapter.getSession("researcher", "child"),
      adapter.updateSession("researcher", "child", { title: "Renamed" }),
      adapter.deleteSession("researcher", "child"),
    ])
      await expect(refused).rejects.toBeInstanceOf(HermesSessionNotFoundError)
    // Each call read the row alone; nothing was written.
    expect(http.mock.calls.flatMap(([, init]) => init?.method ?? [])).toEqual(
      []
    )
  })

  it("maps malformed native Session pages to temporary unavailability", async () => {
    const malformedCatalog = new HermesServerAdapter({
      request: vi.fn(),
      http: vi.fn(async () => ({
        sessions: [{ id: "stored", profile: "researcher" }],
        total: 1.5,
      })),
    })
    await expect(
      malformedCatalog.listSessions("researcher", 50, 0)
    ).rejects.toBeInstanceOf(HermesUnavailableError)

    const removedDuringHistory = new HermesServerAdapter({
      // Removed: Hermes holds no record of it either.
      request: vi.fn(async () => {
        throw gatewayRefusal("not_found")
      }),
      http: vi
        .fn()
        .mockResolvedValueOnce({
          id: "stored",
          profile: "researcher",
          title: "Owned",
        })
        .mockRejectedValueOnce(new HermesHttpError(404)),
    })
    await expect(
      removedDuringHistory.history("researcher", "stored", 200, 0)
    ).rejects.toBeInstanceOf(HermesSessionNotFoundError)
  })

  it("uses the bounded native recent catalog and exposes only stable stored identities", async () => {
    const http = vi.fn(async (path: string) => {
      expect(path).toBe(
        "/api/sessions?profile=researcher&limit=50&offset=0&order=recent&archived=include&exclude_sources=cron%2Ctool%2Ckanban%2Coneshot"
      )
      return {
        sessions: [
          {
            id: "stored/1",
            profile: "researcher",
            title: "One",
            started_at: 0.5,
            last_active: 1,
            is_active: true,
            session_id: "live-secret",
          },
        ],
        total: 1,
      }
    })
    const adapter = new HermesServerAdapter({ request: vi.fn(), http })
    await expect(adapter.listSessions("researcher", 50, 0)).resolves.toEqual({
      sessions: [
        {
          id: "stored/1",
          agentId: "researcher",
          title: "One",
          archived: false,
          createdAt: "1970-01-01T00:00:00.500Z",
          updatedAt: "1970-01-01T00:00:01.000Z",
          // `is_active` is Hermes' five-minute recency window, not a live turn.
          status: "idle",
        },
      ],
      total: 1,
      limit: 50,
      offset: 0,
    })
  })

  it("reads a Session's creation time from its detail row", async () => {
    const adapter = new HermesServerAdapter({
      request: vi.fn(),
      http: vi.fn(async () => ({
        id: "stored/1",
        profile: "researcher",
        title: "One",
        started_at: 1_700_000_000,
        last_active: 1_700_000_100,
      })),
    })

    await expect(
      adapter.getSession("researcher", "stored/1")
    ).resolves.toMatchObject({ createdAt: "2023-11-14T22:13:20.000Z" })
  })

  it("reads a recently active Session as settled, not running", async () => {
    const row = {
      id: "stored/1",
      profile: "researcher",
      title: "One",
      last_active: 1,
      is_active: true,
    }
    const adapter = new HermesServerAdapter({
      request: vi.fn(),
      http: vi.fn(async (path: string) =>
        path.startsWith("/api/sessions?") ? { sessions: [row], total: 1 } : row
      ),
    })

    const page = await adapter.listSessions("researcher", 50, 0)
    expect(page.sessions.map((session) => session.status)).toEqual(["idle"])
    await expect(
      adapter.getSession("researcher", "stored/1")
    ).resolves.toMatchObject({ status: "idle" })
  })

  it("projects the native derived read state and pin per catalog row and omits each when absent", async () => {
    const adapter = new HermesServerAdapter({
      request: vi.fn(),
      http: vi.fn(async () => ({
        sessions: [
          {
            id: "stored/1",
            profile: "researcher",
            title: "One",
            unread: true,
            pinned: true,
          },
          {
            id: "stored/2",
            profile: "researcher",
            title: "Two",
            unread: false,
            pinned: false,
          },
          { id: "stored/3", profile: "researcher", title: "Three" },
        ],
        total: 3,
      })),
    })

    const page = await adapter.listSessions("researcher", 50, 0)

    expect(page.sessions.map((entry) => entry.unread)).toEqual([
      true,
      false,
      undefined,
    ])
    expect(page.sessions.map((entry) => entry.pinned)).toEqual([
      true,
      false,
      undefined,
    ])
    expect(Object.keys(page.sessions[2])).not.toContain("unread")
    expect(Object.keys(page.sessions[2])).not.toContain("pinned")
  })

  it("projects the native source as platform and omits platform when source is absent or unrecognised", async () => {
    const adapter = new HermesServerAdapter({
      request: vi.fn(),
      http: vi.fn(async () => ({
        sessions: [
          {
            id: "stored/1",
            profile: "researcher",
            title: "WhatsApp Cloud",
            source: "whatsapp_cloud",
          },
          {
            id: "stored/2",
            profile: "researcher",
            title: "Slack",
            source: "slack",
          },
          {
            id: "stored/3",
            profile: "researcher",
            title: "AOS native",
            source: "aos-ui",
          },
          { id: "stored/4", profile: "researcher", title: "No source" },
        ],
        total: 4,
      })),
    })

    const page = await adapter.listSessions("researcher", 50, 0)

    expect(page.sessions[0].platform).toBe("whatsapp")
    expect(page.sessions[1].platform).toBe("slack")
    expect(Object.keys(page.sessions[2])).not.toContain("platform")
    expect(Object.keys(page.sessions[3])).not.toContain("platform")
  })

  it("lists a profile's other Sessions past a malformed row, and fails only when no row can be read", async () => {
    const good = (id: string) => ({ id, profile: "researcher", last_active: 1 })
    let rows: unknown[] = [
      good("one"),
      good("two"),
      { ...good("bad-flag"), unread: 1 },
      { ...good("bad-title"), title: "t".repeat(4_097) },
      // Past what a date can hold: projecting it throws.
      { ...good("bad-time"), last_active: 1e16 },
      { ...good("bad-owner"), profile: "someone-else" },
      good("three"),
    ]
    const http = vi.fn(async (path: string) => {
      const query = new URL(path, "http://native.test").searchParams
      const offset = Number(query.get("offset"))
      const limit = Number(query.get("limit"))
      return {
        sessions: rows.slice(offset, offset + limit),
        total: rows.length,
      }
    })
    const logs = captureLogs()
    const adapter = new HermesServerAdapter(
      { request: vi.fn(), http },
      { log: logs.logger }
    )

    // The second page is all bad rows: only the whole read keeping nothing is
    // a failure, and a run of bad rows costs a page, never a call per row.
    const page = await adapter.listSessions("researcher", 3, 0)

    expect(page.sessions.map(({ id }) => id)).toEqual(["one", "two", "three"])
    expect(http).toHaveBeenCalledTimes(3)
    expect(
      logs.records().map(({ message, fields }) => [message, fields])
    ).toEqual(
      ["bad-flag", "bad-title", "bad-time", "bad-owner"].map((sessionId) => [
        "hermes.session.skipped",
        { profile: "researcher", sessionId },
      ])
    )

    rows = [{ ...good("bad-pin"), pinned: 1 }]
    await expect(
      adapter.listSessions("researcher", 50, 0)
    ).rejects.toBeInstanceOf(HermesUnavailableError)
  })

  describe("Sessions nothing used", () => {
    /**
     * A row as Hermes' gateway lists a Session it stored at create and no
     * message reached; another client left this one by default.
     */
    const emptyRow = (id: string, fields: Record<string, unknown> = {}) => ({
      id,
      profile: "researcher",
      title: "",
      source: "gui",
      created_source: "desktop",
      message_count: 0,
      preview: "",
      pinned: false,
      archived: false,
      started_at: 100,
      ended_at: null,
      last_active: 100,
      ...fields,
    })
    /** Hermes answering its list and its search with `rows`. */
    const listing = (rows: () => readonly unknown[]) =>
      vi.fn(async (path: string) =>
        path.startsWith("/api/sessions/search?")
          ? { results: rows() }
          : { sessions: rows(), total: rows().length }
      )

    it.each([
      ["leaves out a row nothing used", {}, false],
      ["keeps an empty row its operator titled", { title: "Notes" }, true],
      ["keeps an empty invited row", { title: "aos-invite:guest_ref" }, true],
      ["keeps an empty pinned row", { pinned: true }, true],
      ["keeps an empty archived row", { archived: true }, true],
      ["keeps a row holding messages", { message_count: 3 }, true],
      [
        "keeps a row carrying no message count",
        { message_count: undefined },
        true,
      ],
      // Hermes counts only the rows a chat still holds.
      ["keeps an empty row a rewind emptied", { rewind_count: 1 }, true],
      [
        "keeps a compacted chat's row",
        { continuation_kind: "compression", _lineage_root_id: "root" },
        true,
      ],
      ["keeps an empty row its first prompt names", { preview: "Hi" }, true],
    ] as const)(
      "%s from the list and the search",
      async (_case, fields, kept) => {
        const http = listing(() => [emptyRow("empty", fields)])
        const adapter = new HermesServerAdapter({ request: vi.fn(), http })

        const listed = await adapter.listSessions("researcher", 50, 0)
        const found = await adapter.searchSessions("researcher", "notes")

        for (const page of [listed, found])
          expect(page.sessions.map(({ id }) => id)).toEqual(
            kept ? ["empty"] : []
          )
      }
    )

    it("keeps an empty row this gateway holds, an admission pending in it", async () => {
      const router = rpcRouter({
        "session.resume": async () =>
          gatewaySession("held", {
            pending: [{ admission_id: "admission-1", status: "queued" }],
          }),
      })
      const http = listing(() => [emptyRow("held")])
      const adapter = new HermesServerAdapter({ ...router, http })
      await adapter.native.resume(researcherScope("held"))

      const listed = await adapter.listSessions("researcher", 50, 0)
      const found = await adapter.searchSessions("researcher", "notes")

      for (const page of [listed, found]) {
        expect(page.sessions.map(({ id }) => id)).toEqual(["held"])
        // No message reached it: dated by nothing, as its detail read reads.
        expect(page.sessions[0]).not.toHaveProperty("createdAt")
        expect(page.sessions[0]).not.toHaveProperty("updatedAt")
      }
    })

    it("reads past a page holding only rows it leaves out", async () => {
      const used = { id: "used", profile: "researcher", last_active: 50 }
      const rows = [emptyRow("empty"), used]
      const http = vi.fn(async (path: string) => {
        const query = new URL(path, "http://native.test").searchParams
        const offset = Number(query.get("offset"))
        return {
          sessions: rows.slice(offset, offset + Number(query.get("limit"))),
          total: rows.length,
        }
      })
      const adapter = new HermesServerAdapter({ request: vi.fn(), http })

      await expect(adapter.listSessions("researcher", 1, 0)).resolves.toEqual(
        expect.objectContaining({
          sessions: [expect.objectContaining({ id: "used" })],
          total: 1,
        })
      )
      expect(http).toHaveBeenCalledTimes(2)
    })

    /**
     * Leftovers as a list reads them, each last active ten minutes ago, and
     * Hermes answering each one's resume from `resumes`; the dashboard
     * deletes a Session on its fenced delete, refused as `deleteStatus`
     * answers.
     */
    function leftovers(
      rows: readonly unknown[],
      resumes: Readonly<Record<string, () => Promise<unknown>>>,
      deleteStatus: () => number = () => 200
    ) {
      const router = rpcRouter({
        "session.resume": (params) => resumes[String(params.session_id)]!(),
      })
      const http = vi.fn(
        async (path: string, init?: { method?: string }): Promise<unknown> => {
          if (path.startsWith("/api/sessions?"))
            return { sessions: rows, total: rows.length }
          if (path.includes("/mutation-snapshot?"))
            return { exists: true, runtime_revision: 0, runtime_generation: 0 }
          if (init?.method === "DELETE") {
            const status = deleteStatus()
            if (status !== 200) throw new HermesHttpError(status)
            return { ok: true }
          }
          throw new Error(`unexpected ${path}`)
        }
      )
      const logs = captureLogs()
      const adapter = new HermesServerAdapter(
        { ...router, http },
        { sessionIdleMs: 300_000, log: logs.logger }
      )
      const deleted = () =>
        http.mock.calls.flatMap(([path, init]) =>
          init?.method === "DELETE" ? [path.split("?")[0]] : []
        )
      const resumed = () =>
        router.calls("session.resume").map(({ params }) => params.session_id)
      return { adapter, router, logs, deleted, resumed }
    }
    /** This gateway's own create, as Hermes resumes it. */
    const own =
      (id: string, fields: Record<string, unknown> = {}) =>
      () =>
        Promise.resolve(
          gatewaySession(id, {
            info: { source: "acp", client: { name: "harness-gw" } },
            ...fields,
          })
        )

    it("deletes a Session this gateway left unused for a whole idle window, and nothing it must keep", async () => {
      const clock = useFakeClock()
      const old = Date.now() / 1000 - 600
      const acp = (id: string, fields: Record<string, unknown> = {}) =>
        emptyRow(id, {
          source: "local",
          created_source: "acp",
          started_at: old,
          last_active: old,
          ...fields,
        })
      const { adapter, router, deleted, resumed, logs } = leftovers(
        [
          acp("left"),
          acp("titled", { title: "Notes" }),
          acp("invited", { title: "aos-invite:guest_ref" }),
          acp("pinned", { pinned: true }),
          acp("archived", { archived: true }),
          acp("messages", { message_count: 2 }),
          acp("uncounted", { message_count: undefined }),
          acp("recent", { last_active: Date.now() / 1000 - 60 }),
          emptyRow("desktop", { started_at: old, last_active: old }),
          acp("pending"),
          acp("running"),
          // Hermes' own editor threads are `acp` too, and name no client.
          acp("editor"),
          acp("attached"),
        ],
        {
          left: own("left"),
          pending: own("pending", {
            pending: [{ admission_id: "admission-1", status: "queued" }],
          }),
          running: own("running", { running: true }),
          editor: () => Promise.resolve(gatewaySession("editor")),
          attached: own("attached"),
        }
      )
      await adapter.native.resume(researcherScope("attached"))

      await adapter.listSessions("researcher", 50, 0)
      await clock.advance(0)

      expect(deleted()).toEqual(["/api/sessions/left"])
      // Each deletion leaves one trace, naming only whose Session it was.
      expect(
        logs
          .records()
          .filter(({ message }) => message === "hermes.session.swept")
      ).toEqual([
        {
          level: "info",
          message: "hermes.session.swept",
          fields: { profile: "researcher", sessionId: "left" },
        },
      ])
      expect(resumed()).toEqual([
        "attached",
        "left",
        "pending",
        "running",
        "editor",
      ])
      // The viewer each kept one's resume opened is released again.
      expect(
        router.calls("session.detach").map(({ params }) => params.session_id)
      ).toEqual(["pending", "running", "editor"])
    })

    it("leaves a Session someone is on, however long unused, and tells whoever joins one mid-delete that it is gone", async () => {
      const clock = useFakeClock()
      const old = Date.now() / 1000 - 600
      const unused = (id: string) =>
        emptyRow(id, {
          source: "local",
          created_source: "acp",
          started_at: old,
          last_active: old,
        })
      let joinMidDelete = () => {}
      const { adapter, deleted, resumed, logs } = leftovers(
        [unused("open"), unused("left")],
        { open: own("open"), left: own("left") },
        () => {
          joinMidDelete()
          return 200
        }
      )
      const { sessions, close } = coordinatedRuntime(
        "hermes",
        { runtime: adapter, close: async () => {} },
        {
          activeExecutions: 8,
          guestActiveExecutions: 8,
          operatorEventPeers: 8,
          subscriberEvents: 32,
          subscriberBytes: 256 * 1024,
        },
        logs.logger
      )
      onTestFinished(() => close())
      const openGone = vi.fn()
      const leftGone = vi.fn()
      sessions.hold(researcherScope("open"))
      sessions.subscribeReadings(researcherScope("open"), "member-1", {
        gone: openGone,
      })
      joinMidDelete = () => {
        sessions.hold(researcherScope("left"))
        sessions.subscribeReadings(researcherScope("left"), "member-2", {
          gone: leftGone,
        })
      }

      await adapter.listSessions("researcher", 50, 0)
      await clock.advance(0)

      expect(resumed()).toEqual(["left"])
      expect(deleted()).toEqual(["/api/sessions/left"])
      expect(openGone).not.toHaveBeenCalled()
      expect(leftGone).toHaveBeenCalledTimes(1)
    })

    it("sweeps an Agent once per idle window, never holding the list's answer, and tries a refused delete again next window", async () => {
      const clock = useFakeClock()
      const old = Date.now() / 1000 - 600
      let release = () => {}
      const held = new Promise<void>((resolve) => {
        release = resolve
      })
      let status = 409
      const { adapter, deleted, resumed, logs } = leftovers(
        [
          emptyRow("left", {
            source: "local",
            created_source: "acp",
            started_at: old,
            last_active: old,
          }),
        ],
        { left: () => held.then(own("left")) },
        () => status
      )

      await expect(
        adapter.listSessions("researcher", 50, 0)
      ).resolves.toMatchObject({ sessions: [] })
      release()
      await clock.advance(0)
      await adapter.listSessions("researcher", 50, 0)
      await clock.advance(0)

      expect(resumed()).toEqual(["left"])
      expect(deleted()).toEqual(["/api/sessions/left"])
      expect(logs.records()).toContainEqual({
        level: "debug",
        message: "hermes.session.sweep_skipped",
        fields: {
          profile: "researcher",
          sessionId: "left",
          reason: "HermesSessionConflictError",
        },
      })

      status = 200
      await clock.advance(300_000)
      await adapter.listSessions("researcher", 50, 0)
      await clock.advance(0)

      expect(resumed()).toEqual(["left", "left"])
      expect(deleted()).toEqual(["/api/sessions/left", "/api/sessions/left"])
    })
  })

  it("reads the stored flags the Session detail read reports as integers", async () => {
    const adapter = new HermesServerAdapter({
      request: vi.fn(),
      http: vi.fn(async () => ({
        id: "stored/1",
        profile: "researcher",
        title: "One",
        archived: 1,
        pinned: 1,
      })),
    })

    await expect(adapter.getSession("researcher", "stored/1")).resolves.toEqual(
      {
        id: "stored/1",
        agentId: "researcher",
        title: "One",
        archived: true,
        pinned: true,
        status: "idle",
      }
    )
  })

  it("omits read state from the Session detail read that cannot derive it", async () => {
    const adapter = new HermesServerAdapter({
      request: vi.fn(),
      http: vi.fn(async () => ({
        id: "stored/1",
        profile: "researcher",
        title: "One",
        unread: true,
      })),
    })

    const session = await adapter.getSession("researcher", "stored/1")

    expect(Object.keys(session)).not.toContain("unread")
  })

  it.each([{ unread: false }, { unread: true }, { pinned: true }])(
    "writes %o to a Session with the exact native profile-scoped patch body",
    async (patch) => {
      const http = vi.fn(async (path: string) => {
        if (path.startsWith("/api/sessions/stored%2F1?"))
          return { id: "stored/1", profile: "researcher", title: "One" }
        if (path.startsWith("/api/sessions/stored%2F1/mutation-snapshot?"))
          return { exists: true, runtime_revision: 4, runtime_generation: 2 }
        throw new Error(`unexpected ${path}`)
      })
      const adapter = new HermesServerAdapter({ request: vi.fn(), http })

      await adapter.updateSession("researcher", "stored/1", patch)

      expect(http).toHaveBeenLastCalledWith(
        "/api/sessions/stored%2F1?profile=researcher",
        {
          method: "PATCH",
          body: {
            ...patch,
            profile: "researcher",
            request_id: expect.any(String),
            expected_revision: 4,
            expected_generation: 2,
          },
        }
      )
    }
  )

  describe("a Session whose REST write Hermes refuses", () => {
    // Hermes holds the row but takes no fenced write under the label it was
    // created with, as for every Session created as `aos-ui`.
    function refusing() {
      const router = rpcRouter()
      const http = vi.fn(async (path: string, init?: { method?: string }) => {
        if (init?.method) throw new HermesHttpError(404)
        if (path.startsWith("/api/sessions/stored/mutation-snapshot?"))
          return { exists: true, runtime_revision: 0, runtime_generation: 0 }
        if (path.startsWith("/api/sessions/stored?"))
          return { id: "stored", profile: "researcher", title: "Owned" }
        throw new Error(`unexpected ${path}`)
      })
      return { router, adapter: new HermesServerAdapter({ ...router, http }) }
    }
    // Hermes' gateway has no socket rename, archive or delete, and no other
    // route for a pin or read state: a refused write stays refused.
    it.each([
      [
        "a rename",
        (adapter: HermesServerAdapter) =>
          adapter.updateSession("researcher", "stored", { title: "Renamed" }),
      ],
      [
        "an archive",
        (adapter: HermesServerAdapter) =>
          adapter.updateSession("researcher", "stored", { archived: true }),
      ],
      [
        "a pin",
        (adapter: HermesServerAdapter) =>
          adapter.updateSession("researcher", "stored", { pinned: true }),
      ],
      [
        "read state",
        (adapter: HermesServerAdapter) =>
          adapter.updateSession("researcher", "stored", { unread: true }),
      ],
      [
        "a delete",
        (adapter: HermesServerAdapter) =>
          adapter.deleteSession("researcher", "stored"),
      ],
    ] as const)(
      "refuses %s as a change Hermes cannot store",
      async (_case, write) => {
        const { router, adapter } = refusing()

        const failure = await write(adapter).catch((cause: unknown) => cause)

        expect(adapter.publicError(failure)?.kind).toBe("unsupported")
        expect(router.calls("session.mutate")).toEqual([])
      }
    )
  })

  it("declares the native pin and read state available, and read state temporarily unavailable during an outage", async () => {
    const ready = new HermesServerAdapter({
      request: vi.fn(async () => ({ profiles: [profile()] })),
    })
    const { capabilities } = await ready.runtimeInfo()
    expect(capabilities.sessionPin).toEqual({ status: "available" })
    expect(capabilities.sessionReadState).toEqual({ status: "available" })

    const offline = new HermesServerAdapter({
      request: vi.fn(async () => {
        throw new Error("Hermes request failed")
      }),
    })
    expect((await offline.runtimeInfo()).capabilities.sessionReadState).toEqual(
      {
        status: "unavailable",
        reason: "temporarily-unavailable",
      }
    )
  })

  it("wakes catalog observers only on the native sessions.changed broadcast", async () => {
    const observers = new Set<(event: unknown) => void>()
    const deliver = (event: unknown) => {
      for (const observer of [...observers]) observer(event)
    }
    const listener = vi.fn()
    const adapter = new HermesServerAdapter({
      request: vi.fn(),
      subscribeEvents: vi.fn((next: (event: unknown) => void) => {
        observers.add(next)
        return () => observers.delete(next)
      }),
    })

    const unsubscribe = await adapter.subscribeCatalogChanges!(listener)
    deliver({
      type: "message",
      session_id: "live-session",
      payload: { text: "unrelated" },
    })
    expect(listener).not.toHaveBeenCalled()

    deliver({ type: "sessions.changed", session_id: "", payload: {} })
    expect(listener).toHaveBeenCalledOnce()

    unsubscribe()
    deliver({ type: "sessions.changed", session_id: "", payload: {} })
    expect(listener).toHaveBeenCalledOnce()

    // A transport that cannot subscribe offers no feed for the catalog to dial.
    expect(
      new HermesServerAdapter({ request: vi.fn() }).subscribeCatalogChanges
    ).toBeUndefined()
  })

  it("lists a repeated stored Session ID once and projects owned compacted chronological history", async () => {
    const http = vi.fn(async (path: string) => {
      if (path.startsWith("/api/sessions?profile=researcher"))
        return {
          sessions: [
            { id: "same", profile: "researcher" },
            { id: "same", profile: "researcher" },
          ],
        }
      if (path.startsWith("/api/sessions/stored?"))
        return { id: "stored", profile: "researcher", title: "Owned" }
      return {
        session_id: "stored",
        messages: [
          { id: "user-1", role: "user", content: "first", timestamp: 1 },
          {
            id: "assistant-1",
            role: "assistant",
            reasoning: "thinking",
            content: "second",
            timestamp: 2,
          },
        ],
        pagination: { limit: 200, offset: 0, returned: 2, total: 2 },
      }
    })
    const adapter = new HermesServerAdapter({ request: vi.fn(), http })
    expect(
      (await adapter.listSessions("researcher", 50, 0)).sessions.map(
        ({ id }) => id
      )
    ).toEqual(["same"])
    await expect(
      adapter.history("researcher", "stored", 200, 0)
    ).resolves.toEqual({
      sessionId: "stored",
      messages: [
        {
          id: "user-1",
          role: "user",
          content: [{ type: "text", text: "first" }],
          createdAt: "1970-01-01T00:00:01.000Z",
        },
        {
          id: "user-1-1-thought",
          role: "assistant",
          content: [{ type: "reasoning", text: "thinking" }],
          createdAt: "1970-01-01T00:00:02.000Z",
        },
        {
          id: "user-1-1",
          role: "assistant",
          content: [{ type: "text", text: "second" }],
          createdAt: "1970-01-01T00:00:02.000Z",
          completedAt: "1970-01-01T00:00:02.000Z",
        },
      ],
      total: 2,
      limit: 200,
      offset: 0,
      nextOffset: 2,
    })
    expect(http.mock.calls.slice(1).map(([path]) => path)).toEqual([
      "/api/sessions/stored?profile=researcher",
      "/api/sessions/stored/messages?profile=researcher&limit=200&offset=0&order=latest&include_compacted=true",
    ])
  })

  describe("native history pagination", () => {
    const messages = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        id: `message-${index}`,
        role: "user",
        content: `message ${index}`,
        timestamp: index + 1,
      }))

    const adapterFor = (page: Record<string, unknown>) =>
      new HermesServerAdapter({
        request: vi.fn(),
        http: vi.fn(async (path: string) =>
          path.startsWith("/api/sessions/stored?")
            ? { id: "stored", profile: "researcher" }
            : { session_id: "stored", ...page }
        ),
      })

    it("loads the newest native rows for the initial conversation page", async () => {
      const http = vi.fn(async (path: string) => {
        if (path.startsWith("/api/sessions/stored?"))
          return { id: "stored", profile: "researcher" }
        const order = new URL(`http://hermes${path}`).searchParams.get("order")
        const page =
          order === "latest"
            ? [
                {
                  id: "user-new",
                  role: "user",
                  content: "new question",
                  timestamp: 3,
                },
                {
                  id: "assistant-new",
                  role: "assistant",
                  content: "new answer",
                  timestamp: 4,
                },
              ]
            : [
                {
                  id: "user-old",
                  role: "user",
                  content: "old question",
                  timestamp: 1,
                },
                {
                  id: "assistant-old",
                  role: "assistant",
                  content: "old answer",
                  timestamp: 2,
                },
              ]
        return {
          session_id: "stored",
          messages: page,
          pagination: { limit: 2, offset: 0, order, returned: 2, total: 4 },
        }
      })
      const adapter = new HermesServerAdapter({ request: vi.fn(), http })

      const history = await adapter.history("researcher", "stored", 2, 0)

      expect(history.messages.map(({ id }) => id)).toEqual([
        "user-new",
        "user-new-1",
      ])
    })

    it.each([
      {
        name: "preserves a known native total",
        limit: 2,
        offset: 2,
        page: {
          messages: messages(2),
          pagination: { limit: 2, offset: 2, returned: 2, total: 10 },
        },
        total: 10,
        nextOffset: 4,
      },
      {
        name: "continues after a full page without a total",
        limit: 2,
        offset: 0,
        page: {
          messages: messages(2),
          pagination: { limit: 2, offset: 0, returned: 2 },
        },
        total: 3,
        nextOffset: 2,
      },
      {
        name: "stops after a short page without a total",
        limit: 2,
        offset: 2,
        page: {
          messages: messages(1),
          pagination: { limit: 2, offset: 2, returned: 1 },
        },
        total: 3,
        nextOffset: 3,
      },
      {
        name: "stops after an empty exact-boundary page",
        limit: 2,
        offset: 2,
        page: {
          messages: [],
          pagination: { limit: 2, offset: 2, returned: 0 },
        },
        total: 2,
        nextOffset: 2,
      },
      {
        name: "supports a legacy page at a nonzero offset",
        limit: 2,
        offset: 5,
        page: { messages: messages(1) },
        total: 6,
        nextOffset: 6,
      },
    ])("$name", async ({ limit, offset, page, total, nextOffset }) => {
      await expect(
        adapterFor(page).history("researcher", "stored", limit, offset)
      ).resolves.toMatchObject({ total, nextOffset, limit, offset })
    })

    it.each([
      ["zero limit", { limit: 0, offset: 0, returned: 0 }, 2, 0, 0],
      ["fractional limit", { limit: 1.5, offset: 0, returned: 0 }, 2, 0, 0],
      ["oversized limit", { limit: 3, offset: 0, returned: 0 }, 2, 0, 0],
      ["mismatched offset", { limit: 2, offset: 1, returned: 0 }, 2, 0, 0],
      ["negative returned", { limit: 2, offset: 0, returned: -1 }, 2, 0, 0],
      ["fractional returned", { limit: 2, offset: 0, returned: 0.5 }, 2, 0, 0],
      ["returned above limit", { limit: 2, offset: 0, returned: 3 }, 2, 0, 0],
      [
        "returned/message mismatch",
        { limit: 2, offset: 0, returned: 1 },
        2,
        0,
        0,
      ],
      [
        "negative total",
        { limit: 2, offset: 0, returned: 0, total: -1 },
        2,
        0,
        0,
      ],
      [
        "fractional total",
        { limit: 2, offset: 0, returned: 0, total: 0.5 },
        2,
        0,
        0,
      ],
      [
        "unsafe total",
        {
          limit: 2,
          offset: 0,
          returned: 0,
          total: Number.MAX_SAFE_INTEGER + 1,
        },
        2,
        0,
        0,
      ],
      [
        "total behind page",
        { limit: 2, offset: 2, returned: 1, total: 2 },
        2,
        2,
        1,
      ],
      [
        "unsafe next offset",
        {
          limit: 2,
          offset: Number.MAX_SAFE_INTEGER,
          returned: 1,
        },
        2,
        Number.MAX_SAFE_INTEGER,
        1,
      ],
      [
        "unsafe continuation sentinel",
        {
          limit: 1,
          offset: Number.MAX_SAFE_INTEGER - 1,
          returned: 1,
        },
        1,
        Number.MAX_SAFE_INTEGER - 1,
        1,
      ],
    ])("rejects %s", async (_name, pagination, limit, offset, messageCount) => {
      await expect(
        adapterFor({ messages: messages(messageCount), pagination }).history(
          "researcher",
          "stored",
          limit,
          offset
        )
      ).rejects.toBeInstanceOf(HermesUnavailableError)
    })
  })

  describe("native history pages of display chrome", () => {
    const chrome = (index: number) => ({
      id: `chrome-${index}`,
      role: "user",
      display_kind: "model_switch",
      content:
        "[System: The active model for this chat has changed to anthropic/small]",
      timestamp: index + 1,
    })

    /** Serves a distinct native page per requested offset and records the scan. */
    const scanAdapter = (
      limit: number,
      page: (offset: number) => readonly unknown[]
    ) => {
      const offsets: number[] = []
      const http = vi.fn(async (path: string) => {
        if (path.startsWith("/api/sessions/stored?"))
          return { id: "stored", profile: "researcher" }
        const query = new URL(`http://hermes${path}`).searchParams
        const offset = Number(query.get("offset"))
        offsets.push(offset)
        const rows = page(offset)
        return {
          session_id: "stored",
          messages: rows,
          pagination: {
            limit: Number(query.get("limit")),
            offset,
            order: query.get("order"),
            returned: rows.length,
          },
        }
      })
      return {
        adapter: new HermesServerAdapter({ request: vi.fn(), http }),
        offsets,
      }
    }

    it("reads older native pages until the conversation page is filled", async () => {
      const { adapter, offsets } = scanAdapter(2, (offset) => {
        if (offset === 0) return [chrome(0), chrome(1)]
        if (offset === 2)
          return [
            {
              id: "user-old",
              role: "user",
              content: "old question",
              timestamp: 1,
            },
            {
              id: "assistant-old",
              role: "assistant",
              content: "old answer",
              timestamp: 2,
            },
          ]
        return []
      })

      const history = await adapter.history("researcher", "stored", 2, 0)

      expect(history.messages.map(({ id }) => id)).toEqual([
        "user-old",
        "user-old-1",
      ])
      expect(history).toMatchObject({ offset: 0, nextOffset: 4, total: 5 })
      expect(offsets).toEqual([0, 2])
    })

    it("returns a page that mixes chrome with conversation after one fetch", async () => {
      const { adapter, offsets } = scanAdapter(2, (offset) =>
        offset === 0
          ? [
              chrome(0),
              {
                id: "user-new",
                role: "user",
                content: "new question",
                timestamp: 2,
              },
            ]
          : [{ id: "user-old", role: "user", content: "older", timestamp: 1 }]
      )

      const history = await adapter.history("researcher", "stored", 2, 0)

      expect(history.messages.map(({ id }) => id)).toEqual(["user-new"])
      // The chrome row older than the page's turn start is the next page's.
      expect(history).toMatchObject({ nextOffset: 1, total: 3 })
      expect(offsets).toEqual([0])
    })

    it("stops at the scan budget instead of reading an all-chrome store forever", async () => {
      const { adapter, offsets } = scanAdapter(2, (offset) => [
        chrome(offset),
        chrome(offset + 1),
      ])

      const history = await adapter.history("researcher", "stored", 2, 0)

      expect(history.messages).toEqual([])
      expect(offsets.length).toBeGreaterThan(1)
      expect(offsets.length).toBeLessThanOrEqual(33)
      expect(offsets).toEqual(
        Array.from({ length: offsets.length }, (_, index) => index * 2)
      )
      expect(history).toMatchObject({
        nextOffset: offsets.length * 2,
        total: offsets.length * 2 + 1,
      })
    })

    it("reports an exhausted chrome-only history without a further fetch", async () => {
      const { adapter, offsets } = scanAdapter(2, () => [chrome(0)])

      const history = await adapter.history("researcher", "stored", 2, 0)

      expect(history.messages).toEqual([])
      expect(history.nextOffset).toBe(1)
      expect(history.total).toBe(history.nextOffset)
      expect(offsets).toEqual([0])
    })

    it("pairs a tool result with its assistant tool call from an older page", async () => {
      const { adapter, offsets } = scanAdapter(2, (offset) => {
        if (offset === 0)
          return [
            chrome(9),
            {
              role: "tool",
              tool_call_id: "skill-call",
              tool_name: "use_skill",
              content: JSON.stringify({ success: true }),
            },
          ]
        if (offset === 2)
          return [
            chrome(8),
            {
              id: "assistant-skill",
              role: "assistant",
              tool_calls: [
                {
                  id: "skill-call",
                  function: {
                    name: "use_skill",
                    arguments: JSON.stringify({ name: "grilling" }),
                  },
                },
              ],
              timestamp: 1,
            },
          ]
        return []
      })

      const history = await adapter.history("researcher", "stored", 2, 0)

      expect(history.messages).toMatchObject([
        {
          id: "assistant-skill",
          role: "assistant",
          content: [
            {
              type: "tool-call",
              toolCallId: "skill-call",
              toolName: "use_skill",
              result: { success: true },
            },
          ],
        },
      ])
      expect(offsets).toEqual([0, 2])
    })
  })

  describe("turn-aligned history pages", () => {
    const user = (id: string) => ({ id, role: "user", content: id })
    const assistant = (id: string, extra: Record<string, unknown> = {}) => ({
      id,
      role: "assistant",
      content: id,
      ...extra,
    })
    const todoCall = assistant("a-todo", {
      tool_calls: [{ id: "todo-call", function: { name: "todo" } }],
    })
    const todoResult = {
      role: "tool",
      tool_call_id: "todo-call",
      content: JSON.stringify({
        todos: [{ id: "one", content: "Inspect", status: "active" }],
      }),
    }

    /** Serves a chronological transcript the way Hermes' `order=latest` pages it. */
    const transcriptAdapter = (
      store: readonly unknown[],
      request = vi.fn(async (method: string): Promise<unknown> => {
        throw new Error(`unexpected ${method}`)
      }),
      title?: string
    ) => {
      const http = vi.fn(async (path: string) => {
        if (path.startsWith("/api/sessions/stored?"))
          return { id: "stored", profile: "researcher", title, source: "acp" }
        const query = new URL(`http://hermes${path}`).searchParams
        const limit = Number(query.get("limit"))
        const offset = Number(query.get("offset"))
        const end = Math.max(0, store.length - offset)
        const rows = store.slice(Math.max(0, end - limit), end)
        return {
          session_id: "stored",
          messages: rows,
          pagination: {
            limit,
            offset,
            returned: rows.length,
            total: store.length,
          },
        }
      })
      return new HermesServerAdapter({ request, http })
    }

    it("snaps each page to a turn start and re-reads the dropped rows", async () => {
      const adapter = transcriptAdapter([
        user("u1"),
        assistant("a1"),
        user("u2"),
        assistant("a2", {
          tool_calls: [{ id: "call-2", function: { name: "terminal" } }],
        }),
        { role: "tool", tool_call_id: "call-2", content: "ok" },
        assistant("a2b"),
        user("u3"),
        assistant("a3"),
      ])

      const newest = await adapter.history("researcher", "stored", 4, 0)
      const middle = await adapter.history("researcher", "stored", 4, 2)
      const oldest = await adapter.history("researcher", "stored", 4, 6)

      expect(newest.messages.map(({ id }) => id)).toEqual(["u3", "u3-1"])
      expect(newest).toMatchObject({ nextOffset: 2, total: 8 })
      expect(middle.messages.map(({ id }) => id)).toEqual([
        "u2",
        "u2-1",
        "u2-2",
      ])
      expect(middle).toMatchObject({ nextOffset: 6, total: 8 })
      expect(oldest.messages.map(({ id }) => id)).toEqual(["u1", "u1-1"])
      expect(oldest).toMatchObject({ nextOffset: 8, total: 8 })
    })

    it("keeps the rows before the first prompt on a page that reached the start", async () => {
      const adapter = transcriptAdapter([
        assistant("greeting"),
        user("u1"),
        assistant("a1"),
      ])

      const history = await adapter.history("researcher", "stored", 3, 0)

      expect(history.messages.map(({ id }) => id)).toEqual([
        "greeting",
        "u1",
        "u1-1",
      ])
      expect(history).toMatchObject({ nextOffset: 3, total: 3 })
    })

    it("keeps a page whole when one turn is longer than the page", async () => {
      const adapter = transcriptAdapter([
        user("u1"),
        assistant("a1", {
          tool_calls: [{ id: "call-1", function: { name: "terminal" } }],
        }),
        { role: "tool", tool_call_id: "call-1", content: "ok" },
        assistant("a1b"),
        assistant("a1c"),
      ])

      const history = await adapter.history("researcher", "stored", 3, 0)

      expect(history.messages.map(({ id }) => id)).toEqual(["a1b"])
      expect(history).toMatchObject({ nextOffset: 3, total: 5 })
    })

    it("adds no plan and restores no turn on an older page", async () => {
      const request = vi.fn(async (method: string): Promise<unknown> => {
        throw new Error(`unexpected ${method}`)
      })
      const adapter = transcriptAdapter(
        [user("u1"), todoCall, todoResult, user("u2"), user("u3")],
        request
      )

      const history = await adapter.history("researcher", "stored", 4, 1)

      expect(history.messages.map(({ role }) => role)).toEqual([
        "user",
        "assistant",
        "user",
      ])
      expect(request).not.toHaveBeenCalled()
    })

    // A setup's own plan is the setup's: the guest listener forwards the plan.
    it.each([
      ["an invited Session's setup", "aos-invite:guest_ref", false],
      ["any other Session's", "Owned", true],
    ])(
      "shows the plan of a turn under a message that reads as an envelope only outside an invitation: %s",
      async (_case, title, planned) => {
        const envelope = JSON.stringify({
          v: 1,
          type: "aos.guest.first-turn",
          instruction: "Interview the guest.",
        })
        const adapter = transcriptAdapter(
          [
            { id: "e", role: "user", content: envelope },
            todoCall,
            todoResult,
            assistant("ready", { finish_reason: "stop" }),
            user("hello"),
            assistant("welcome", { finish_reason: "stop" }),
          ],
          undefined,
          title
        )

        const history = await adapter.history("researcher", "stored", 50, 0)

        expect(
          history.messages.some(
            (message) =>
              message.role === "activity" && message.activityType === "PLAN"
          )
        ).toBe(planned)
      }
    )

    it("restores the failed turn on the newest page of a long Session", async () => {
      const request = vi.fn(async (method: string): Promise<unknown> => {
        if (method === "session.resume")
          return {
            session_id: "live-secret",
            running: false,
            status: "idle",
            inflight: {
              user: "u3",
              assistant: "partial answer",
              streaming: false,
              status: "error",
              recoverable: true,
              error: "provider failed",
            },
          }
        throw new Error(`unexpected ${method}`)
      })
      const adapter = transcriptAdapter(
        [user("u1"), todoCall, todoResult, assistant("a1"), user("u3")],
        request
      )

      const history = await adapter.history("researcher", "stored", 2, 0)

      expect(history.messages.map(({ role }) => role)).toEqual([
        "user",
        "assistant",
      ])
      expect(history.messages.at(-1)).toMatchObject({
        role: "assistant",
        status: { type: "incomplete", reason: "error" },
      })
      expect(history).toMatchObject({ nextOffset: 1, total: 5 })
    })
  })

  it("projects profile names as Agent IDs and passes `ui_meta.aos` alone through", async () => {
    const request = vi.fn(async () => ({ profiles: [profile()] }))
    const adapter = new HermesServerAdapter({ request } as HermesRpcTransport)

    const catalog = await adapter.listAgents()

    expect(request).toHaveBeenCalledWith("profiles.list", {
      include_sessions: false,
    })
    expect(catalog).toEqual({
      revision: expect.stringMatching(/^profiles:[0-9a-f]{64}$/),
      agents: [
        {
          summary: {
            kind: "ready",
            id: "researcher",
            name: "Researcher",
            description: "Investigates primary sources",
            visibility: "visible",
            _meta: { aos: { role: "agent" } },
          },
          visibility: "visible",
          selectable: true,
          editable: true,
          avatarEditable: true,
          muteEditable: true,
          positionEditable: true,
          descriptionEditable: true,
          displayNameEditable: true,
          archiveEditable: false,
          revision: "hermes-bots:7,aos:0",
        },
      ],
    })
    expect(JSON.stringify(catalog)).not.toContain("canary")
  })

  it("keeps the catalog revision inside the identifier bound for many long profile names", async () => {
    const many = Array.from({ length: 24 }, (_, index) => ({
      ...profile(),
      name: `aos-synthetic-role-with-a-long-name-${index}`,
      display_name: `Role ${index}`,
    }))
    const adapter = new HermesServerAdapter({
      request: vi.fn(async () => ({ profiles: many })),
    })

    const catalog = await adapter.listAgents()

    expect(catalog.agents).toHaveLength(many.length)
    expect(catalog.revision.length).toBeLessThanOrEqual(256)
  })

  it("changes the catalog revision when an Agent's own revision changes", async () => {
    const revisionFor = async (revision: number) => {
      const adapter = new HermesServerAdapter({
        request: vi.fn(async () => ({
          profiles: [profile(false, revision)],
        })),
      })
      return (await adapter.listAgents()).revision
    }

    expect(await revisionFor(7)).toBe(await revisionFor(7))
    expect(await revisionFor(7)).not.toBe(await revisionFor(8))
  })

  it("marks visibility unavailable when Hermes omits the CAS revision map", async () => {
    const adapter = new HermesServerAdapter({
      request: vi.fn(async () => ({ profiles: [profile(false, null)] })),
    })
    const catalog = await adapter.listAgents()
    expect(catalog.agents[0]).toMatchObject({
      editable: false,
      revision: "unavailable",
    })
    expect((await adapter.runtimeInfo()).capabilities.agentVisibility).toEqual({
      status: "unavailable",
      reason: "native-revision-unavailable",
    })
  })

  it("treats a profile never written through the CAS as revision 0 and edits it", async () => {
    // Hermes sends `ui_meta_revisions: {}` for such a profile and compares a
    // write against 0; the row is editable, not provider-managed.
    const untouched = {
      name: "default",
      display_name: "Default",
      ui_meta: { "hermes-bots": { shape: "squircle", color: "#8b5cf6" } },
      ui_meta_revisions: {},
    }
    const request = vi
      .fn()
      .mockResolvedValueOnce({ profiles: [untouched] })
      .mockResolvedValueOnce({ profiles: [untouched] })
      .mockResolvedValueOnce({ applied: { ui_meta: true } })
      .mockResolvedValueOnce({
        profiles: [
          {
            ...untouched,
            ui_meta: {
              "hermes-bots": {
                ...untouched.ui_meta["hermes-bots"],
                hidden: true,
              },
            },
            ui_meta_revisions: { "hermes-bots": 1 },
          },
        ],
      })
    const adapter = new HermesServerAdapter({ request })

    expect((await adapter.listAgents()).agents[0]).toMatchObject({
      editable: true,
      revision: "hermes-bots:0,aos:0",
    })

    const updated = await adapter.updateAgent(
      "default",
      { visibility: "hidden" },
      "hermes-bots:0,aos:0"
    )

    expect(
      request.mock.calls.filter(([method]) => method === "profiles.configure")
    ).toEqual([
      [
        "profiles.configure",
        {
          name: "default",
          ui_meta: {
            "hermes-bots": {
              shape: "squircle",
              color: "#8b5cf6",
              hidden: true,
            },
          },
          ui_meta_expected_revisions: { "hermes-bots": 0 },
        },
      ],
    ])
    expect(updated.agent).toMatchObject({
      visibility: "hidden",
      revision: "hermes-bots:1,aos:0",
    })
  })

  it("updates visibility from the list row's revision and confirms an authoritative reread", async () => {
    // `profiles.describe` carries neither `ui_meta` nor its revisions, so the
    // list row is the only read; Hermes's own CAS on configure guards the race.
    const request = vi
      .fn()
      .mockResolvedValueOnce({ profiles: [profile()] })
      .mockResolvedValueOnce({ applied: { ui_meta: true } })
      .mockResolvedValueOnce({ profiles: [profile(true, 8)] })
    const adapter = new HermesServerAdapter({ request })

    const updated = await adapter.updateAgent(
      "researcher",
      { visibility: "hidden" },
      "hermes-bots:7,aos:0"
    )

    expect(request.mock.calls).toEqual([
      ["profiles.list", { include_sessions: false }],
      [
        "profiles.configure",
        {
          name: "researcher",
          ui_meta: {
            "hermes-bots": { hidden: true, nativeOnly: "canary-bots" },
          },
          ui_meta_expected_revisions: { "hermes-bots": 7 },
        },
      ],
      ["profiles.list", { include_sessions: false }],
    ])
    expect(updated.agent).toMatchObject({
      visibility: "hidden",
      selectable: false,
      revision: "hermes-bots:8,aos:0",
    })
  })

  it("rejects a stale revision before mutating Hermes", async () => {
    const request = vi.fn(async () => ({ profiles: [profile()] }))
    const adapter = new HermesServerAdapter({ request })
    await expect(
      adapter.updateAgent(
        "researcher",
        { visibility: "hidden" },
        "hermes-bots:6,aos:0"
      )
    ).rejects.toBeInstanceOf(HermesRevisionConflictError)
    expect(request).toHaveBeenCalledTimes(1)
  })

  it("surfaces a token-shaped stored avatar", async () => {
    const adapter = new HermesServerAdapter({
      request: vi.fn(async () => ({
        profiles: [profile(false, 7, { avatar: "ring/blue", revision: 3 })],
      })),
    })

    expect((await adapter.listAgents()).agents[0]).toMatchObject({
      summary: { avatar: "ring/blue" },
      avatarEditable: true,
      revision: "hermes-bots:7,aos:3",
    })
  })

  it("reads a stored avatar that is not token-shaped as no avatar", async () => {
    for (const avatar of ["Ring/Blue", "a/b/c", 42, { tone: "blue" }]) {
      const adapter = new HermesServerAdapter({
        request: vi.fn(async () => ({
          profiles: [profile(false, 7, { avatar, revision: 3 })],
        })),
      })

      const [agent] = (await adapter.listAgents()).agents
      expect(agent?.summary).not.toHaveProperty("avatar")
    }
  })

  it("reads a stored position that is not a non-negative integer as none", async () => {
    for (const position of [-1, 2.5, "3", null]) {
      const adapter = new HermesServerAdapter({
        request: vi.fn(async () => ({
          profiles: [profile(false, 7, { position, revision: 3 })],
        })),
      })

      const [agent] = (await adapter.listAgents()).agents
      expect(agent).not.toHaveProperty("position")
      expect(agent?.summary).not.toHaveProperty("position")
    }
  })

  it("refuses an update when the aos revision moved on", async () => {
    const request = vi.fn(async () => ({
      profiles: [profile(false, 7, { revision: 3 })],
    }))
    const adapter = new HermesServerAdapter({ request })

    await expect(
      adapter.updateAgent(
        "researcher",
        { avatar: "ring/blue" },
        "hermes-bots:7,aos:2"
      )
    ).rejects.toBeInstanceOf(HermesRevisionConflictError)
    expect(request).toHaveBeenCalledTimes(1)
  })

  it("hides an Agent and clears its avatar in one configure", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({
        profiles: [profile(false, 7, { avatar: "ring/blue", revision: 3 })],
      })
      .mockResolvedValueOnce({ applied: { ui_meta: true } })
      .mockResolvedValueOnce({
        profiles: [profile(true, 8, { revision: 4 })],
      })
    const adapter = new HermesServerAdapter({ request })

    const updated = await adapter.updateAgent(
      "researcher",
      { visibility: "hidden", avatar: null },
      "hermes-bots:7,aos:3"
    )

    expect(
      request.mock.calls.filter(([method]) => method === "profiles.configure")
    ).toEqual([
      [
        "profiles.configure",
        {
          name: "researcher",
          ui_meta: {
            "hermes-bots": { hidden: true, nativeOnly: "canary-bots" },
            aos: { role: "agent" },
          },
          ui_meta_expected_revisions: { "hermes-bots": 7, aos: 3 },
        },
      ],
    ])
    expect(updated.agent).toMatchObject({
      visibility: "hidden",
      revision: "hermes-bots:8,aos:4",
    })
    expect(updated.agent.summary).not.toHaveProperty("avatar")
  })

  it("writes an avatar alone, keeping the other aos keys", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({ profiles: [profile(false, 7, { revision: 3 })] })
      .mockResolvedValueOnce({ applied: { ui_meta: true } })
      .mockResolvedValueOnce({
        profiles: [profile(false, 7, { avatar: "dome/sage", revision: 4 })],
      })
    const adapter = new HermesServerAdapter({ request })

    const updated = await adapter.updateAgent(
      "researcher",
      { avatar: "dome/sage" },
      "hermes-bots:7,aos:3"
    )

    expect(
      request.mock.calls.filter(([method]) => method === "profiles.configure")
    ).toEqual([
      [
        "profiles.configure",
        {
          name: "researcher",
          ui_meta: {
            aos: { role: "agent", avatar: "dome/sage" },
          },
          ui_meta_expected_revisions: { aos: 3 },
        },
      ],
    ])
    expect(updated.agent.summary).toMatchObject({ avatar: "dome/sage" })
  })

  it.each<
    [
      string,
      { avatar?: string; muted?: boolean; position?: number },
      AgentUpdatePatch,
    ]
  >([
    [
      "mutes, keeping the role and avatar",
      { avatar: "ring/blue" },
      { muted: true },
    ],
    [
      "writes an avatar and a mute in one patch",
      {},
      { avatar: "dome/sage", muted: true },
    ],
    [
      "unmutes by deleting the key",
      { avatar: "ring/blue", muted: true },
      { muted: false },
    ],
    [
      "moves the Agent, keeping its avatar and mute",
      { avatar: "ring/blue", muted: true, position: 4 },
      { position: 0 },
    ],
  ])("%s", async (_case, stored, patch) => {
    const position = patch.position ?? stored.position
    const written = {
      avatar: patch.avatar ?? stored.avatar,
      ...((patch.muted ?? stored.muted) ? { muted: true } : {}),
      ...(position === undefined ? {} : { position }),
    }
    const request = vi
      .fn()
      .mockResolvedValueOnce({
        profiles: [profile(false, 7, { ...stored, revision: 3 })],
      })
      .mockResolvedValueOnce({ applied: { ui_meta: true } })
      .mockResolvedValueOnce({
        profiles: [profile(false, 7, { ...written, revision: 4 })],
      })
    const adapter = new HermesServerAdapter({ request })

    const updated = await adapter.updateAgent(
      "researcher",
      patch,
      "hermes-bots:7,aos:3"
    )

    expect(
      request.mock.calls.filter(([method]) => method === "profiles.configure")
    ).toEqual([
      [
        "profiles.configure",
        {
          name: "researcher",
          ui_meta: {
            aos: { role: "agent", ...written },
          },
          ui_meta_expected_revisions: { aos: 3 },
        },
      ],
    ])
    expect(updated.agent.summary.muted).toBe(written.muted)
    expect(updated.agent.position).toBe(written.position)
    expect(updated.agent.summary.position).toBe(written.position)
  })

  it.each<AgentUpdatePatch>([
    { avatar: "dome/sage" },
    { muted: true },
    { position: 2 },
  ])(
    "rejects a write the confirming reread does not show: %o",
    async (patch) => {
      const request = vi
        .fn()
        .mockResolvedValueOnce({
          profiles: [profile(false, 7, { revision: 3 })],
        })
        .mockResolvedValueOnce({ applied: { ui_meta: true } })
        .mockResolvedValueOnce({
          profiles: [profile(false, 7, { revision: 4 })],
        })
      const adapter = new HermesServerAdapter({ request })

      await expect(
        adapter.updateAgent("researcher", patch, "hermes-bots:7,aos:3")
      ).rejects.toBeInstanceOf(HermesUnavailableError)
    }
  )

  it("writes the profile's own description alone and confirms it", async () => {
    const described = (description: string) => ({
      ...profile(false, 7, { revision: 3 }),
      description,
    })
    const request = vi
      .fn()
      .mockResolvedValueOnce({ profiles: [described("Old")] })
      .mockResolvedValueOnce({ applied: { description: true } })
      .mockResolvedValueOnce({ profiles: [described("Finds sources")] })
    const adapter = new HermesServerAdapter({ request })

    const updated = await adapter.updateAgent(
      "researcher",
      { description: "Finds sources" },
      "hermes-bots:7,aos:3"
    )

    expect(request.mock.calls[1]).toEqual([
      "profiles.configure",
      { name: "researcher", description: "Finds sources" },
    ])
    expect(updated.agent.summary.description).toBe("Finds sources")

    // Not applied, or not shown by the reread: not confirmed.
    request
      .mockResolvedValueOnce({ profiles: [described("Old")] })
      .mockResolvedValueOnce({ applied: { description: false } })
    await expect(
      adapter.updateAgent(
        "researcher",
        { description: "Finds sources" },
        "hermes-bots:7,aos:3"
      )
    ).rejects.toBeInstanceOf(HermesUnavailableError)
    request
      .mockResolvedValueOnce({ profiles: [described("Old")] })
      .mockResolvedValueOnce({ applied: { description: true } })
      .mockResolvedValueOnce({ profiles: [described("Old")] })
    await expect(
      adapter.updateAgent(
        "researcher",
        { description: "Finds sources" },
        "hermes-bots:7,aos:3"
      )
    ).rejects.toBeInstanceOf(HermesUnavailableError)

    request.mockClear()
    for (const patch of [
      // Hermes keeps no archive for a profile.
      { archived: true },
      { archived: false },
      { description: "x", muted: true },
      { description: "x", position: 1 },
    ])
      await expect(
        adapter.updateAgent("researcher", patch, "hermes-bots:7,aos:3")
      ).rejects.toBeInstanceOf(ServerAgentUpdateUnsupportedError)
    expect(request).not.toHaveBeenCalled()
    request.mockResolvedValueOnce({ profiles: [described("Old")] })
    await expect(
      adapter.updateAgent(
        "researcher",
        { description: "x" },
        "hermes-bots:7,aos:2"
      )
    ).rejects.toBeInstanceOf(HermesRevisionConflictError)
    expect(request).toHaveBeenCalledTimes(1)
  })

  it("names the Agent by its Bot Mode title and writes it as the desktop does", async () => {
    const titled = (title: unknown, revision = 7) => {
      const row = profile(false, revision, { revision: 3 })
      return {
        ...row,
        ui_meta: {
          ...row.ui_meta,
          "hermes-bots": { hidden: false, nativeOnly: "canary-bots", title },
        },
      }
    }
    const request = vi
      .fn()
      .mockResolvedValueOnce({ profiles: [titled("Old title")] })
      .mockResolvedValueOnce({ applied: { ui_meta: true } })
      .mockResolvedValueOnce({ profiles: [titled("Scout", 8)] })
    const adapter = new HermesServerAdapter({ request })

    const updated = await adapter.updateAgent(
      "researcher",
      { displayName: "  Scout " },
      "hermes-bots:7,aos:3"
    )

    expect(request.mock.calls[1]).toEqual([
      "profiles.configure",
      {
        name: "researcher",
        ui_meta: {
          "hermes-bots": {
            hidden: false,
            nativeOnly: "canary-bots",
            title: "Scout",
          },
        },
        ui_meta_expected_revisions: { "hermes-bots": 7 },
      },
    ])
    expect(updated.agent).toMatchObject({
      summary: { id: "researcher", name: "Scout" },
      revision: "hermes-bots:8,aos:3",
    })

    // A title that is not one usable line falls back to `display_name`.
    for (const title of [" ", 42, "x".repeat(257)]) {
      request.mockResolvedValueOnce({ profiles: [titled(title)] })
      expect((await adapter.listAgents()).agents[0]?.summary.name).toBe(
        "Researcher"
      )
    }

    // An accepted write the reread does not show is not confirmed.
    request
      .mockResolvedValueOnce({ profiles: [titled("Old title")] })
      .mockResolvedValueOnce({ applied: { ui_meta: true } })
      .mockResolvedValueOnce({ profiles: [titled("Old title", 8)] })
    await expect(
      adapter.updateAgent(
        "researcher",
        { displayName: "Scout" },
        "hermes-bots:7,aos:3"
      )
    ).rejects.toBeInstanceOf(HermesUnavailableError)

    request.mockClear()
    for (const patch of [
      { displayName: "Scout", description: "x" },
      { displayName: "Scout", visibility: "hidden" as const },
      { displayName: "  " },
      { displayName: "Two\nlines" },
    ])
      await expect(
        adapter.updateAgent("researcher", patch, "hermes-bots:7,aos:3")
      ).rejects.toBeInstanceOf(ServerAgentUpdateUnsupportedError)
    expect(request).not.toHaveBeenCalled()
    request.mockResolvedValueOnce({ profiles: [titled("Old title")] })
    await expect(
      adapter.updateAgent(
        "researcher",
        { displayName: "Scout" },
        "hermes-bots:6,aos:3"
      )
    ).rejects.toBeInstanceOf(HermesRevisionConflictError)
    expect(request).toHaveBeenCalledTimes(1)
  })

  it("sends no native request for a malformed avatar reaching the adapter directly", async () => {
    const request = vi.fn(async () => ({ profiles: [profile(false, 7)] }))
    const adapter = new HermesServerAdapter({ request })

    for (const avatar of ["Not A Token", "ring", "ring/blue/extra", 7])
      await expect(
        adapter.updateAgent(
          "researcher",
          { avatar } as unknown as AgentUpdatePatch,
          "hermes-bots:7,aos:0"
        )
      ).rejects.toBeInstanceOf(ServerAgentUpdateUnsupportedError)
    for (const position of [-1, 1.5, "3"])
      await expect(
        adapter.updateAgent(
          "researcher",
          { position } as unknown as AgentUpdatePatch,
          "hermes-bots:7,aos:0"
        )
      ).rejects.toBeInstanceOf(ServerAgentUpdateUnsupportedError)
    expect(request).not.toHaveBeenCalled()
  })

  it("distinguishes rejected Hermes credentials from a temporary outage", async () => {
    const unauthenticated = new HermesServerAdapter({
      request: vi.fn(async () => {
        throw new HermesAuthenticationError()
      }),
    })
    const unavailable = new HermesServerAdapter({
      request: vi.fn(async () => {
        throw new Error("connection refused")
      }),
    })
    await expect(unauthenticated.listAgents()).rejects.toBeInstanceOf(
      HermesAuthenticationError
    )
    await expect(unavailable.listAgents()).rejects.toBeInstanceOf(
      HermesUnavailableError
    )
  })

  it("rejects an oversized native live Session identity", async () => {
    const adapter = new HermesServerAdapter({
      request: vi.fn(async () => ({ session_id: "x".repeat(257) })),
    })

    await expect(
      adapter.native.resume(researcherScope("stored"))
    ).rejects.toBeInstanceOf(HermesUnavailableError)
  })

  it("resumes without a visible failure once Hermes settles a disconnect", async () => {
    let resumes = 0
    const router = rpcRouter({
      "session.resume": async () => {
        resumes += 1
        if (resumes < 3)
          throw new HermesRpcRejectedError(
            4009,
            "session disconnect interrupt settling"
          )
        return gatewaySession("stored")
      },
    })
    const wait = vi.fn(async () => undefined)
    const adapter = new HermesServerAdapter(router, {
      retry: { delaysMs: [0, 0, 0], wait },
    })

    await expect(
      adapter.native.resume(researcherScope("stored"))
    ).resolves.toMatchObject({ running: false })
    expect(wait).toHaveBeenCalledTimes(2)
  })

  it.each([
    [4009, "session disconnect interrupt settling", 3],
    // A live record reaped between lookup and recheck: the Session still exists.
    [4007, "session no longer live; retry resume", 3],
    // Hermes' answer to malformed params, never to a missing Session.
    [-32602, "invalid params: expected an object", 1],
  ] as const)(
    "reports a resume refusal %s that is not a gone Session as unavailable",
    async (code, message, attempts) => {
      const router = rpcRouter({
        "session.resume": async () => {
          throw new HermesRpcRejectedError(code, message)
        },
      })
      const adapter = new HermesServerAdapter(router, {
        retry: { delaysMs: [0, 0], wait: async () => undefined },
      })

      await expect(
        adapter.native.resume(researcherScope("stored"))
      ).rejects.toBeInstanceOf(HermesUnavailableError)
      expect(router.calls("session.resume")).toHaveLength(attempts)
    }
  )

  it("reports a Session gone once its durable resume finds no record", async () => {
    let resumes = 0
    const router = rpcRouter({
      "session.resume": async () => {
        resumes += 1
        if (resumes > 1) throw gatewayRefusal("not_found")
        return gatewaySession("stored")
      },
    })
    const adapter = new HermesServerAdapter(router)
    const scope = researcherScope("stored")
    await adapter.native.resume(scope)
    const signals: string[] = []
    await adapter.native.subscribe(scope, (signal) =>
      signals.push(
        signal.kind === "lost" ? `lost:${signal.reason}` : signal.kind
      )
    )

    await router.connection.restored()

    expect(signals).toEqual(["lost:rebound"])
    const error = await adapter.turns
      .start(scope, { turnId: "run-1", messageId: "user", prompt: "Hello" })
      .catch((cause: unknown) => cause)
    expect(adapter.publicError(error)?.kind).toBe("gone")
  })

  it.each([
    ["its Session is gone", () => gatewayRefusal("not_found"), "gone"],
    [
      "Hermes refuses the token",
      () => new HermesAuthenticationError(),
      "runtime_authentication_required",
    ],
  ])(
    "stops watching a Session's turns once %s",
    async (_case, refusal, kind) => {
      const clock = useFakeClock()
      const router = rpcRouter({
        "session.resume": async () => {
          throw refusal()
        },
      })
      const adapter = new HermesServerAdapter(router)
      const onError = vi.fn()
      const stop = adapter.turns.subscribeTurns(researcherScope("stored"), {
        onTurn: vi.fn(),
        onError,
      })
      await clock.advance(60_000)

      expect(router.calls("session.resume")).toHaveLength(1)
      expect(onError).toHaveBeenCalledOnce()
      expect(adapter.publicError(onError.mock.calls[0]![0])?.kind).toBe(kind)
      stop()
    }
  )

  it("writes an attachment rebind failure to the runtime log", async () => {
    const logs = captureLogs()
    let resumes = 0
    const router = rpcRouter({
      "session.resume": async () => {
        resumes += 1
        if (resumes === 2) throw new HermesUnavailableError()
        return gatewaySession("stored")
      },
    })
    const adapter = new HermesServerAdapter(router, { log: logs.logger })
    const scope = researcherScope("stored")
    await adapter.native.resume(scope)
    await adapter.native.subscribe(scope, vi.fn())

    await router.connection.restored()

    expect(logs.records()).toContainEqual({
      level: "warn",
      message: "hermes.attachment.rebind_failed",
      fields: { reason: expect.any(String), attempt: 0 },
    })
  })

  it("publishes each native failure class under its own public kind", async () => {
    const adapter = new HermesServerAdapter({ request: vi.fn() })
    const kindOf = (cause: unknown) => adapter.publicError(cause)?.kind

    const refused = new HermesAuthenticationError()
    // The native error travels along, so a log still reads what failed.
    expect(adapter.publicError(refused)).toEqual({
      kind: "runtime_authentication_required",
      code: "runtime_authentication_required",
      cause: refused,
    })
    for (const cause of [
      new HermesAgentNotFoundError(),
      new HermesSessionNotFoundError(),
      new HermesWorkspaceScopeError(),
      new HermesContentScopeError(),
      new HermesContentUnreadableError(),
      new HermesInteractionPublicError("HGW_INTERACTION_NOT_FOUND"),
    ])
      expect(kindOf(cause)).toBe("gone")
    for (const cause of [
      new HermesRevisionConflictError(),
      new HermesSessionConflictError(),
    ])
      expect(kindOf(cause)).toBe("revision_conflict")
    // An unconfirmed Stop may have been accepted: the browser reconciles.
    expect(
      kindOf(
        new HermesTurnPublicError(
          "HGW_STOP_UNCERTAIN",
          "Stop was not confirmed."
        )
      )
    ).toBe("uncertain")
    for (const cause of [
      new HermesUnavailableError(),
      new HermesWorkspaceUnavailableError(),
      new HermesContentUnavailableError(),
      new HermesTurnPublicError(
        "HGW_PROVIDER_UNAVAILABLE",
        "Hermes is unavailable."
      ),
      new HermesInteractionPublicError("HGW_PROVIDER_UNAVAILABLE"),
    ])
      expect(kindOf(cause)).toBe("unavailable")
    for (const cause of [
      new HermesInteractionPublicError("HGW_INVALID_INTERACTION"),
      new HermesModelChoiceRefusedError(),
    ])
      expect(kindOf(cause)).toBe("invalid_request")
    expect(adapter.publicError(new Error("unclassified"))).toBeUndefined()
  })

  it.each([
    [
      "a model switch",
      "uncertain",
      (adapter: HermesServerAdapter) =>
        adapter.updateModel("researcher", "stored", {
          selectedId: '["native","large"]',
        }),
    ],
    [
      "an Agent update",
      "uncertain",
      (adapter: HermesServerAdapter) =>
        adapter.updateAgent(
          "researcher",
          { visibility: "hidden" },
          "hermes-bots:7,aos:0"
        ),
    ],
    [
      "a Session archive",
      "uncertain",
      (adapter: HermesServerAdapter) =>
        adapter.updateSession("researcher", "stored", { archived: true }),
    ],
    // A read changed nothing, so the same lost answer is only an outage.
    [
      "a model catalog read",
      "unavailable",
      (adapter: HermesServerAdapter) => adapter.models("researcher", "stored"),
    ],
  ] as const)(
    "classifies %s that lost its answer as %s",
    async (_case, kind, attempt) => {
      const adapter = new HermesServerAdapter({
        request: vi.fn(async (method: string) => {
          if (method === "session.resume") return gatewaySession("stored")
          if (method === "profiles.list") return { profiles: [profile()] }
          // The frame went out and its outcome was lost.
          throw new HermesRpcUncertainError()
        }),
        // The real client, so the write reaches the fetcher before it fails.
        http: createHermesHttp({
          baseUrl: "http://hermes.test",
          credentials: async () => ({}),
          fetcher: asFetch(
            vi.fn(async (url: FetchInput, init?: RequestInit) => {
              if (init?.method === "PATCH") throw new TypeError("fetch failed")
              if (String(url).includes("/mutation-snapshot"))
                return Response.json({
                  exists: true,
                  runtime_revision: 1,
                  runtime_generation: 1,
                })
              return Response.json({
                id: "stored",
                profile: "researcher",
                title: "Owned",
              })
            })
          ),
        }).http,
      })

      const failure = await attempt(adapter).catch((cause: unknown) => cause)
      expect(adapter.publicError(failure)?.kind).toBe(kind)
    }
  )

  it("reads what waits in a Session from its resume, then from each frame of it", async () => {
    const waits = (id: string) => ({
      admission_id: id,
      text: id,
      status: "queued",
      controls: ["steer", "replace"],
    })
    const router = rpcRouter({
      "session.resume": async () =>
        gatewaySession("stored", { running: true, pending: [waits("a1")] }),
    })
    const adapter = new HermesServerAdapter(router)
    const scope = researcherScope("stored")
    const seen: string[][] = []
    adapter.turns.queue!.watch(scope, (waiting) =>
      seen.push(waiting.map(({ id }) => id))
    )

    await adapter.native.resume(scope)
    router.publish({
      type: "session.info",
      session_id: "stored",
      seq: 1,
      replay_epoch: "e1",
      payload: { running: true, pending: [waits("a1"), waits("a2")] },
    })
    expect(seen).toEqual([[], ["a1"], ["a1", "a2"]])
  })

  it("releases an idle Session with session.detach and the subscription its resume answered, once no pending prompt retains it", async () => {
    vi.useFakeTimers()
    try {
      const approval = (promptId: string, command: string) => ({
        kind: "approval",
        prompt_id: promptId,
        execution_generation: 1,
        command,
        choices: ["once", "deny"],
      })
      let resumes = 0
      const router = rpcRouter({
        "session.resume": async () => {
          resumes += 1
          // The second answer is written after the live prompt was raised,
          // and lists neither prompt.
          return gatewaySession("stored", {
            subscription_id: `sub-${resumes}`,
            last_sequence: resumes === 1 ? 0 : 1,
            prompts:
              resumes === 1 ? [approval("prompt-1", "Allow this action?")] : [],
          })
        },
      })
      const adapter = new HermesServerAdapter(router, { sessionIdleMs: 1_000 })
      const scope = {
        ...researcherScope("stored"),
        turnId: "run-1",
      }

      expect(await adapter.native.inspectExecution(scope)).toMatchObject({
        status: "waiting-for-input",
        requests: [
          { requestId: "prompt-1", kind: PendingRequestKind.Permission },
        ],
      })
      // A live prompt for the same Session keeps the attachment retained.
      router.publish({
        type: "approval.request",
        session_id: "stored",
        seq: 1,
        replay_epoch: "e1",
        payload: approval("prompt-2", "Allow the next action?"),
      })
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(1_000)
      expect(router.calls("session.detach")).toHaveLength(0)

      expect(await adapter.native.inspectExecution(scope)).toMatchObject({
        status: "idle",
      })
      await vi.advanceTimersByTimeAsync(1_000)

      expect(
        router.calls("session.detach").map(({ params }) => params)
      ).toEqual([
        {
          session_id: "stored",
          profile: "researcher",
          subscription_id: "sub-2",
        },
      ])
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([
    ["one no message reached, over the dashboard's fenced delete", {}, true],
    [
      "no Session Hermes stored a message of since",
      { message_count: 4 },
      false,
    ],
    ["no Session Hermes runs a turn of", { running: true }, false],
    [
      "no Session Hermes lists an admission of",
      { pending: [{ admission_id: "admission-1", status: "queued" }] },
      false,
    ],
    // A title given at create is the operator's as much as one given since.
    [
      "no Session with a title",
      { info: { source: "acp", title: "Notes" } },
      false,
    ],
  ] as const)("discards %s", async (_, resumed, deleted) => {
    const router = rpcRouter({
      "session.resume": async () => gatewaySession("draft", resumed),
    })
    const http = vi.fn<
      (path: string, init?: { method?: string }) => Promise<unknown>
    >(async (path) =>
      path.includes("/mutation-snapshot?")
        ? { exists: true, runtime_revision: 0, runtime_generation: 0 }
        : {}
    )
    const adapter = new HermesServerAdapter({ ...router, http })
    const forget = vi.spyOn(adapter.turns, "forgetSession")

    await expect(adapter.discardSession("researcher", "draft")).resolves.toBe(
      deleted
    )
    expect(forget).toHaveBeenCalledTimes(deleted ? 1 : 0)
    expect(
      http.mock.calls.flatMap(([path, init]) =>
        init?.method === "DELETE" ? [path.split("?")[0]] : []
      )
    ).toEqual(deleted ? ["/api/sessions/draft"] : [])
    // Deleted, it has no viewer left to release.
    expect(router.calls("session.detach")).toEqual([])
    expect(router.calls("session.resume")[0]?.params).toEqual({
      session_id: "draft",
      profile: "researcher",
      omit_messages: true,
    })
  })

  it("finds a Session Hermes holds no record of gone when it is discarded", async () => {
    const router = rpcRouter({
      "session.resume": async () => {
        throw gatewayRefusal("not_found")
      },
    })
    const http = vi.fn()
    const adapter = new HermesServerAdapter({ ...router, http })

    const answered = await adapter.discardSession("researcher", "draft").then(
      (discarded) => discarded,
      (cause: unknown) => adapter.publicError(cause)?.kind
    )

    expect(answered).toBe("gone")
    expect(http).not.toHaveBeenCalled()
  })

  it("keeps a Session Hermes marked ended listed and resumable", async () => {
    // Hermes ends an idle `acp` row once its last viewer detaches, and
    // reopens it on its next turn (`end_reason: "acp_disconnect"`).
    const row = {
      id: "stored/1",
      profile: "researcher",
      title: "One",
      last_active: 1,
      ended_at: 2,
      end_reason: "acp_disconnect",
    }
    const router = rpcRouter({
      "session.resume": async () => gatewaySession("stored/1"),
      "commands.catalog": async () => ({ pairs: [] }),
    })
    const adapter = new HermesServerAdapter({
      ...router,
      http: vi.fn(async (path: string) =>
        path.startsWith("/api/sessions?") ? { sessions: [row], total: 1 } : row
      ),
    })

    const page = await adapter.listSessions("researcher", 50, 0)
    await adapter.slashCommands("researcher", "stored/1")

    expect(page.sessions.map(({ id }) => id)).toEqual(["stored/1"])
    expect(router.calls("session.resume")).toHaveLength(1)
    expect(router.calls("commands.catalog")[0]?.params).toMatchObject({
      session_id: "stored/1",
    })
  })

  describe("retained failed turn", () => {
    const inflight = {
      user: "Summarize the filing",
      assistant: "I could not reach the model.",
      streaming: false,
      status: "error",
      recoverable: true,
      error:
        "AWS Bedrock did not answer after 3 attempts. Provider said: ValidationException",
      error_surface: {
        layer: "provider",
        code: "validation_exception",
        retryable: true,
        provider: "bedrock",
        model: "sonnet",
      },
    }

    function failedTurnAdapter(
      rows: readonly unknown[],
      snapshot: Record<string, unknown> | undefined = inflight,
      title?: string
    ) {
      const request = vi.fn(async (method: string) => {
        if (method === "session.resume")
          return {
            session_id: "live-secret",
            running: false,
            status: "idle",
            ...(snapshot ? { inflight: snapshot } : {}),
          }
        throw new Error(`unexpected ${method}`)
      })
      return {
        adapter: new HermesServerAdapter({
          request,
          http: ownedSessionHttp(rows, undefined, title),
        }),
        request,
      }
    }

    const unansweredPrompt = [
      {
        id: "user-1",
        role: "user",
        content: "Summarize the filing",
        timestamp: 1,
      },
    ]

    // A turn that ran tools before failing keeps its calls and results in the
    // transcript, so the prompt is no longer its last row.
    const unansweredToolCall = [
      ...unansweredPrompt,
      {
        id: "assistant-1",
        role: "assistant",
        content: "Reading the filing first.",
        tool_calls: [
          {
            id: "read-call",
            function: { name: "read_file", arguments: "{}" },
          },
        ],
        finish_reason: "tool_calls",
        timestamp: 2,
      },
      {
        role: "tool",
        tool_call_id: "read-call",
        tool_name: "read_file",
        content: "filing text",
        timestamp: 3,
      },
    ]

    it.each([
      ["with an unanswered prompt", unansweredPrompt],
      ["with a tool call nothing answered", unansweredToolCall],
    ])(
      "restores the failed turn Hermes kept out of a transcript ending %s",
      async (_, rows) => {
        const { adapter } = failedTurnAdapter(rows)

        const history = await adapter.history("researcher", "stored", 200, 0)

        expect(history.messages.at(-1)).toMatchObject({
          role: "assistant",
          content: [{ type: "text", text: "I could not reach the model." }],
          status: {
            type: "incomplete",
            reason: "error",
            error: `Hermes' model provider returned an error for this turn. Retry, switch models with /model, or continue in a new Session.\n${inflight.error}`,
          },
          turnErrorCode: "HGW_PROVIDER_RETRYABLE_FAILURE",
        })
      }
    )

    it("resumes once for a burst of history loads on the same Session", async () => {
      const { adapter, request } = failedTurnAdapter(unansweredPrompt)

      const [first, second] = await Promise.all([
        adapter.history("researcher", "stored", 200, 0),
        adapter.history("researcher", "stored", 200, 0),
      ])
      const third = await adapter.history("researcher", "stored", 200, 0)

      for (const history of [first, second, third])
        expect(history!.messages.at(-1)).toMatchObject({
          role: "assistant",
          status: { type: "incomplete", reason: "error" },
        })
      expect(
        request.mock.calls.filter(([method]) => method === "session.resume")
      ).toHaveLength(1)
    })

    it.each([
      ["a prompt", unansweredPrompt],
      ["a tool call", unansweredToolCall],
    ])(
      "never resumes a Session whose transcript answers %s",
      async (_, rows) => {
        const { adapter, request } = failedTurnAdapter([
          ...rows,
          {
            id: "assistant-2",
            role: "assistant",
            content: "Here is the summary.",
            timestamp: 4,
          },
        ])

        const history = await adapter.history("researcher", "stored", 200, 0)

        expect(history.messages.at(-1)).toMatchObject({
          content: [{ type: "text", text: "Here is the summary." }],
        })
        expect(history.messages.at(-1)).not.toHaveProperty("status")
        expect(request).not.toHaveBeenCalled()
      }
    )

    // Only an invited Session has a setup: elsewhere a message that reads as
    // an envelope is somebody's, and its failed turn is theirs.
    it.each([
      ["an invited Session", "aos-invite:guest_ref", ["user"], 0],
      ["any other Session", "Owned", ["user", "assistant"], 1],
    ])(
      "restores a failed turn under a message that reads as an envelope only outside an invitation: %s",
      async (_case, title, roles, resumes) => {
        const envelope = JSON.stringify({
          v: 1,
          type: "aos.guest.first-turn",
          instruction: "Interview the guest.",
        })
        const { adapter, request } = failedTurnAdapter(
          [{ id: "user-1", role: "user", content: envelope, timestamp: 1 }],
          { ...inflight, user: envelope },
          title
        )

        const history = await adapter.history("researcher", "stored", 200, 0)

        expect(history.messages.map(({ role }) => role)).toEqual(roles)
        expect(
          request.mock.calls.filter(([method]) => method === "session.resume")
        ).toHaveLength(resumes)
      }
    )

    it("restores nothing for a retained turn belonging to another prompt", async () => {
      const { adapter, request } = failedTurnAdapter(unansweredPrompt, {
        ...inflight,
        user: "A different prompt",
      })

      const history = await adapter.history("researcher", "stored", 200, 0)

      expect(history.messages.map(({ role }) => role)).toEqual(["user"])
      expect(request).toHaveBeenCalled()
    })

    it("serves the authoritative transcript when Hermes cannot be resumed", async () => {
      const adapter = new HermesServerAdapter({
        request: vi.fn(async () => {
          throw new HermesHttpError(503)
        }),
        http: ownedSessionHttp(unansweredPrompt),
      })

      await expect(
        adapter.history("researcher", "stored", 200, 0)
      ).resolves.toMatchObject({ messages: [{ role: "user" }] })
    })
  })

  it("reports a missing Agent separately from a Hermes outage", async () => {
    const adapter = new HermesServerAdapter({
      request: vi.fn(async () => ({ profiles: [profile()] })),
    })
    await expect(
      adapter.updateAgent(
        "missing-agent",
        { visibility: "hidden" },
        "hermes-bots:7,aos:0"
      )
    ).rejects.toBeInstanceOf(HermesAgentNotFoundError)
  })
})
