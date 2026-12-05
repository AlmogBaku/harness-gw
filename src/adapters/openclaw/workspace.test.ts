import { describe, expect, it } from "vitest"

import type { AgentUpdatePatch } from "../../../protocol"
import { captureLogs } from "../../../test/support/log-capture"
import { ServerAgentUpdateUnsupportedError } from "../../core/runtime"
import {
  OpenClawClientConnectionError,
  OpenClawClientRequestError,
} from "./client"
import { OpenClawNativePayloadError } from "./native-schemas"
import {
  OpenClawWorkspaceOwnershipError,
  OpenClawWorkspaceRevisionConflictError,
  OpenClawWorkspaceUnavailableError,
  OpenClawForkRefusedError,
  createOpenClawWorkspace,
} from "./workspace"
import { wireRequest } from "./test-utils/wire-request"

/** An official `agents.list` payload whose default is the first Agent. */
function agentCatalog(agents: Array<Record<string, unknown>>) {
  return { defaultId: agents[0]!.id, mainKey: "main", scope: "global", agents }
}

function gateway(responses: Record<string, unknown>) {
  const requests: Array<{ method: string; params: unknown }> = []
  return {
    requests,
    request: wireRequest(async (method: string, params: unknown) => {
      requests.push({ method, params })
      return responses[method]
    }),
  }
}

describe("OpenClaw workspace reads", () => {
  it("[CL1-WORKSPACE-001] projects only visible primary Agents from the official catalog", async () => {
    const native = gateway({
      "agents.list": agentCatalog([
        { id: "analyst", name: "Analyst", kind: "agent" },
        { id: "creator", name: "Creator", kind: "agent" },
        { id: "system", name: "System", kind: "system" },
        {
          id: "delegated",
          name: "Delegated",
          kind: "agent",
          createdVia: "agent",
          creatorAgentId: "analyst",
        },
      ]),
    })
    const workspace = createOpenClawWorkspace({
      client: native,
      hiddenAgentIds: ["creator"],
    })

    const result = await workspace.listAgents()

    expect(result.agents).toEqual([
      {
        summary: { kind: "ready", id: "analyst", name: "Analyst" },
        visibility: "visible",
        selectable: true,
        editable: false,
        avatarEditable: false,
        muteEditable: false,
        positionEditable: false,
        descriptionEditable: false,
        displayNameEditable: false,
        archiveEditable: false,
        revision: expect.any(String),
      },
    ])
  })

  it("[CL1-WORKSPACE-002] leaves a row whose declared owner disagrees out of a list, and refuses it on a lookup", async () => {
    const native = gateway({
      "agents.list": agentCatalog([
        { id: "analyst", name: "Analyst", kind: "agent" },
      ]),
      "sessions.list": {
        sessions: [
          {
            key: "agent:analyst:main",
            agentId: "other",
            label: "Foreign",
          },
          { key: "agent:analyst:own", agentId: "analyst", label: "Own" },
        ],
      },
    })
    const workspace = createOpenClawWorkspace({ client: native })

    const page = await workspace.listSessions("analyst", 50, 0)

    expect(page.sessions.map(({ id }) => id)).toEqual(["agent:analyst:own"])
    await expect(
      workspace.getSession("analyst", "agent:analyst:main")
    ).rejects.toEqual(new OpenClawWorkspaceOwnershipError())
  })

  it("[CL1-WORKSPACE-022] lists an Agent's other Sessions past a malformed row, counting offsets in rows kept", async () => {
    const row = (key: string) => ({ key, agentId: "analyst", label: key })
    let rows: unknown[] = [
      row("agent:analyst:0"),
      { ...row("agent:analyst:bad"), pinned: "yes" },
      { key: "" },
      { ...row("agent:analyst:foreign"), agentId: "other" },
      row("agent:analyst:1"),
      row("agent:analyst:2"),
    ]
    let pageReads = 0
    const native = gateway({})
    native.request = wireRequest(async (method: string, params: unknown) => {
      if (method === "agents.list")
        return agentCatalog([{ id: "analyst", name: "Analyst", kind: "agent" }])
      pageReads += 1
      const { offset, limit } = params as { offset: number; limit: number }
      return { sessions: rows.slice(offset, offset + limit) }
    })
    const logs = captureLogs()
    const workspace = createOpenClawWorkspace({
      client: native,
      log: logs.logger,
    })

    const first = await workspace.listSessions("analyst", 2, 0)
    // A run of bad rows costs a page, never a call per row.
    expect(pageReads).toBe(3)
    const second = await workspace.listSessions("analyst", 2, 2)

    expect([...first.sessions, ...second.sessions].map(({ id }) => id)).toEqual(
      ["agent:analyst:0", "agent:analyst:1", "agent:analyst:2"]
    )
    expect(second.total).toBe(3)
    expect(
      logs.records().map(({ message, fields }) => [message, fields])
    ).toContainEqual([
      "openclaw.session.skipped",
      { agentId: "analyst", sessionId: "agent:analyst:bad" },
    ])

    // A bad last row ends the list where the good rows do.
    rows = [row("agent:analyst:0"), { key: "" }]
    await expect(
      workspace.listSessions("analyst", 5, 0)
    ).resolves.toMatchObject({ total: 1 })

    rows = [{ key: "" }]
    await expect(
      workspace.listSessions("analyst", 5, 0)
    ).rejects.toBeInstanceOf(OpenClawWorkspaceUnavailableError)
  })

  it("[CL1-WORKSPACE-023] lists the other Agents' Sessions when one Agent's list fails, and fails when every one does or authentication fails", async () => {
    const failures = new Map<string, Error>([
      ["beta", new OpenClawClientRequestError("rejected")],
    ])
    const native = gateway({})
    native.request = wireRequest(async (method: string, params: unknown) => {
      if (method === "agents.list")
        return agentCatalog([
          { id: "alpha", name: "Alpha", kind: "agent" },
          { id: "beta", name: "Beta", kind: "agent" },
        ])
      const { agentId } = params as { agentId: string }
      const failure = failures.get(agentId)
      if (failure) throw failure
      return { sessions: [{ key: `agent:${agentId}:main`, agentId }] }
    })
    const logs = captureLogs()
    const workspace = createOpenClawWorkspace({
      client: native,
      log: logs.logger,
    })

    const catalog = await workspace.listAllSessions(50, 0)

    expect(catalog.sessions.map(({ id }) => id)).toEqual(["agent:alpha:main"])
    expect(
      logs.records().map(({ message, fields }) => [message, fields.agentId])
    ).toEqual([["openclaw.agent.unavailable", "beta"]])

    failures.set("alpha", new OpenClawClientRequestError("timeout"))
    const outage = await workspace.listAllSessions(50, 0).catch((e) => e)
    expect(outage).toBeInstanceOf(OpenClawWorkspaceUnavailableError)
    expect(outage.cause).toBeInstanceOf(OpenClawClientRequestError)

    const authentication = new OpenClawClientConnectionError("authentication")
    failures.clear()
    failures.set("alpha", authentication)
    await expect(workspace.listAllSessions(50, 0)).rejects.toBe(authentication)
  })

  it("[CL1-WORKSPACE-024] keeps the other Agents when one Agent row is malformed, and fails when none can be read", async () => {
    let agents: Array<Record<string, unknown>> = [
      { id: "analyst", name: "Analyst", kind: "agent" },
      // A warning names a skipped row by its id alone, never its content.
      { id: "broken", name: "Broken", kind: "robot", token: "fake-token" },
      { id: "verbose", name: "n".repeat(257), kind: "agent" },
      { id: "hidden", name: "Hidden", kind: "agent" },
    ]
    const native = gateway({})
    native.request = wireRequest(async (method: string, params: unknown) => {
      if (method === "agents.list") return agentCatalog(agents)
      const { agentId } = params as { agentId: string }
      return { sessions: [{ key: `agent:${agentId}:main`, agentId }] }
    })
    const logs = captureLogs()
    const workspace = createOpenClawWorkspace({
      client: native,
      hiddenAgentIds: ["hidden"],
      log: logs.logger,
    })

    const catalog = await workspace.listAgents()

    expect(catalog.agents.map(({ summary }) => summary.id)).toEqual(["analyst"])
    expect(
      logs.records().map(({ message, fields }) => [message, fields])
    ).toEqual([
      ["openclaw.agent.skipped", { agentId: "broken" }],
      ["openclaw.agent.skipped", { agentId: "verbose" }],
    ])
    await expect(
      workspace.getSession("analyst", "agent:analyst:main")
    ).resolves.toMatchObject({ id: "agent:analyst:main" })
    // The Agent's own bad row is unreadable, never gone.
    await expect(
      workspace.getSession("broken", "agent:broken:main")
    ).rejects.toBeInstanceOf(OpenClawNativePayloadError)
    await expect(
      workspace.getSession("hidden", "agent:hidden:main")
    ).rejects.toEqual(new OpenClawWorkspaceOwnershipError())
    // An Agent the roster leaves out adds no Sessions to the all-Agents list.
    expect(
      (await workspace.listAllSessions(50, 0)).sessions.map(({ id }) => id)
    ).toEqual(["agent:analyst:main"])

    agents = [
      { id: "broken", name: "Broken", kind: "robot" },
      { id: "verbose", name: "n".repeat(257), kind: "agent" },
    ]
    await expect(workspace.listAgents()).rejects.toBeInstanceOf(
      OpenClawWorkspaceUnavailableError
    )
    // What survives a skip holds no Agent a person can pick.
    agents = [
      { id: "system", name: "System", kind: "system" },
      { id: "hidden", name: "Hidden", kind: "agent" },
      { id: "broken", name: "Broken", kind: "robot" },
    ]
    await expect(workspace.listAgents()).rejects.toBeInstanceOf(
      OpenClawWorkspaceUnavailableError
    )
  })

  it("[CL1-WORKSPACE-003] resolves an invited Session only from its exact deterministic owned key, keeping a colon Agent ID", async () => {
    const native = gateway({
      "agents.list": agentCatalog([
        { id: "team:alpha", name: "Alpha", kind: "agent" },
      ]),
      "sessions.list": {
        sessions: [
          {
            key: "agent:team:alpha:aos-invite:guest_1",
            agentId: "team:alpha",
            label: "Guest",
          },
        ],
      },
    })
    const workspace = createOpenClawWorkspace({ client: native })

    await expect(
      workspace.resolveInvitedSession("team:alpha", "guest_1")
    ).resolves.toEqual({
      providerSessionId: "agent:team:alpha:aos-invite:guest_1",
      created: false,
    })
    expect(native.requests.at(-1)).toEqual({
      method: "sessions.list",
      params: {
        agentId: "team:alpha",
        search: "agent:team:alpha:aos-invite:guest_1",
        limit: 100,
        offset: 0,
        sortBy: "updatedAt",
        configuredAgentsOnly: true,
        includeDerivedTitles: true,
      },
    })
  })

  it("[CL1-WORKSPACE-004] advertises a continuation for a full native page", async () => {
    const native = gateway({
      "agents.list": agentCatalog([
        { id: "analyst", name: "Analyst", kind: "agent" },
      ]),
      "sessions.list": {
        sessions: Array.from({ length: 50 }, (_, index) => ({
          key: `agent:analyst:${index}`,
          agentId: "analyst",
          label: `Session ${index}`,
        })),
      },
    })
    const workspace = createOpenClawWorkspace({ client: native })

    await expect(
      workspace.listSessions("analyst", 50, 0)
    ).resolves.toMatchObject({
      total: 51,
      limit: 50,
      offset: 0,
    })
  })

  it("[CL1-WORKSPACE-005] globally pages beyond each Agent's first 100 Sessions", async () => {
    const agents = [
      { id: "team.alpha", name: "Alpha", kind: "agent" },
      { id: "team:beta", name: "Beta", kind: "agent" },
    ]
    const native = gateway({})
    native.request = wireRequest(async (method: string, params: unknown) => {
      native.requests.push({ method, params })
      if (method === "agents.list") return agentCatalog(agents)
      if (
        !params ||
        typeof params !== "object" ||
        !("offset" in params) ||
        !("limit" in params) ||
        !("agentId" in params)
      )
        throw new Error("expected scoped OpenClaw Session params")
      const {
        offset: start,
        limit,
        agentId,
      } = params as {
        offset: number
        limit: number
        agentId: string
      }
      return {
        sessions: Array.from(
          { length: Math.min(limit, 150 - start) },
          (_, index) => ({
            key: `agent:${agentId}:session-${start + index}`,
            agentId,
            label: `${agentId}-${start + index}`,
            updatedAt: 1_000_000 - start - index,
          })
        ),
      }
    })
    const workspace = createOpenClawWorkspace({ client: native })

    const result = await workspace.listAllSessions(10, 210)

    expect(result.sessions).toHaveLength(10)
    expect(
      result.sessions.some((session) => session.id.endsWith("session-105"))
    ).toBe(true)
    expect(native.requests).toContainEqual({
      method: "sessions.list",
      params: expect.objectContaining({ agentId: "team.alpha", offset: 100 }),
    })
    expect(native.requests).toContainEqual({
      method: "sessions.list",
      params: expect.objectContaining({ agentId: "team:beta", offset: 100 }),
    })
  })

  it("[CL1-WORKSPACE-008] resolves a cold direct URL as an opaque key before exact native ownership verification", async () => {
    const agentId = "team:alpha.beta"
    const sessionId = "agent:team:alpha.beta:main"
    const native = gateway({
      "agents.list": agentCatalog([
        { id: agentId, name: "Alpha", kind: "agent" },
      ]),
      "sessions.list": {
        sessions: [{ key: sessionId, agentId, label: "Direct Session" }],
      },
    })
    const workspace = createOpenClawWorkspace({ client: native })

    expect(workspace.resolveProviderSessionId(agentId, sessionId)).toBe(
      sessionId
    )
    await expect(
      workspace.getSession(agentId, sessionId)
    ).resolves.toMatchObject({
      id: sessionId,
      agentId,
    })
  })

  it("[CL1-WORKSPACE-009] creates an untitled native Session and verifies its exact owner", async () => {
    const agentId = "team:alpha.beta"
    const sessionId = "agent:team:alpha.beta:created-session"
    const native = gateway({
      "agents.list": agentCatalog([
        { id: agentId, name: "Alpha", kind: "agent" },
      ]),
      "sessions.create": {
        ok: true,
        key: sessionId,
        sessionId: "created-session",
      },
      "sessions.list": {
        sessions: [{ key: sessionId, agentId }],
      },
    })
    const workspace = createOpenClawWorkspace({ client: native })

    await expect(workspace.createSession(agentId)).resolves.toEqual({
      session: { id: sessionId, agentId },
    })
    expect(native.requests).toContainEqual({
      method: "sessions.create",
      params: { agentId, toolOverrides: { mcpServers: { "aos-ui": true } } },
    })
    expect(native.requests.at(-1)).toEqual({
      method: "sessions.list",
      params: expect.objectContaining({ agentId, search: sessionId }),
    })
  })

  it("[CL1-WORKSPACE-010] rejects a newly created Session that cannot be proven to belong to the Agent", async () => {
    const sessionId = "agent:analyst:created-session"
    const native = gateway({
      "agents.list": agentCatalog([
        { id: "analyst", name: "Analyst", kind: "agent" },
      ]),
      "sessions.create": { ok: true, key: sessionId },
      "sessions.list": {
        sessions: [{ key: sessionId, agentId: "other" }],
      },
    })
    const workspace = createOpenClawWorkspace({ client: native })

    await expect(workspace.createSession("analyst")).rejects.toEqual(
      new OpenClawWorkspaceOwnershipError()
    )
  })

  it("[CL1-WORKSPACE-025] forks a Session through sessions.create, keeping its tool overrides and the aos-ui server, and verifies the fork's owner", async () => {
    const parent = "agent:analyst:main"
    const forked = "agent:analyst:forked"
    const native = gateway({
      "agents.list": agentCatalog([
        { id: "analyst", name: "Analyst", kind: "agent" },
      ]),
      "sessions.create": { ok: true, key: forked, sessionId: "forked-1" },
      "sessions.list": {
        sessions: [
          {
            key: parent,
            agentId: "analyst",
            label: "Quarterly figures",
            toolOverrides: {
              mcpServers: { files: true },
              skills: { charts: false },
            },
          },
          // A fork names its parent, and stays one of the Agent's Sessions.
          { key: forked, agentId: "analyst", parentSessionKey: parent },
        ],
      },
    })
    const workspace = createOpenClawWorkspace({ client: native })

    await expect(workspace.forkSession("analyst", parent)).resolves.toEqual({
      session: { id: forked, agentId: "analyst" },
    })
    expect(
      native.requests.filter(({ method }) => method === "sessions.create")
    ).toEqual([
      {
        method: "sessions.create",
        params: {
          agentId: "analyst",
          parentSessionKey: parent,
          fork: true,
          // A label is unique to one Session; a fork's title is shown only.
          displayName: "Quarterly figures (fork)",
          // Overrides replace the parent's, so the fork restates them all.
          toolOverrides: {
            mcpServers: { files: true, "aos-ui": true },
            skills: { charts: false },
          },
          idempotencyKey: expect.any(String),
        },
      },
    ])
    expect(native.requests.at(-1)).toEqual({
      method: "sessions.list",
      params: expect.objectContaining({ agentId: "analyst", search: forked }),
    })
  })

  it("[CL1-WORKSPACE-026] forks a running Session through its last completed reply", async () => {
    const parent = "agent:analyst:main"
    const native = gateway({
      "agents.list": agentCatalog([
        { id: "analyst", name: "Analyst", kind: "agent" },
      ]),
      "sessions.create": { ok: true, key: "agent:analyst:forked" },
      "sessions.list": {
        sessions: [
          { key: parent, agentId: "analyst", hasActiveRun: true },
          { key: "agent:analyst:forked", agentId: "analyst" },
        ],
      },
    })
    const workspace = createOpenClawWorkspace({ client: native })

    await workspace.forkSession("analyst", parent)

    expect(native.requests).toContainEqual({
      method: "sessions.create",
      params: expect.objectContaining({
        fork: true,
        forkFrom: "last-completed",
        displayName: "Session (fork)",
      }),
    })
  })

  it("[CL1-WORKSPACE-030] reports a fork OpenClaw refused as refused, not as an outage", async () => {
    const refused = new OpenClawClientRequestError("rejected")
    const native = {
      request: wireRequest(async (method: string) => {
        if (method === "agents.list")
          return agentCatalog([
            { id: "analyst", name: "Analyst", kind: "agent" },
          ])
        if (method === "sessions.list")
          return {
            sessions: [{ key: "agent:analyst:main", agentId: "analyst" }],
          }
        // A parent past the size a fork copies is refused.
        throw refused
      }),
    }
    const workspace = createOpenClawWorkspace({ client: native })

    const error = await workspace
      .forkSession("analyst", "agent:analyst:main")
      .catch((cause: unknown) => cause)

    expect(error).toBeInstanceOf(OpenClawForkRefusedError)
    expect((error as Error).cause).toBe(refused)
  })

  it("[CL1-WORKSPACE-027] forks nothing of a Session the Agent does not own", async () => {
    const native = gateway({
      "agents.list": agentCatalog([
        { id: "analyst", name: "Analyst", kind: "agent" },
      ]),
      "sessions.list": {
        sessions: [{ key: "agent:other:main", agentId: "other" }],
      },
    })
    const workspace = createOpenClawWorkspace({ client: native })

    await expect(
      workspace.forkSession("analyst", "agent:other:main")
    ).rejects.toEqual(new OpenClawWorkspaceOwnershipError())
    expect(native.requests.map(({ method }) => method)).not.toContain(
      "sessions.create"
    )
  })

  it("[CL1-WORKSPACE-028] keeps spawned child Sessions out of the list and every lookup, and lists forks", async () => {
    const log = captureLogs()
    const native = gateway({
      "agents.list": agentCatalog([
        { id: "analyst", name: "Analyst", kind: "agent" },
      ]),
      "sessions.list": {
        sessions: [
          { key: "agent:analyst:main", agentId: "analyst" },
          // A fork names its parent too, but no spawn made it.
          {
            key: "agent:analyst:forked",
            agentId: "analyst",
            parentSessionKey: "agent:analyst:main",
            forkedFromParent: true,
            spawnDepth: 0,
          },
          {
            key: "agent:analyst:subagent:one",
            agentId: "analyst",
            spawnedBy: "agent:analyst:main",
            parentSessionKey: "agent:analyst:main",
            spawnDepth: 1,
          },
          {
            key: "agent:analyst:subagent:two",
            agentId: "analyst",
            spawnDepth: 2,
          },
          {
            key: "agent:analyst:subagent:three",
            agentId: "analyst",
            spawnedBy: "agent:analyst:main",
          },
        ],
      },
    })
    const workspace = createOpenClawWorkspace({
      client: native,
      log: log.logger,
    })

    const listed = await workspace.listSessions("analyst", 10, 0)

    expect(listed.sessions.map(({ id }) => id)).toEqual([
      "agent:analyst:main",
      "agent:analyst:forked",
    ])
    expect(listed.total).toBe(2)
    for (const child of [
      "agent:analyst:subagent:one",
      "agent:analyst:subagent:two",
      "agent:analyst:subagent:three",
    ])
      await expect(workspace.getSession("analyst", child)).rejects.toEqual(
        new OpenClawWorkspaceOwnershipError()
      )
    await expect(
      workspace.forkSession("analyst", "agent:analyst:subagent:one")
    ).rejects.toEqual(new OpenClawWorkspaceOwnershipError())
    // A child is another Session's, not a row the list could not read.
    expect(log.records()).toEqual([])
  })

  it("[CL1-WORKSPACE-029] reads a page holding only children as an empty list, not an outage", async () => {
    const native = gateway({
      "agents.list": agentCatalog([
        { id: "analyst", name: "Analyst", kind: "agent" },
      ]),
      "sessions.list": {
        sessions: [
          {
            key: "agent:analyst:subagent:one",
            agentId: "analyst",
            spawnedBy: "agent:analyst:main",
            spawnDepth: 1,
          },
        ],
      },
    })
    const workspace = createOpenClawWorkspace({ client: native })

    await expect(workspace.listSessions("analyst", 10, 0)).resolves.toEqual({
      sessions: [],
      total: 0,
      limit: 10,
      offset: 0,
    })
  })

  it("[CL1-WORKSPACE-011] projects native pin and read state only when a Session row proves it, read state only under its contract", async () => {
    const native = gateway({
      "agents.list": agentCatalog([
        { id: "analyst", name: "Analyst", kind: "agent" },
      ]),
      "sessions.list": {
        sessions: [
          {
            key: "agent:analyst:pinned",
            agentId: "analyst",
            label: "Pinned",
            pinned: true,
            unread: true,
            updatedAt: 2,
          },
          {
            key: "agent:analyst:untracked",
            agentId: "analyst",
            label: "Untracked",
            updatedAt: 1,
          },
        ],
      },
    })
    const workspace = createOpenClawWorkspace({
      client: native,
      readState: () => true,
    })

    const page = await workspace.listSessions("analyst", 50, 0)

    expect(page.sessions[0]).toMatchObject({
      id: "agent:analyst:pinned",
      pinned: true,
      unread: true,
    })
    expect(page.sessions[1]).not.toHaveProperty("pinned")
    expect(page.sessions[1]).not.toHaveProperty("unread")
    // A Gateway outside the acknowledgement contract reports no read state.
    const uncontracted = createOpenClawWorkspace({ client: native })
    const listed = await uncontracted.listSessions("analyst", 50, 0)
    expect(listed.sessions[0]).toMatchObject({ pinned: true })
    expect(listed.sessions[0]).not.toHaveProperty("unread")
  })

  it("[CL1-WORKSPACE-011b] projects native channel as platform and omits platform when channel is absent or unrecognised", async () => {
    const native = gateway({
      "agents.list": agentCatalog([
        { id: "analyst", name: "Analyst", kind: "agent" },
      ]),
      "sessions.list": {
        sessions: [
          {
            key: "agent:analyst:from-telegram",
            agentId: "analyst",
            label: "Telegram",
            channel: "telegram",
            updatedAt: 3,
          },
          {
            key: "agent:analyst:from-whatsapp-cloud",
            agentId: "analyst",
            label: "WhatsApp Cloud",
            channel: "whatsapp_cloud",
            updatedAt: 2,
          },
          {
            key: "agent:analyst:no-channel",
            agentId: "analyst",
            label: "AOS native",
            updatedAt: 1,
          },
        ],
      },
    })
    const workspace = createOpenClawWorkspace({ client: native })

    const page = await workspace.listSessions("analyst", 50, 0)

    expect(page.sessions[0]).toMatchObject({
      id: "agent:analyst:from-telegram",
      platform: "telegram",
    })
    expect(page.sessions[1]).toMatchObject({
      id: "agent:analyst:from-whatsapp-cloud",
      platform: "whatsapp",
    })
    expect(page.sessions[2]).not.toHaveProperty("platform")
  })

  it("[CL1-WORKSPACE-012] verifies exact Session ownership before any native mutation", async () => {
    const native = gateway({
      "agents.list": agentCatalog([
        { id: "analyst", name: "Analyst", kind: "agent" },
      ]),
      "sessions.list": {
        sessions: [{ key: "agent:other:main", agentId: "other" }],
      },
    })
    const workspace = createOpenClawWorkspace({ client: native })

    await expect(
      workspace.updateSession("analyst", "agent:other:main", {
        archived: true,
      })
    ).rejects.toEqual(new OpenClawWorkspaceOwnershipError())
    await expect(
      workspace.deleteSession("analyst", "agent:other:main")
    ).rejects.toEqual(new OpenClawWorkspaceOwnershipError())
    expect(
      native.requests.some(
        (request) =>
          request.method !== "agents.list" && request.method !== "sessions.list"
      )
    ).toBe(false)
  })

  it("[CL1-WORKSPACE-014] projects a Session's native creation time", async () => {
    const workspace = createOpenClawWorkspace({
      client: gateway({
        "agents.list": agentCatalog([{ id: "agent-a", kind: "agent" }]),
        "sessions.list": {
          sessions: [
            { key: "agent:agent-a:one", agentId: "agent-a", createdAt: 1_000 },
            { key: "agent:agent-a:two", agentId: "agent-a" },
          ],
        },
      }),
    })

    const page = await workspace.listSessions("agent-a", 10, 0)

    expect(page.sessions[0]).toMatchObject({
      createdAt: "1970-01-01T00:00:01.000Z",
    })
    expect(page.sessions[1]).not.toHaveProperty("createdAt")
  })
})

/** Looks like a credential so any leak of the config payload is visible. */
const SECRET = "sk-sentinel-0000-do-not-leak"

type NativeAgent = {
  id: string
  kind: "agent"
  identity?: { avatar?: string; name?: string }
}

/**
 * A gateway whose `config.patch` behaves like OpenClaw 2026.10.2's
 * (`src/config/merge-patch.ts`): it merges the one Agent entry by id, so a
 * later `agents.list` shows the stored avatar.
 */
function configuredGateway(input: {
  agents: NativeAgent[]
  configured: string[]
  applyPatch?: boolean
  config?: unknown
}) {
  const requests: Array<{ method: string; params: unknown }> = []
  let agents = input.agents
  // The authored entries, in configured order, as `config.get` serves them,
  // and the hash a reorder moves on.
  let configured: Array<{
    id: string
    identity: { name: string }
    description?: string
  }> = input.configured.map((id) => ({ id, identity: { name: SECRET } }))
  let hash = 1
  return {
    /** Another writer changed the config after it was read. */
    changeConfig: () => {
      hash += 1
    },
    requests,
    methods: () => requests.map((request) => request.method),
    request: wireRequest(async (method: string, params: unknown) => {
      requests.push({ method, params })
      if (method === "agents.list") return agentCatalog(agents)
      if (method === "config.get")
        return (
          input.config ?? {
            path: `/private/${SECRET}/openclaw.json`,
            exists: true,
            raw: `{ gateway: { auth: { token: "${SECRET}" } } }`,
            valid: true,
            hash: `hash-${hash}`,
            sourceConfig: {
              gateway: { auth: { token: SECRET } },
              agents: { list: configured },
            },
            config: { gateway: { auth: { token: SECRET } } },
          }
        )
      if (
        method === "config.patch" &&
        (params as { replacePaths?: string[] }).replacePaths !== undefined
      ) {
        const { raw, baseHash } = params as { raw: string; baseHash: string }
        if (baseHash !== `hash-${hash}`)
          throw new OpenClawClientRequestError("rejected", false, {
            cause: new Error(
              "config changed since last load; re-run config.get and retry"
            ),
          })
        configured = (
          JSON.parse(raw) as { agents: { list: typeof configured } }
        ).agents.list
        hash += 1
        return { ok: true }
      }
      if (method === "config.patch") {
        const { raw, baseHash } = params as { raw: string; baseHash: string }
        if (baseHash !== `hash-${hash}`)
          throw new OpenClawClientRequestError("rejected", false, {
            cause: new Error(
              "config changed since last load; re-run config.get and retry"
            ),
          })
        const patch = JSON.parse(raw) as {
          agents: {
            list: Array<{
              id: string
              description?: string | null
              identity?: { avatar?: string | null; name?: string }
            }>
          }
        }
        const entry = patch.agents.list[0]!
        if (input.applyPatch === false) return { ok: true }
        hash += 1
        // The entry's own description, merged by id; null deletes it.
        if (entry.description !== undefined) {
          configured = configured.map((stored) => {
            if (stored.id !== entry.id) return stored
            const rest = { id: stored.id, identity: stored.identity }
            return entry.description === null
              ? rest
              : { ...rest, description: entry.description }
          })
          return { ok: true }
        }
        // `agents.list` shows the entry's identity name as the Agent's.
        const name = entry.identity?.name
        if (name !== undefined) {
          agents = agents.map((agent) =>
            agent.id !== entry.id
              ? agent
              : { ...agent, identity: { ...agent.identity, name } }
          )
          return { ok: true }
        }
        if (entry.identity?.avatar !== undefined)
          agents = agents.map((agent) =>
            agent.id !== entry.id
              ? agent
              : entry.identity!.avatar === null
                ? { id: agent.id, kind: agent.kind }
                : { ...agent, identity: { avatar: entry.identity!.avatar! } }
          )
        return { ok: true }
      }
      throw new Error(`Unexpected method ${method} ${SECRET}`)
    }),
  }
}

async function rejection(promise: Promise<unknown>) {
  try {
    await promise
  } catch (error) {
    return error as Error
  }
  throw new Error("expected a rejection")
}

function leaks(value: unknown) {
  const text =
    value instanceof Error
      ? `${value.name} ${value.message} ${value.stack ?? ""} ${JSON.stringify(value)}`
      : JSON.stringify(value)
  return text.includes(SECRET) || text.includes("hash-1")
}

describe("OpenClaw Agent avatars", () => {
  it("[CL1-WORKSPACE-015] reads only a token avatar and lets only a configured Agent edit it", async () => {
    const native = configuredGateway({
      agents: [
        { id: "agent-a", kind: "agent", identity: { avatar: "ring/blue" } },
        { id: "agent-b", kind: "agent", identity: { avatar: "avatars/b.png" } },
        { id: "main", kind: "agent" },
      ],
      // The implicit default `main` has no entry of its own.
      configured: ["agent-a", "agent-b"],
    })
    const workspace = createOpenClawWorkspace({ client: native })

    const catalog = await workspace.listAgents()

    expect(
      catalog.agents.map((agent) => ({
        id: agent.summary.id,
        avatar:
          agent.summary.kind === "ready" ? agent.summary.avatar : undefined,
        avatarEditable: agent.avatarEditable,
      }))
    ).toEqual([
      { id: "agent-a", avatar: "ring/blue", avatarEditable: true },
      { id: "agent-b", avatar: undefined, avatarEditable: true },
      { id: "main", avatar: undefined, avatarEditable: false },
    ])
    expect(leaks(catalog)).toBe(false)
  })

  it("[CL1-WORKSPACE-016] keeps the catalog readable and non-editable when the config read fails or is unusable", async () => {
    for (const config of [
      { valid: false, hash: "hash-1", raw: SECRET, sourceConfig: {} },
      {
        hash: "hash-1",
        sourceConfig: { agents: { list: [{ name: SECRET }] } },
      },
      { sourceConfig: { agents: { list: SECRET } } },
      SECRET,
    ]) {
      const workspace = createOpenClawWorkspace({
        client: configuredGateway({
          agents: [{ id: "agent-a", kind: "agent" }],
          configured: ["agent-a"],
          config,
        }),
      })
      const catalog = await workspace.listAgents()
      expect(catalog.agents.map((agent) => agent.avatarEditable)).toEqual([
        false,
      ])
      expect(leaks(catalog)).toBe(false)
    }

    const failing = createOpenClawWorkspace({
      client: {
        request: wireRequest(async (method: string) => {
          if (method === "config.get") throw new Error(`denied ${SECRET}`)
          return agentCatalog([{ id: "agent-a", kind: "agent" }])
        }),
      },
    })
    const catalog = await failing.listAgents()
    expect(catalog.agents.map((agent) => agent.avatarEditable)).toEqual([false])
    expect(leaks(catalog)).toBe(false)
  })

  it("[CL1-WORKSPACE-017] writes exactly one Agent's avatar against the read config hash and confirms it", async () => {
    const native = configuredGateway({
      agents: [
        { id: "agent-a", kind: "agent", identity: { avatar: "ring/blue" } },
        { id: "agent-b", kind: "agent" },
      ],
      configured: ["agent-a", "agent-b"],
    })
    const workspace = createOpenClawWorkspace({ client: native })
    const before = await workspace.listAgents()
    native.requests.length = 0

    const result = await workspace.updateAgent(
      "agent-a",
      { avatar: "ring/green" },
      before.agents[0]!.revision
    )

    expect(native.methods()).toEqual([
      "agents.list",
      "config.get",
      "config.patch",
      "agents.list",
      "config.get",
    ])
    expect(native.requests[2]!.params).toEqual({
      raw: JSON.stringify({
        agents: {
          list: [{ id: "agent-a", identity: { avatar: "ring/green" } }],
        },
      }),
      baseHash: "hash-1",
    })
    expect(result.agent).toMatchObject({
      summary: { id: "agent-a", avatar: "ring/green" },
      avatarEditable: true,
    })
    expect(result.revision).not.toBe(before.revision)
    expect(leaks(result)).toBe(false)

    native.requests.length = 0
    const cleared = await workspace.updateAgent(
      "agent-a",
      { avatar: null },
      result.agent.revision
    )
    expect(
      JSON.parse((native.requests[2]!.params as { raw: string }).raw)
    ).toEqual({
      agents: { list: [{ id: "agent-a", identity: { avatar: null } }] },
    })
    expect(cleared.agent.summary).not.toHaveProperty("avatar")

    // Clearing when the agent vanishes after the patch must throw unavailable,
    // not a schema validation error.
    let vanishPatchSent = false
    const vanishBase = configuredGateway({
      agents: [
        { id: "agent-a", kind: "agent", identity: { avatar: "ring/blue" } },
      ],
      configured: ["agent-a"],
    })
    const vanishClient = {
      request: wireRequest(async (method: string, params: unknown) => {
        if (method === "agents.list" && vanishPatchSent)
          return {
            defaultId: "agent-a",
            mainKey: "main",
            scope: "global",
            agents: [],
          }
        if (method === "config.patch") {
          vanishPatchSent = true
          return vanishBase.request(method, params)
        }
        return vanishBase.request(method, params)
      }),
    }
    const vanishWs = createOpenClawWorkspace({ client: vanishClient })
    const vanishRevision = (await vanishWs.listAgents()).agents[0]!.revision
    await expect(
      vanishWs.updateAgent("agent-a", { avatar: null }, vanishRevision)
    ).rejects.toBeInstanceOf(OpenClawWorkspaceUnavailableError)
  })

  it("[CL1-WORKSPACE-018] refuses an update outside the avatar rule and writes nothing", async () => {
    const native = configuredGateway({
      agents: [
        { id: "agent-a", kind: "agent" },
        { id: "main", kind: "agent" },
      ],
      configured: ["agent-a"],
    })
    const workspace = createOpenClawWorkspace({ client: native })
    const catalog = await workspace.listAgents()
    const revisionOf = (id: string) =>
      catalog.agents.find((agent) => agent.summary.id === id)!.revision
    native.requests.length = 0

    // A patch that touches visibility, the mute, or the position is
    // unsupported as a whole, so none is dropped beside an avatar written.
    for (const patch of [
      { visibility: "hidden" as const },
      { visibility: "visible" as const, avatar: "ring/blue" },
      { muted: true },
      { avatar: "ring/blue", muted: false },
      // A move is its own write, so it travels alone.
      { avatar: "ring/blue", position: 1 },
      { muted: true, position: 0 },
      { position: -1 },
      // OpenClaw keeps no archive for an Agent.
      { archived: true },
    ]) {
      const error = await rejection(
        workspace.updateAgent("agent-a", patch, revisionOf("agent-a"))
      )
      expect(error).toBeInstanceOf(ServerAgentUpdateUnsupportedError)
    }
    expect(native.requests).toEqual([])

    const error = await rejection(
      workspace.updateAgent("main", { avatar: "ring/blue" }, revisionOf("main"))
    )
    expect(error).toBeInstanceOf(ServerAgentUpdateUnsupportedError)
    expect(leaks(error)).toBe(false)
    await expect(
      workspace.updateAgent("agent-z", { avatar: "ring/blue" }, "any")
    ).rejects.toBeInstanceOf(OpenClawWorkspaceOwnershipError)
    expect(native.methods()).not.toContain("config.patch")
  })

  it("[CL1-WORKSPACE-021] sends no native request for a malformed avatar reaching the workspace directly", async () => {
    const native = configuredGateway({
      agents: [{ id: "agent-a", kind: "agent" }],
      configured: ["agent-a"],
    })
    const workspace = createOpenClawWorkspace({ client: native })

    for (const avatar of ["Not A Token", "ring", "ring/blue/extra", 7])
      await expect(
        workspace.updateAgent(
          "agent-a",
          { avatar } as unknown as AgentUpdatePatch,
          "any"
        )
      ).rejects.toBeInstanceOf(ServerAgentUpdateUnsupportedError)
    expect(native.requests).toEqual([])
  })

  it("[CL1-WORKSPACE-022] reads each authored Agent's position from the configured order and moves one, sending every entry back unchanged", async () => {
    const native = configuredGateway({
      agents: [
        { id: "agent-a", kind: "agent" },
        { id: "agent-b", kind: "agent" },
        { id: "agent-c", kind: "agent" },
        { id: "main", kind: "agent" },
      ],
      configured: ["agent-a", "agent-b", "agent-c"],
    })
    const workspace = createOpenClawWorkspace({ client: native })
    const places = (
      catalog: Awaited<ReturnType<typeof workspace.listAgents>>
    ) =>
      Object.fromEntries(
        catalog.agents.map(({ summary, position, positionEditable }) => [
          summary.id,
          { position, positionEditable },
        ])
      )
    const before = await workspace.listAgents()
    expect(places(before)).toEqual({
      "agent-a": { position: 0, positionEditable: true },
      "agent-b": { position: 1, positionEditable: true },
      "agent-c": { position: 2, positionEditable: true },
      // The implicit default Agent has no authored entry, so no place.
      main: { position: undefined, positionEditable: false },
    })
    const revisionOf = (id: string) =>
      before.agents.find(({ summary }) => summary.id === id)!.revision
    native.requests.length = 0

    const moved = await workspace.updateAgent(
      "agent-c",
      { position: 0 },
      revisionOf("agent-c")
    )

    const patch = native.requests.find(
      ({ method }) => method === "config.patch"
    )!.params as { raw: string; baseHash: string; replacePaths: string[] }
    expect(patch.baseHash).toBe("hash-1")
    expect(patch.replacePaths).toEqual(["agents.list"])
    expect(JSON.parse(patch.raw)).toEqual({
      agents: {
        list: ["agent-c", "agent-a", "agent-b"].map((id) => ({
          id,
          identity: { name: SECRET },
        })),
      },
    })
    expect(moved.agent).toMatchObject({
      summary: { id: "agent-c", position: 0 },
      position: 0,
    })
    expect(leaks(moved)).toBe(false)
    expect(places(await workspace.listAgents())).toMatchObject({
      "agent-c": { position: 0 },
      "agent-a": { position: 1 },
      "agent-b": { position: 2 },
    })

    // A place past the end is the last one.
    const clamped = await workspace.updateAgent(
      "agent-c",
      { position: 99 },
      revisionOf("agent-c")
    )
    expect(clamped.agent.position).toBe(2)

    // Already there: confirmed without a write.
    native.requests.length = 0
    await workspace.updateAgent(
      "agent-c",
      { position: 7 },
      revisionOf("agent-c")
    )
    expect(native.methods()).not.toContain("config.patch")

    // The implicit default Agent cannot take a place.
    const refused = await rejection(
      workspace.updateAgent("main", { position: 0 }, revisionOf("main"))
    )
    expect(refused).toBeInstanceOf(ServerAgentUpdateUnsupportedError)
    expect(native.methods()).not.toContain("config.patch")
  })

  it("[CL1-WORKSPACE-023] refuses a move as a conflict when the config changed after it was read", async () => {
    const native = configuredGateway({
      agents: [
        { id: "agent-a", kind: "agent" },
        { id: "agent-b", kind: "agent" },
      ],
      configured: ["agent-a", "agent-b"],
    })
    const workspace = createOpenClawWorkspace({
      client: {
        request: wireRequest(async (method: string, params: unknown) => {
          // Another writer lands between this move's read and its write.
          if (method === "config.patch") native.changeConfig()
          return native.request(method, params)
        }),
      },
    })
    const revision = (await workspace.listAgents()).agents.find(
      ({ summary }) => summary.id === "agent-b"
    )!.revision

    const error = await rejection(
      workspace.updateAgent("agent-b", { position: 0 }, revision)
    )

    expect(error).toBeInstanceOf(OpenClawWorkspaceRevisionConflictError)
    expect(leaks(error)).toBe(false)
  })

  it("[CL1-WORKSPACE-024] reads and writes an authored entry's description and identity name, never its id", async () => {
    const native = configuredGateway({
      agents: [
        { id: "agent-a", kind: "agent" },
        { id: "main", kind: "agent" },
      ],
      configured: ["agent-a"],
    })
    const workspace = createOpenClawWorkspace({ client: native })
    const entryOf = async (id: string) =>
      (await workspace.listAgents()).agents.find(
        ({ summary }) => summary.id === id
      )!
    const before = await entryOf("agent-a")
    expect(before).toMatchObject({
      descriptionEditable: true,
      displayNameEditable: true,
    })
    expect(before.summary).not.toHaveProperty("description")
    expect(await entryOf("main")).toMatchObject({
      descriptionEditable: false,
      displayNameEditable: false,
    })
    const rawPatches = () =>
      native.requests
        .filter(({ method }) => method === "config.patch")
        .map(({ params }) => params as { raw: string; baseHash: string })
    native.requests.length = 0

    const described = await workspace.updateAgent(
      "agent-a",
      { description: "Finds primary sources" },
      before.revision
    )
    expect(described.agent.summary.description).toBe("Finds primary sources")
    const renamed = await workspace.updateAgent(
      "agent-a",
      { displayName: "Researcher" },
      described.agent.revision
    )
    expect(renamed.agent.summary).toMatchObject({
      id: "agent-a",
      name: "Researcher",
    })
    const cleared = await workspace.updateAgent(
      "agent-a",
      { description: "" },
      renamed.agent.revision
    )
    expect(cleared.agent.summary).not.toHaveProperty("description")

    expect(
      rawPatches().map(({ raw, baseHash }) => [JSON.parse(raw), baseHash])
    ).toEqual([
      [
        {
          agents: {
            list: [{ id: "agent-a", description: "Finds primary sources" }],
          },
        },
        "hash-1",
      ],
      [
        {
          agents: {
            list: [{ id: "agent-a", identity: { name: "Researcher" } }],
          },
        },
        "hash-2",
      ],
      [{ agents: { list: [{ id: "agent-a", description: null }] } }, "hash-3"],
    ])
    expect(leaks(cleared)).toBe(false)

    // Each travels alone, and the implicit default Agent takes neither.
    native.requests.length = 0
    for (const [agentId, patch] of [
      ["agent-a", { description: "x", displayName: "y" }],
      ["agent-a", { description: "x", avatar: "ring/blue" }],
      ["agent-a", { displayName: "   " }],
      ["main", { description: "x" }],
      ["main", { displayName: "Main" }],
    ] as const) {
      const error = await rejection(
        workspace.updateAgent(agentId, patch, (await entryOf(agentId)).revision)
      )
      expect(error).toBeInstanceOf(ServerAgentUpdateUnsupportedError)
    }
    expect(native.methods()).not.toContain("config.patch")
  })

  it("[CL1-WORKSPACE-019] rejects a stale Agent revision before reading the config", async () => {
    const native = configuredGateway({
      agents: [{ id: "agent-a", kind: "agent" }],
      configured: ["agent-a"],
    })
    const workspace = createOpenClawWorkspace({ client: native })

    const error = await rejection(
      workspace.updateAgent("agent-a", { avatar: "ring/blue" }, "stale")
    )

    expect(error).toBeInstanceOf(OpenClawWorkspaceRevisionConflictError)
    expect(native.methods()).toEqual(["agents.list"])
  })

  it("[CL1-WORKSPACE-020] reports an unconfirmed or unhashed write as unavailable without leaking the config", async () => {
    const unconfirmed = configuredGateway({
      agents: [{ id: "agent-a", kind: "agent" }],
      configured: ["agent-a"],
      applyPatch: false,
    })
    const workspace = createOpenClawWorkspace({ client: unconfirmed })
    const { agents } = await workspace.listAgents()
    const error = await rejection(
      workspace.updateAgent(
        "agent-a",
        { avatar: "ring/blue" },
        agents[0]!.revision
      )
    )
    expect(error).toBeInstanceOf(OpenClawWorkspaceUnavailableError)
    expect(leaks(error)).toBe(false)

    const unhashed = configuredGateway({
      agents: [{ id: "agent-a", kind: "agent" }],
      configured: ["agent-a"],
      config: {
        valid: true,
        raw: SECRET,
        sourceConfig: { agents: { list: [{ id: "agent-a" }] } },
      },
    })
    const other = createOpenClawWorkspace({ client: unhashed })
    const current = await other.listAgents()
    const missingHash = await rejection(
      other.updateAgent(
        "agent-a",
        { avatar: "ring/blue" },
        current.agents[0]!.revision
      )
    )
    expect(missingHash).toBeInstanceOf(OpenClawWorkspaceUnavailableError)
    expect(leaks(missingHash)).toBe(false)
    expect(unhashed.methods()).not.toContain("config.patch")
  })
})
