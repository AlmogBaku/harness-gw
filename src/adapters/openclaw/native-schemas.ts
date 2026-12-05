import {
  AgentSummarySchema,
  AgentsListParamsSchema,
  AgentsListResultSchema,
  ArtifactsDownloadParamsSchema,
  ChatHistoryParamsSchema,
  ConfigGetParamsSchema,
  ConfigPatchParamsSchema,
  ModelsListParamsSchema,
  SessionToolOverridesSchema,
  SessionsCreateParamsSchema,
  SessionsCreateResultSchema,
  SessionsDeleteParamsSchema,
  SessionsListParamsSchema,
  SessionsPatchParamsSchema,
} from "@openclaw/gateway-protocol"
import { ArtifactsDownloadResultSchema } from "@openclaw/gateway-protocol/schema"
import { Value } from "typebox/value"

const MAX_NATIVE_COLLECTION = 1_000
const MAX_NATIVE_STRING = 1_000_000
const MAX_NATIVE_BYTES = 2_000_000
const MAX_NATIVE_NODES = 20_000
const MAX_NATIVE_DEPTH = 32

export class OpenClawNativePayloadError extends Error {
  constructor() {
    super("OpenClaw returned an invalid native payload")
    this.name = "OpenClawNativePayloadError"
  }
}

export type OpenClawAgent = Readonly<{
  id: string
  name?: string
  kind?: "agent" | "system"
  createdVia?: "operator" | "agent" | "claw"
  creatorAgentId?: string | null
  identity?: Readonly<{ name?: string; avatar?: string }>
  /** The folder the Agent's Sessions run in. */
  workspace?: string
}>

/** A Session's sparse tool overlay, exactly as the native schema defines it. */
export type OpenClawToolOverrides = Readonly<{
  mcpServers?: Readonly<Record<string, boolean>>
  mcpToolsDeny?: Readonly<Record<string, readonly string[]>>
  skills?: Readonly<Record<string, boolean>>
  webSearch?: boolean
}>

export type OpenClawSession = Readonly<{
  key: string
  agentId?: string
  label?: string
  displayName?: string
  archived?: boolean
  pinned?: boolean
  unread?: boolean
  /** External channel the Session came from (e.g. "whatsapp", "slack"). */
  channel?: string
  createdAt?: number
  updatedAt?: number
  lastInteractionAt?: number
  hasActiveRun?: boolean
  activeRunIds?: readonly string[] | null
  sessionId?: string
  model?: string
  modelProvider?: string
  totalTokens?: number
  contextTokens?: number
  /** `SessionRowSchema.estimatedCostUsd`: what the Session has cost so far. */
  estimatedCostUsd?: number
  toolOverrides?: OpenClawToolOverrides
  /** The Session whose run spawned this one, for a spawned child Session. */
  spawnedBy?: string
  /** How many spawns deep the Session is; a top-level Session is at 0. */
  spawnDepth?: number
  /** `SessionRowSchema.status`: how the Session's last run stands. */
  status?: string
}>

/**
 * Whether a `sessions.list` row is a child Session some run spawned, by the
 * spawn's own markers. A fork names its parent in `parentSessionKey` as a
 * child does, so that link marks nothing.
 */
export function isSpawnedSession(
  row: Readonly<{ spawnedBy?: unknown; spawnDepth?: unknown }>
) {
  return (
    (typeof row.spawnedBy === "string" && row.spawnedBy.length > 0) ||
    (typeof row.spawnDepth === "number" && row.spawnDepth >= 1)
  )
}

export type OpenClawCreatedSession = Readonly<{
  key: string
  sessionId?: string
  runStarted?: boolean
}>

export type OpenClawHistory = Readonly<{
  messages: readonly unknown[]
  inFlightRun?: Readonly<{ runId: string; text?: string }> | null
  sessionInfo?: Readonly<{
    hasActiveRun?: boolean
    activeRunIds?: readonly string[]
  }>
}>

export type OpenClawModels = Readonly<{
  models: readonly Readonly<{
    id: string
    name: string
    provider: string
    available?: boolean
    contextWindow?: number
    contextTokens?: number
  }>[]
}>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function string(value: unknown, max = 4_096) {
  return typeof value === "string" && value.length > 0 && value.length <= max
    ? value
    : undefined
}

function integer(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined
}

function stringList(value: unknown) {
  if (!Array.isArray(value) || value.length > MAX_NATIVE_COLLECTION) return
  const values = value.map((candidate) => string(candidate, 4_096))
  return values.every((candidate) => candidate !== undefined)
    ? (values as string[])
    : undefined
}

function official<T>(schema: object, value: T): T {
  if (!Value.Check(schema, value)) throw new OpenClawNativePayloadError()
  return value
}

function boundedNativeValue(value: unknown, maxRows: number) {
  if (!Number.isInteger(maxRows) || maxRows < 1)
    throw new OpenClawNativePayloadError()
  let bytes = 0
  let nodes = 0
  const seen = new WeakSet<object>()
  const visit = (value: unknown, depth: number): void => {
    if (depth > MAX_NATIVE_DEPTH || ++nodes > MAX_NATIVE_NODES)
      throw new OpenClawNativePayloadError()
    if (typeof value === "string") {
      bytes += Buffer.byteLength(value, "utf8")
      if (bytes > MAX_NATIVE_BYTES) throw new OpenClawNativePayloadError()
      return
    }
    if (value === null || typeof value !== "object") return
    if (seen.has(value)) throw new OpenClawNativePayloadError()
    seen.add(value)
    if (Array.isArray(value)) {
      if (value.length > Math.max(maxRows, MAX_NATIVE_COLLECTION))
        throw new OpenClawNativePayloadError()
      for (const item of value) visit(item, depth + 1)
      return
    }
    for (const [key, item] of Object.entries(value)) {
      bytes += Buffer.byteLength(key, "utf8")
      if (bytes > MAX_NATIVE_BYTES) throw new OpenClawNativePayloadError()
      visit(item, depth + 1)
    }
  }
  visit(value, 0)
}

export function openClawAgentsParams() {
  return official(AgentsListParamsSchema, {})
}

export function openClawSessionsParams(
  agentId: string,
  limit: number,
  offset: number
) {
  return official(SessionsListParamsSchema, {
    agentId,
    limit,
    offset,
    sortBy: "updatedAt" as const,
    configuredAgentsOnly: true,
    includeDerivedTitles: true,
  })
}

/** The MCP server name the `aos-ui` tools are configured under in OpenClaw. */
export const AOS_MCP_SERVER = "aos-ui"

export function openClawCreateSessionParams(agentId: string) {
  return official(SessionsCreateParamsSchema, {
    agentId,
    toolOverrides: { mcpServers: { [AOS_MCP_SERVER]: true } },
  })
}

/** The longest title `sessions.create` takes as a `displayName`. */
const MAX_DISPLAY_NAME = 500

/**
 * A fork of `parentSessionKey` through `sessions.create`. A running parent
 * forks only through its last completed reply. The fork inherits no title, so
 * it is given one, as a `displayName`: a `label` belongs to one Session alone.
 * Overrides the call names replace the inherited ones, so it restates the
 * parent's with the `aos-ui` server enabled. `idempotencyKey` keeps a create
 * that is sent twice one fork.
 */
export function openClawForkSessionParams(
  agentId: string,
  parentSessionKey: string,
  parent: Readonly<{
    running: boolean
    title: string
    toolOverrides: OpenClawToolOverrides | undefined
  }>,
  idempotencyKey: string
) {
  return official(SessionsCreateParamsSchema, {
    agentId,
    parentSessionKey,
    fork: true,
    ...(parent.running ? { forkFrom: "last-completed" as const } : {}),
    displayName: `${parent.title} (fork)`.slice(0, MAX_DISPLAY_NAME),
    toolOverrides: aosToolOverrides(parent.toolOverrides),
    idempotencyKey,
  })
}

/** Whether a Session's overlay already enables the `aos-ui` MCP server. */
export function enablesAosTools(overrides: OpenClawToolOverrides | undefined) {
  return overrides?.mcpServers?.[AOS_MCP_SERVER] === true
}

/**
 * The patch that enables the `aos-ui` MCP server for one Session. A native
 * patch replaces the whole overlay, so it keeps every other override and
 * applies only while the overlay is still the one it was built from.
 */
export function aosToolsPatch(
  current: OpenClawToolOverrides | undefined
): OpenClawSessionPatch {
  return {
    toolOverrides: aosToolOverrides(current),
    expectedToolOverrides: current ?? null,
  }
}

/** `current` with the `aos-ui` MCP server enabled and every other override kept. */
function aosToolOverrides(
  current: OpenClawToolOverrides | undefined
): OpenClawToolOverrides {
  return {
    ...current,
    mcpServers: { ...current?.mcpServers, [AOS_MCP_SERVER]: true },
  }
}

/** Exactly one proven native Session change; the gateway owns its side effects. */
export type OpenClawSessionPatch =
  | Readonly<{ label: string }>
  | Readonly<{ archived: boolean }>
  | Readonly<{ pinned: boolean }>
  | Readonly<{ unread: boolean }>
  | Readonly<{
      toolOverrides: OpenClawToolOverrides
      expectedToolOverrides: OpenClawToolOverrides | null
    }>

export function openClawPatchSessionParams(
  agentId: string,
  sessionKey: string,
  patch: OpenClawSessionPatch
) {
  return official(SessionsPatchParamsSchema, {
    agentId,
    key: sessionKey,
    ...patch,
  })
}

export function openClawConfigGetParams() {
  return official(ConfigGetParamsSchema, {})
}

/**
 * Writes one Agent's avatar and nothing else. The gateway merges
 * `agents.list` by id and deep-merges the entry, and `null` deletes the key.
 * OpenClaw 2026.10.2 (`src/config/merge-patch.ts`, `config.patch` in
 * `src/gateway/server-methods/config.ts`) also refuses a patch that would drop
 * an array entry unless `replacePaths` names it, which this never sends, and
 * applies an `agents` change without a restart.
 */
export function openClawAgentAvatarPatchParams(
  agentId: string,
  avatar: string | null,
  baseHash: string
) {
  return official(ConfigPatchParamsSchema, {
    raw: JSON.stringify({
      agents: { list: [{ id: agentId, identity: { avatar } }] },
    }),
    baseHash,
  })
}

/**
 * What the gateway keeps from `config.get`: its hash and the ids with their own
 * authored `agents.list` entry, in their configured order. The payload carries
 * credentials, so nothing else survives this call, and an unusable payload
 * reads as no entries.
 */
export type OpenClawConfiguredAgents = Readonly<{
  hash: string | undefined
  agentIds: ReadonlySet<string>
  /** The authored ids in `agents.list` order: an Agent's position is its index. */
  order: readonly string[]
  /**
   * Each authored entry's own `description`, which `agents.list` does not
   * carry. An operator's text, not a credential, so the reduced read keeps it.
   */
  descriptions: ReadonlyMap<string, string>
}>

/**
 * The authored `agents.list` of a `config.get` payload, as stored, and its
 * ids, or `undefined` for a list the gateway cannot address by id: one too
 * long, with an entry that has no id, or with an id twice.
 */
function configuredList(value: unknown) {
  if (!isRecord(value) || value.valid === false) return undefined
  const agents = isRecord(value.sourceConfig)
    ? value.sourceConfig.agents
    : undefined
  const list = isRecord(agents) ? agents.list : undefined
  if (!Array.isArray(list) || list.length > MAX_NATIVE_COLLECTION)
    return undefined
  const ids = list.map((entry) =>
    isRecord(entry) ? string(entry.id) : undefined
  )
  if (!ids.every((id) => id !== undefined) || new Set(ids).size !== ids.length)
    return undefined
  return { list: list as unknown[], ids: ids as string[] }
}

export function parseOpenClawConfiguredAgents(
  value: unknown
): OpenClawConfiguredAgents {
  const hash =
    isRecord(value) && value.valid !== false
      ? string(value.hash, 256)
      : undefined
  // A roster the gateway cannot merge by id is one the gateway never patches.
  const configured = configuredList(value)
  const ids = configured?.ids ?? []
  const descriptions = new Map<string, string>()
  configured?.list.forEach((entry, index) => {
    const description = isRecord(entry)
      ? string(entry.description)?.trim()
      : undefined
    if (description) descriptions.set(ids[index]!, description)
  })
  return { hash, agentIds: new Set(ids), order: ids, descriptions }
}

/**
 * Writes one authored entry's own `description`, or with `null` deletes the
 * key, against `baseHash`. Merged into `agents.list` by id, as the avatar is.
 */
export function openClawAgentDescriptionPatchParams(
  agentId: string,
  description: string | null,
  baseHash: string
) {
  return official(ConfigPatchParamsSchema, {
    raw: JSON.stringify({ agents: { list: [{ id: agentId, description }] } }),
    baseHash,
  })
}

/**
 * Writes one authored entry's `identity.name`, the name OpenClaw shows before
 * the entry's `name` and its id, against `baseHash`. The id never changes.
 */
export function openClawAgentDisplayNamePatchParams(
  agentId: string,
  name: string,
  baseHash: string
) {
  return official(ConfigPatchParamsSchema, {
    raw: JSON.stringify({
      agents: { list: [{ id: agentId, identity: { name } }] },
    }),
    baseHash,
  })
}

/**
 * Moves one Agent's authored entry to `position` in `agents.list`, clamped to
 * the list, shifting the entries between, and sends every entry back exactly
 * as `config.get` gave it: only the order changes. `replacePaths` lets the
 * list be replaced whole, which a merge by id cannot reorder, and `baseHash`
 * makes the write a compare-and-set: OpenClaw refuses it once the config has
 * changed. OpenClaw restores any value `config.get` redacted from the stored
 * config before it writes (`restoreRedactedValues` in `config.patch`).
 *
 * `config` is the whole `config.get` payload, which carries credentials: it is
 * read here and in the caller's memory alone, never logged or kept.
 * `undefined` when the Agent has no authored entry or the payload is
 * unusable; `unchanged` when the entry already sits there.
 */
export function openClawAgentOrderPatch(
  config: unknown,
  agentId: string,
  position: number
):
  | Readonly<{ index: number; params: ReturnType<typeof orderPatchParams> }>
  | Readonly<{ index: number; params: undefined }>
  | undefined {
  const configured = configuredList(config)
  const hash = isRecord(config) ? string(config.hash, 256) : undefined
  const from = configured?.ids.indexOf(agentId) ?? -1
  if (!configured || hash === undefined || from === -1) return undefined
  const index = Math.min(position, configured.list.length - 1)
  if (index === from) return { index, params: undefined }
  const list = [...configured.list]
  const [entry] = list.splice(from, 1)
  list.splice(index, 0, entry)
  return { index, params: orderPatchParams(list, hash) }
}

function orderPatchParams(list: unknown[], baseHash: string) {
  return official(ConfigPatchParamsSchema, {
    raw: JSON.stringify({ agents: { list } }),
    baseHash,
    replacePaths: ["agents.list"],
  })
}

/** OpenClaw's refusal of a `config.patch` whose `baseHash` is stale. */
export function isOpenClawStaleConfig(cause: unknown) {
  return (
    cause instanceof Error &&
    cause.message.startsWith("config changed since last load")
  )
}

export function openClawDeleteSessionParams(
  agentId: string,
  sessionKey: string
) {
  return official(SessionsDeleteParamsSchema, { agentId, key: sessionKey })
}

/** A search for one Session by key; the caller keeps only the exact match. */
export function openClawSessionSearchParams(
  agentId: string,
  sessionKey: string
) {
  return official(SessionsListParamsSchema, {
    agentId,
    search: sessionKey,
    limit: 100,
    offset: 0,
    sortBy: "updatedAt" as const,
    configuredAgentsOnly: true,
    includeDerivedTitles: true,
  })
}

export function openClawHistoryParams(
  agentId: string,
  sessionKey: string,
  limit: number,
  offset: number
) {
  return official(ChatHistoryParamsSchema, {
    agentId,
    sessionKey,
    limit,
    offset,
  })
}

export function openClawModelsParams(agentId: string, sessionKey: string) {
  return official(ModelsListParamsSchema, { agentId, sessionKey })
}

export function openClawArtifactDownloadParams(
  agentId: string,
  sessionKey: string,
  artifactId: string
) {
  return official(ArtifactsDownloadParamsSchema, {
    agentId,
    sessionKey,
    artifactId,
  })
}

export type OpenClawArtifactDownload = Readonly<{
  artifact: Readonly<{ title: string; mimeType?: string }>
  encoding?: "base64"
  data?: string
  url?: string
}>

export function parseOpenClawArtifactDownload(
  value: unknown
): OpenClawArtifactDownload {
  official(ArtifactsDownloadResultSchema, value)
  return value as OpenClawArtifactDownload
}

/**
 * The rows of an `agents.list` answer, its envelope checked. Each row is
 * checked where it is read, so one malformed Agent costs that Agent alone.
 */
export function openClawAgentRows(value: unknown): readonly unknown[] {
  boundedNativeValue(value, MAX_NATIVE_COLLECTION)
  if (!isRecord(value) || !Array.isArray(value.agents))
    throw new OpenClawNativePayloadError()
  official(AgentsListResultSchema, { ...value, agents: [] })
  if (value.agents.length > MAX_NATIVE_COLLECTION)
    throw new OpenClawNativePayloadError()
  return value.agents
}

/** One `agents.list` row, exactly as the official schema defines it. */
export function parseOpenClawAgent(value: unknown): OpenClawAgent {
  official(AgentSummarySchema, value)
  return value as OpenClawAgent
}

/**
 * The rows of a `sessions.list` answer, at most `maxRows`. Each row is checked
 * where it is read: a list drops a malformed row, a lookup refuses it.
 */
export function openClawSessionRows(
  value: unknown,
  maxRows: number
): readonly unknown[] {
  boundedNativeValue(value, maxRows)
  if (!isRecord(value) || !Array.isArray(value.sessions))
    throw new OpenClawNativePayloadError()
  if (value.sessions.length > maxRows) throw new OpenClawNativePayloadError()
  return value.sessions
}

/** Every row of a `sessions.list` answer, refusing the answer on any bad one. */
export function parseOpenClawSessions(
  value: unknown,
  maxRows: number
): readonly OpenClawSession[] {
  return openClawSessionRows(value, maxRows).map(parseOpenClawSession)
}

/** One `sessions.list` row. */
export function parseOpenClawSession(value: unknown): OpenClawSession {
  if (!isRecord(value)) throw new OpenClawNativePayloadError()
  const key = string(value.key)
  if (!key) throw new OpenClawNativePayloadError()
  const activeRunIds =
    value.activeRunIds === null ? null : stringList(value.activeRunIds)
  if (value.activeRunIds !== undefined && activeRunIds === undefined)
    throw new OpenClawNativePayloadError()
  const number = (value: unknown) => {
    if (value === undefined) return undefined
    const parsed = integer(value)
    if (parsed === undefined) throw new OpenClawNativePayloadError()
    return parsed
  }
  const optionalString = (value: unknown) => {
    if (value === undefined) return undefined
    const parsed = string(value)
    if (!parsed) throw new OpenClawNativePayloadError()
    return parsed
  }
  if (value.agentId !== undefined && !optionalString(value.agentId))
    throw new OpenClawNativePayloadError()
  if (value.archived !== undefined && typeof value.archived !== "boolean")
    throw new OpenClawNativePayloadError()
  if (value.pinned !== undefined && typeof value.pinned !== "boolean")
    throw new OpenClawNativePayloadError()
  if (value.unread !== undefined && typeof value.unread !== "boolean")
    throw new OpenClawNativePayloadError()
  if (
    value.hasActiveRun !== undefined &&
    typeof value.hasActiveRun !== "boolean"
  )
    throw new OpenClawNativePayloadError()
  if (value.toolOverrides !== undefined)
    official(SessionToolOverridesSchema, value.toolOverrides)
  if (
    value.spawnDepth !== undefined &&
    (typeof value.spawnDepth !== "number" ||
      !Number.isFinite(value.spawnDepth) ||
      value.spawnDepth < 0)
  )
    throw new OpenClawNativePayloadError()
  return {
    key,
    ...(optionalString(value.agentId)
      ? { agentId: value.agentId as string }
      : {}),
    ...(optionalString(value.label) ? { label: value.label as string } : {}),
    ...(optionalString(value.displayName)
      ? { displayName: value.displayName as string }
      : {}),
    ...(typeof value.archived === "boolean"
      ? { archived: value.archived }
      : {}),
    ...(typeof value.pinned === "boolean" ? { pinned: value.pinned } : {}),
    ...(typeof value.unread === "boolean" ? { unread: value.unread } : {}),
    // channel is an opaque string; unknown values are resolved later by sessionPlatform.
    ...(optionalString(value.channel)
      ? { channel: value.channel as string }
      : {}),
    // Newer gateways report it; a missing or unusable value stays absent.
    ...(integer(value.createdAt) !== undefined
      ? { createdAt: integer(value.createdAt) }
      : {}),
    ...(number(value.updatedAt) !== undefined
      ? { updatedAt: number(value.updatedAt) }
      : {}),
    ...(number(value.lastInteractionAt) !== undefined
      ? { lastInteractionAt: number(value.lastInteractionAt) }
      : {}),
    ...(typeof value.hasActiveRun === "boolean"
      ? { hasActiveRun: value.hasActiveRun }
      : {}),
    ...(activeRunIds !== undefined ? { activeRunIds } : {}),
    ...(optionalString(value.sessionId)
      ? { sessionId: value.sessionId as string }
      : {}),
    ...(optionalString(value.model) ? { model: value.model as string } : {}),
    ...(optionalString(value.modelProvider)
      ? { modelProvider: value.modelProvider as string }
      : {}),
    ...(number(value.totalTokens) !== undefined
      ? { totalTokens: number(value.totalTokens) }
      : {}),
    ...(number(value.contextTokens) !== undefined
      ? { contextTokens: number(value.contextTokens) }
      : {}),
    // A cost is a fraction of a dollar; one out of range reads as unknown.
    ...(typeof value.estimatedCostUsd === "number" &&
    Number.isFinite(value.estimatedCostUsd) &&
    value.estimatedCostUsd >= 0
      ? { estimatedCostUsd: value.estimatedCostUsd }
      : {}),
    ...(value.toolOverrides === undefined
      ? {}
      : { toolOverrides: value.toolOverrides as OpenClawToolOverrides }),
    ...(string(value.spawnedBy)
      ? { spawnedBy: value.spawnedBy as string }
      : {}),
    ...(value.spawnDepth === undefined
      ? {}
      : { spawnDepth: value.spawnDepth as number }),
    ...(string(value.status, 64) ? { status: value.status as string } : {}),
  }
}

export function parseOpenClawCreatedSession(
  value: unknown
): OpenClawCreatedSession {
  boundedNativeValue(value, 1)
  official(SessionsCreateResultSchema, value)
  const created = value as OpenClawCreatedSession
  if (created.runStarted === true) throw new OpenClawNativePayloadError()
  return {
    key: created.key,
    ...(created.sessionId === undefined
      ? {}
      : { sessionId: created.sessionId }),
    ...(created.runStarted === undefined
      ? {}
      : { runStarted: created.runStarted }),
  }
}

export function parseOpenClawHistory(
  value: unknown,
  maxRows: number
): OpenClawHistory {
  boundedNativeValue(value, maxRows)
  if (!isRecord(value) || !Array.isArray(value.messages))
    throw new OpenClawNativePayloadError()
  if (value.messages.length > maxRows) throw new OpenClawNativePayloadError()
  let inFlightRun: OpenClawHistory["inFlightRun"]
  if (value.inFlightRun !== undefined && value.inFlightRun !== null) {
    if (!isRecord(value.inFlightRun)) throw new OpenClawNativePayloadError()
    const runId = string(value.inFlightRun.runId)
    const text =
      value.inFlightRun.text === undefined
        ? undefined
        : string(value.inFlightRun.text, MAX_NATIVE_STRING)
    if (!runId || (value.inFlightRun.text !== undefined && text === undefined))
      throw new OpenClawNativePayloadError()
    inFlightRun = { runId, ...(text === undefined ? {} : { text }) }
  } else inFlightRun = value.inFlightRun === null ? null : undefined
  let sessionInfo: OpenClawHistory["sessionInfo"]
  if (value.sessionInfo !== undefined) {
    if (!isRecord(value.sessionInfo)) throw new OpenClawNativePayloadError()
    const activeRunIds =
      value.sessionInfo.activeRunIds === undefined
        ? undefined
        : stringList(value.sessionInfo.activeRunIds)
    if (
      activeRunIds === undefined &&
      value.sessionInfo.activeRunIds !== undefined
    )
      throw new OpenClawNativePayloadError()
    if (
      value.sessionInfo.hasActiveRun !== undefined &&
      typeof value.sessionInfo.hasActiveRun !== "boolean"
    )
      throw new OpenClawNativePayloadError()
    sessionInfo = {
      ...(typeof value.sessionInfo.hasActiveRun === "boolean"
        ? { hasActiveRun: value.sessionInfo.hasActiveRun }
        : {}),
      ...(activeRunIds === undefined ? {} : { activeRunIds }),
    }
  }
  return {
    messages: value.messages,
    ...(inFlightRun === undefined ? {} : { inFlightRun }),
    ...(sessionInfo === undefined ? {} : { sessionInfo }),
  }
}

export function parseOpenClawModels(value: unknown): OpenClawModels {
  boundedNativeValue(value, MAX_NATIVE_COLLECTION)
  if (!isRecord(value) || !Array.isArray(value.models))
    throw new OpenClawNativePayloadError()
  if (value.models.length > MAX_NATIVE_COLLECTION)
    throw new OpenClawNativePayloadError()
  return {
    models: value.models.map((value) => {
      if (!isRecord(value)) throw new OpenClawNativePayloadError()
      const id = string(value.id)
      const name = string(value.name)
      const provider = string(value.provider)
      if (!id || !name || !provider) throw new OpenClawNativePayloadError()
      if (value.available !== undefined && typeof value.available !== "boolean")
        throw new OpenClawNativePayloadError()
      const contextWindow =
        value.contextWindow === undefined
          ? undefined
          : integer(value.contextWindow)
      const contextTokens =
        value.contextTokens === undefined
          ? undefined
          : integer(value.contextTokens)
      if (
        (value.contextWindow !== undefined && contextWindow === undefined) ||
        (value.contextTokens !== undefined && contextTokens === undefined)
      )
        throw new OpenClawNativePayloadError()
      return {
        id,
        name,
        provider,
        ...(typeof value.available === "boolean"
          ? { available: value.available }
          : {}),
        ...(contextWindow === undefined ? {} : { contextWindow }),
        ...(contextTokens === undefined ? {} : { contextTokens }),
      }
    }),
  }
}
