import { createHash, randomUUID } from "node:crypto"

import { defaultClock, type Clock, type Logger } from "../../../lifecycle"
import {
  AgentAvatarSchema,
  AgentDescriptionSchema,
  AgentDisplayNameSchema,
  AgentPositionSchema,
  AgentCatalogEntrySchema,
  AgentCatalogResponseSchema,
  AgentUpdateResponseSchema,
  RuntimeInfoSchema,
  SessionCatalogResponseSchema,
  SessionCreateResponseSchema,
  SessionHistoryResponseSchema,
  SessionSchema,
  SESSION_CATALOG_MAX_WINDOW,
  newestSessionFirst,
  type AgentCatalogEntry,
  type AgentCatalogResponse,
  type AgentUpdatePatch,
  type AgentUpdateResponse,
  type RuntimeInfo,
  type Session,
  type SessionMessage,
  type SessionModelUpdateRequest,
  type SessionPlanActivityMessage,
} from "../../../protocol"
import {
  HermesAuthenticationError,
  HermesHttpError,
  HermesRpcRejectedError,
  HermesRpcUncertainError,
  HermesUnavailableError,
  throwUnavailable,
  type HermesRpcTransport,
} from "./gateway"
import {
  hermesHistoryToolNames,
  hermesSetupReply,
  hermesTurnStart,
  projectHermesHistory,
  type HermesHistoryMessage,
} from "./history"
import { createHermesMcpApps } from "./mcp-apps"
import {
  hermesInflightTurn,
  restoredHermesFailedTurn,
  unansweredPrompt,
} from "./inflight"
import { publishedArtifact, type HermesMediaOptions } from "./media-artifacts"
import { HermesPublishedArtifacts } from "./published-artifacts"
import { childActivity, HermesChildSessions } from "./child-sessions"
import { HermesPromptQueue } from "./prompt-queue"
import { nativeEvent } from "./run-frames"
import {
  HermesTurnEngine,
  HermesTurnPublicError,
  type HermesTurnScope,
} from "./run"
import { HermesNativeRuntime } from "./run-native"
import {
  createHermesWorkspaceOperations,
  HermesModelChoiceRefusedError,
  HermesWorkspaceScopeError,
  HermesWorkspaceUnavailableError,
  latestHermesTodos,
  type HermesWorkspaceOperations,
  type HermesWorkspaceSession,
} from "./workspace"
import {
  createHermesContentOperations,
  decodeDataUrl,
  HermesContentScopeError,
  HermesContentUnavailableError,
  HermesContentUnreadableError,
  type HermesContentAttachment,
} from "./content"
import {
  HermesInteractionPublicError,
  HermesInteractions,
} from "./interactions"
import {
  HermesDashboardClient,
  HermesSessionWriteRefusedError,
} from "./dashboard-client"
import {
  branchSession,
  HermesForkConflictError,
  HermesForkRefusedError,
  HermesForkUncertainError,
} from "./fork"
import { createHermesFileReader } from "./file-reader"
import {
  GUEST_SETUP_MS,
  HermesConcealedTurns,
  invitedSessionState,
  isInvitedSession,
  isLocalSource,
  isSetupEnvelopeRow,
  runGuestSetup,
} from "./guest-setup"
import {
  bindingRefused,
  DEFAULT_IDLE_MS,
  HermesAttachmentRegistry,
  isFenceRefusal,
  HermesSessionGoneError,
  isSessionGone,
  sessionNumbers,
  type HermesAttachmentScope,
  type HermesBinding,
  type HermesSessionNumbers,
} from "./attachment-registry"
import {
  ServerAgentUpdateUnsupportedError,
  type ServerFileReader,
  type ServerMcpApps,
  type ServerRuntime,
  type ServerRuntimeTranslation,
  type SessionPatch,
  type SessionUse,
} from "../../core/runtime"
import { failureOf, publicFailure, TURN_FAILURES } from "../../core/failures"
import { READY_LINK, type ServerLink } from "../../core/link"
import * as ids from "../../core/ids"
import type { McpToolNameResolver } from "../../core/aos-tool-names"
import { loggedId } from "../../core/identifier"
import type { JsonValue } from "../json-value"
import { inviteSessionKey } from "../../core/invite-key"
import { isFirstTurnEnvelope } from "../../auth/guest-runtime-projection"
import { sessionPlatform } from "../../core/session-platform"
import type { McpAppClient } from "../../mcp-apps/client"
import type { McpToolNames } from "../../mcp-apps/tool-names"
import { nativeSlashCommands } from "./slash-commands"
import {
  DEFAULT_RETRY_SCHEDULE,
  retryTransient,
  type HermesRetrySchedule,
} from "./transient-rejections"
import {
  isRecord,
  nativeId,
  parseJson,
  publicReason,
  sessionKey,
  sessionParams,
  timestampMs,
  trimmedText,
} from "./native"

export type { HermesRpcTransport } from "./gateway"

export class HermesRevisionConflictError extends Error {
  constructor() {
    super("Agent revision conflict")
    this.name = "HermesRevisionConflictError"
  }
}

export { HermesUnavailableError }

export class HermesAgentNotFoundError extends Error {
  constructor() {
    super("Agent not found")
    this.name = "HermesAgentNotFoundError"
  }
}

export class HermesSessionNotFoundError extends Error {
  constructor() {
    super("Session not found")
    this.name = "HermesSessionNotFoundError"
  }
}

export class HermesSessionConflictError extends Error {
  constructor() {
    super("Session mutation conflict")
    this.name = "HermesSessionConflictError"
  }
}

type NativeRecord = Record<string, unknown>

/**
 * The source every Session AOS creates runs as: the one Hermes keeps its own
 * guidance and tool list for (`platform_toolsets.acp`). A Session begun
 * elsewhere is resumed as Hermes adopted it, so a resume names no source.
 */
const HERMES_SESSION_SOURCE = "acp"

/**
 * The edit policy a Session AOS creates gets: its file edits run without
 * asking, as on the old dashboard; Hermes still asks for sensitive paths.
 */
const SESSION_EDIT_POLICY = "session"

/**
 * The client every Session AOS creates names itself as (`session.create`
 * `client`, `gateway/session_client.py`). Hermes returns it in the Session's
 * `info.client` only: a listed row says `created_source: "acp"` for Hermes' own
 * editor threads too (`acp_adapter/catalog.py`), so the label is what proves a
 * leftover Session is this gateway's to delete.
 */
const HERMES_CLIENT = { name: "harness-gw" } as const

/** The most leftover Sessions of an Agent one sweep checks, and so deletes. */
const SWEEP_LIMIT = 5

/**
 * The statuses Hermes' `GET /api/fs/read-data-url` answers when it has read the
 * request and refuses the file itself: 404 for a path it cannot find (a default
 * `text_to_speech` output lives in the media cache Hermes prunes hourly at a
 * 24-hour age, so its receipt outlives its bytes), 400 for a path it rejects or
 * a directory, 403 for one it will not read — unreadable, sensitive, or outside
 * the managed root (`hermes_cli/web_routers/files.py:165`, `:173`, `:185`,
 * `hermes_cli/web_server_files.py:171`) — and 413 for a file past its own
 * data-URL ceiling. Authentication is never among them: the dashboard answers
 * 401 for a rejected credential. None of these change on a retry.
 */
const UNREADABLE_ARTIFACT_STATUS: ReadonlySet<number> = new Set([
  400, 403, 404, 413,
])

function historyPagination(
  requestedLimit: number,
  requestedOffset: number,
  messageCount: number,
  value: unknown
) {
  const nextOffset = requestedOffset + messageCount
  if (!Number.isSafeInteger(nextOffset)) throw new HermesUnavailableError()
  if (value === undefined) return { total: nextOffset, nextOffset }
  if (!isRecord(value)) throw new HermesUnavailableError()

  const { limit, offset, returned } = value
  if (
    !Number.isSafeInteger(limit) ||
    (limit as number) <= 0 ||
    (limit as number) > requestedLimit ||
    !Number.isSafeInteger(offset) ||
    offset !== requestedOffset ||
    !Number.isSafeInteger(returned) ||
    (returned as number) < 0 ||
    (returned as number) > (limit as number) ||
    returned !== messageCount
  )
    throw new HermesUnavailableError()

  if (Object.prototype.hasOwnProperty.call(value, "total")) {
    if (
      !Number.isSafeInteger(value.total) ||
      (value.total as number) < nextOffset
    )
      throw new HermesUnavailableError()
    return { total: value.total as number, nextOffset }
  }

  if (returned !== limit) return { total: nextOffset, nextOffset }
  const continuationTotal = nextOffset + 1
  if (!Number.isSafeInteger(continuationTotal))
    throw new HermesUnavailableError()
  return { total: continuationTotal, nextOffset }
}

/**
 * Hermes has no `display_kind` predicate on its messages route, so a page of
 * durable rows can be entirely display chrome that the projection drops. The
 * adapter keeps reading older pages to fill the requested conversation page, and
 * this bounds that scan: a store that is almost entirely chrome costs a few
 * seconds once (a live page is roughly 100ms) instead of hanging the request,
 * while at the usual limit of 200 the budget still reaches past 6,000 chrome
 * rows. A healthy Session spends none of the budget.
 */
const MAX_EXTRA_HISTORY_PAGE_FETCHES = 32
/**
 * Rows per raw history read; artifact grants and MCP tool-call lookups page
 * past the first.
 */
const RAW_HISTORY_PAGE = 500
/** A Session whose raw rows are read. */
type RawHistoryScope = Pick<
  HermesWorkspaceSession,
  "agentId" | "providerSessionId"
>

/**
 * A stored Hermes row never says a turn is live. Its `is_active` only means the
 * Session is unended and was touched in the last five minutes, so a finished
 * turn would keep reading "running" that long. The coordinator's live turn is
 * the one source of "running"; a row is always settled.
 */
const SETTLED = "idle" as const

/**
 * One stored native flag, however the endpoint reporting it spells it: the
 * Session list coerces its SQLite integers to booleans, while the Session
 * detail read returns the raw `0`/`1`. Anything else is unknown, not false.
 */
function nativeFlag(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value
  if (value === 1) return true
  if (value === 0) return false
  return undefined
}

function validLiveSessionId(value: unknown): value is string {
  return nativeId(value, 256) !== undefined
}

/**
 * Whether a `session.resume` answer says no message ever reached the Session:
 * Hermes' gateway refuses the `lazy` resume that once asked, and counts the
 * Session's stored rows in every answer instead.
 */
function resumedUnused(resumed: unknown) {
  return isRecord(resumed) && resumed.message_count === 0
}

/**
 * Whether a `session.resume` answer says anything still holds the Session:
 * a turn it runs, an admission it lists, whether queued, started or lost, a
 * prompt still open, or a title, whoever gave it. A list it does not carry
 * reads as one that is not empty.
 */
function resumedKept(resumed: NativeRecord | undefined) {
  const info = isRecord(resumed?.info) ? resumed.info : {}
  const listed = (value: unknown) => !Array.isArray(value) || value.length > 0
  return (
    resumedRunning(resumed) ||
    listed(resumed?.pending) ||
    listed(resumed?.prompts) ||
    trimmedText(info.title) !== undefined
  )
}

/**
 * Whether a sweep's resume proves a leftover Session this gateway's own and
 * still unused: created under its client label, and nothing holds it.
 */
function sweptLeftover(resumed: unknown): resumed is NativeRecord {
  if (!isRecord(resumed) || !resumedUnused(resumed) || resumedKept(resumed))
    return false
  const info = isRecord(resumed.info) ? resumed.info : {}
  return isRecord(info.client) && info.client.name === HERMES_CLIENT.name
}

/**
 * Whether anything in a stored row, besides its message count, says a turn
 * reached the Session. Hermes counts only the rows a chat still holds, so a
 * chat it rewound, or compacted until only archived rows keep it, can count
 * none: its first prompt's preview, a rewind, a parent it continues, a
 * compression lineage (`_store/session_list.py`), a search's content match,
 * or a model call it ran still tell.
 */
function rowShowsUse(row: NativeRecord) {
  const positive = (key: string) =>
    typeof row[key] === "number" && (row[key] as number) > 0
  return (
    trimmedText(row.preview) !== undefined ||
    trimmedText(row.parent_session_id) !== undefined ||
    trimmedText(row._lineage_root_id) !== undefined ||
    trimmedText(row.continuation_kind) !== undefined ||
    typeof row.role === "string" ||
    [
      "rewind_count",
      "api_call_count",
      "tool_call_count",
      "input_tokens",
      "output_tokens",
    ].some(positive)
  )
}

/**
 * Whether a stored row is a Session no message reached and nobody named: no
 * message and no sign of one, and no title. Hermes' gateway stores a
 * Session's row, and when it did, at its create, and its clients, this
 * gateway's browser among them, open Sessions ahead of use; such a Session is
 * shown with neither title nor date until a message reaches it, as one the
 * old dashboard had not stored yet. A row that carries no message count is
 * taken as used.
 */
function untouchedRow(row: NativeRecord) {
  return (
    row.message_count === 0 &&
    !rowShowsUse(row) &&
    trimmedText(row.title) === undefined
  )
}

/**
 * Whether a stored row is a Session nothing used and nobody kept: untouched,
 * and neither pinned nor archived.
 */
function unusedRow(row: NativeRecord) {
  return (
    untouchedRow(row) &&
    nativeFlag(row.pinned) !== true &&
    nativeFlag(row.archived) !== true
  )
}

/**
 * The admission a resume lists as running: its `pending[]` entry Hermes'
 * drain claimed (`status: "started"`, `PendingAdmission`,
 * `gateway/session_authority.py` `_pending_receipt`), and the identity its
 * prompt row carries. A send's row is stamped with its admission; a turn
 * Hermes starts itself is stamped with the input it was admitted under, its
 * `input_id` (the automation's identity, such as
 * `["async_delegation","deleg_…",""]`), which is not its admission's id.
 */
function runningAdmission(resumed: NativeRecord | undefined) {
  const started = Array.isArray(resumed?.pending)
    ? resumed.pending.find(
        (entry) => isRecord(entry) && entry.status === "started"
      )
    : undefined
  if (!isRecord(started)) return {}
  const admission = nativeId(started.admission_id, 512)
  if (admission === undefined) return {}
  const input = nativeId(started.input_id, 256)
  return {
    admission,
    ...(started.automation === true && input !== undefined
      ? { identity: input }
      : {}),
  }
}

/** A `pending[]` row Hermes recovered as lost when its process died. */
function lostAdmission(row: unknown): row is {
  status: "unknown"
  admission_id: string
  execution_generation: number
} {
  return (
    isRecord(row) &&
    row.status === "unknown" &&
    nativeId(row.admission_id, 512) !== undefined &&
    Number.isSafeInteger(row.execution_generation)
  )
}

/** How many Sessions and models the measured context is kept for. */
const MAX_MEASURED = 1_024

/** Sets `key` as the newest entry, forgetting the oldest past the bound. */
function remember<V>(map: Map<string, V>, key: string, value: V) {
  map.delete(key)
  map.set(key, value)
  if (map.size > MAX_MEASURED) map.delete(map.keys().next().value!)
}

/** Whether a `session.resume` answer says a turn of the Session is live. */
function resumedRunning(resumed: NativeRecord | undefined) {
  return (
    resumed?.running === true ||
    resumed?.status === "working" ||
    resumed?.status === "waiting" ||
    resumed?.status === "starting"
  )
}

/**
 * The `ui_meta` namespaces AOS writes: visibility, and the avatar, mute, and
 * position.
 */
const UI_META_KEYS = ["hermes-bots", "aos"] as const
type UiMetaKey = (typeof UI_META_KEYS)[number]
type UiMetaRevisions = Record<UiMetaKey, number>

/**
 * The CAS revision of each namespace the gateway writes on one profile-list row.
 * Hermes always sends `ui_meta_revisions` on a list row — that map is how it
 * feature-detects its own gateway-owned CAS — but a namespace that has never
 * been written through it has no key, and the gateway then compares against
 * `0`. So an absent key is revision `0`, and only a missing map means the CAS
 * itself is unavailable. `profiles.describe` never carries the map, so it
 * cannot answer this question.
 */
function nativeRevisions(profile: NativeRecord): UiMetaRevisions | undefined {
  const map = profile.ui_meta_revisions
  if (!isRecord(map)) return undefined
  const revisions: Partial<UiMetaRevisions> = {}
  for (const key of UI_META_KEYS) {
    const revision = map[key] ?? 0
    if (
      typeof revision !== "number" ||
      !Number.isSafeInteger(revision) ||
      revision < 0
    )
      return undefined
    revisions[key] = revision
  }
  return revisions as UiMetaRevisions
}

/** The Agent revision: every written namespace's own, in one identifier. */
function agentRevision(revisions: UiMetaRevisions | undefined) {
  return revisions === undefined
    ? "unavailable"
    : UI_META_KEYS.map((key) => `${key}:${revisions[key]}`).join(",")
}

/** One `ui_meta` namespace of a profile row, or none. */
function nativeNamespace(profile: NativeRecord, key: UiMetaKey) {
  const uiMeta = isRecord(profile.ui_meta) ? profile.ui_meta : {}
  return isRecord(uiMeta[key]) ? uiMeta[key] : {}
}

/** The Bot Mode title of a `hermes-bots` namespace, when it is a usable name. */
function botTitle(bots: NativeRecord) {
  const title = trimmedText(bots.title)
  return title !== undefined && title.length <= 256 ? title : undefined
}

function projectProfile(profile: NativeRecord): AgentCatalogEntry {
  const id = trimmedText(profile.name)
  if (!id) throw new HermesUnavailableError()
  const aos = nativeNamespace(profile, "aos")
  const bots = nativeNamespace(profile, "hermes-bots")
  const revisions = nativeRevisions(profile)
  const visibility =
    bots.hidden === true ? ("hidden" as const) : ("visible" as const)
  // A stored value that is not a token reads as no avatar, never as a bad row.
  const avatar = AgentAvatarSchema.safeParse(aos.avatar)
  // As with the avatar, a stored value that is not a place reads as none.
  const position = AgentPositionSchema.safeParse(aos.position)
  const placed = position.success ? { position: position.data } : {}
  const editable = revisions !== undefined
  return {
    summary: {
      kind: "ready",
      id,
      // The name the Hermes desktop shows: its Bot Mode title, then the
      // profile's `display_name`, then the id. A title too long to be a
      // catalog name reads as none.
      name: botTitle(bots) ?? trimmedText(profile.display_name) ?? id,
      ...(trimmedText(profile.description)
        ? { description: trimmedText(profile.description) }
        : {}),
      visibility,
      ...(avatar.success ? { avatar: avatar.data } : {}),
      ...(aos.muted === true ? { muted: true as const } : {}),
      ...placed,
      // The namespace of a JSON row as stored, unread, under its own key so no
      // stored key reaches the `_meta` root.
      ...(Object.keys(aos).length > 0
        ? { _meta: { aos: aos as JsonValue } }
        : {}),
    },
    visibility,
    ...placed,
    selectable: visibility === "visible",
    editable,
    avatarEditable: editable,
    muteEditable: editable,
    positionEditable: editable,
    // `profiles.configure` writes the profile's own description, and the Bot
    // Mode title under the same compare-and-set as visibility.
    descriptionEditable: true,
    displayNameEditable: editable,
    archiveEditable: false,
    revision: agentRevision(revisions),
  }
}

/** The rows of a `profiles.list` answer, each still to be checked on its own. */
function nativeProfiles(payload: unknown): unknown[] {
  if (!isRecord(payload) || !Array.isArray(payload.profiles))
    throw new HermesUnavailableError()
  return payload.profiles
}

/** A profile row as a catalog entry, or `undefined` for a row that is not one. */
function catalogEntry(profile: unknown) {
  if (!isRecord(profile) || !trimmedText(profile.name)) return undefined
  const entry = AgentCatalogEntrySchema.safeParse(projectProfile(profile))
  return entry.success ? entry.data : undefined
}

/**
 * A catalog revision is an identifier, so it is bounded at 256 characters,
 * while the profile list it describes is not bounded at all. Naming every
 * profile inline crossed that bound at ten profiles and failed the whole
 * catalog, which reads to the browser as a runtime that is unavailable. A
 * digest stays bounded whatever the operator names their profiles, and still
 * changes whenever any agent's own revision does.
 */
function catalogRevision(agents: readonly AgentCatalogEntry[]) {
  const material = agents
    .map(({ summary, revision }) => `${summary.id}@${revision}`)
    .sort()
    .join(",")
  return `profiles:${createHash("sha256").update(material).digest("hex")}`
}

/** A row's `started_at` (epoch seconds) as `createdAt`, absent when unusable. */
function createdAt(startedAt: unknown) {
  const ms = timestampMs(startedAt)
  return ms === undefined ? {} : { createdAt: new Date(ms).toISOString() }
}

/** When a stored row was last active; a row that stored no time has none. */
function updatedAt(row: Record<string, unknown>) {
  const ms = timestampMs(row.last_active ?? row.started_at)
  return ms === undefined ? {} : { updatedAt: new Date(ms).toISOString() }
}

/** A stored row's title; Hermes stores an untitled Session's as `""`. */
function titled(row: Record<string, unknown>) {
  const title = trimmedText(row.title)
  return title === undefined ? {} : { title }
}

/** The most Sessions one native search reads of a profile, and answers. */
const HERMES_SEARCH_LIMIT = 100
/** How many profiles a read across every profile reads at once. */
const PROFILE_FANOUT = 4

/**
 * Native Session rows of one profile, each validated on its own: a list
 * page's and a search's alike. A row that is not one of this profile's
 * Sessions costs that row alone, and `skipped` hears its id; of two rows with
 * one id, the first stands. A row `hidden` keeps out is read, not skipped:
 * it comes back apart from the Sessions.
 */
function nativeSessions(
  profile: string,
  rows: readonly unknown[],
  skipped: (sessionId: string | undefined) => void,
  hidden: (row: NativeRecord, storedId: string) => boolean
): { sessions: Session[]; hidden: NativeRecord[] } {
  const seen = new Set<string>()
  const sessions: Session[] = []
  const unlisted: NativeRecord[] = []
  for (const row of rows) {
    const session = nativeSession(profile, row)
    if (!session || seen.has(session.id)) {
      skipped(loggedId(row, "id"))
      continue
    }
    seen.add(session.id)
    if (hidden(row as NativeRecord, session.id))
      unlisted.push(row as NativeRecord)
    else sessions.push(session)
  }
  return { sessions, hidden: unlisted }
}

/**
 * One native row as a Session of `profile`, or `undefined` when it is not one.
 * Read state and the pin are copied only where the row carries them; an older
 * Hermes, or a search, omits them, and absent must stay absent rather than
 * collapse to "read" or "unpinned".
 */
function nativeSession(profile: string, row: unknown): Session | undefined {
  if (!isRecord(row)) return undefined
  const storedId = trimmedText(row.id)
  if (
    !storedId ||
    trimmedText(row.profile) !== profile ||
    (row.unread !== undefined && typeof row.unread !== "boolean") ||
    (row.pinned !== undefined && typeof row.pinned !== "boolean")
  )
    return undefined
  const platform = sessionPlatform(row.source)
  try {
    const session = SessionSchema.safeParse({
      id: sessionId(profile, storedId),
      agentId: profile,
      ...titled(row),
      archived: row.archived === true,
      ...(untouchedRow(row)
        ? {}
        : { ...createdAt(row.started_at), ...updatedAt(row) }),
      status: SETTLED,
      ...(typeof row.unread === "boolean" ? { unread: row.unread } : {}),
      ...(typeof row.pinned === "boolean" ? { pinned: row.pinned } : {}),
      // source carries the channel a Session came from; unknown/absent stays absent.
      ...(platform !== undefined ? { platform } : {}),
    })
    return session.success ? session.data : undefined
  } catch {
    // A stored time past what a date can hold throws while projecting.
    return undefined
  }
}

function sessionId(_profile: string, storedId: string) {
  return storedId
}

function storedSessionIdentity(_profile: string, publicId: string) {
  return publicId.length > 0 && publicId.length <= 256 ? publicId : undefined
}

function attachmentInfoKey(agentId: string, sessionId: string) {
  return `${agentId}\u0000${sessionId}`
}

/**
 * The source Hermes stores a delegated child's Session under (`platform` of
 * the child agent, `tools/delegate_tool.py`), which keeps it out of its own
 * pickers and searches (`tools/session_search_tool.py`).
 */
const SUBAGENT_SOURCE = "subagent"

/** How many raw pages, and messages, a child's whole transcript reads at most. */
const MAX_CHILD_HISTORY_FETCHES = 16
const MAX_CHILD_HISTORY_MESSAGES = 500

/** How far up a child's delegated parents are followed to its Session. */
const MAX_CHILD_DEPTH = 3

/**
 * How recent a binding snapshot has to be for a history load to restore the
 * retained turn from it instead of resuming the Session again.
 */
const RESTORE_SNAPSHOT_FRESH_MS = 3_000

export class HermesServerAdapter implements ServerRuntime {
  /** The gateway's socket; a transport that owns none is taken as up. */
  readonly link: ServerLink
  readonly #log: Logger | undefined
  readonly #dashboard?: HermesDashboardClient
  readonly #workspace: HermesWorkspaceOperations
  readonly #content: ReturnType<typeof createHermesContentOperations>
  readonly #publishedArtifacts = new HermesPublishedArtifacts()
  /** The children each Session's turns announced, which history replays. */
  readonly #childSessions = new HermesChildSessions()
  readonly #media: HermesMediaOptions
  readonly #attachments: HermesAttachmentRegistry
  readonly #attachmentInfo = new Map<string, NativeRecord>()
  readonly #invitedSessionCreates = new Map<
    string,
    Promise<{ providerSessionId: ids.ProviderSessionId; created: boolean }>
  >()
  /** The invited Sessions' setup turns, which no viewer is shown. */
  readonly #concealed = new HermesConcealedTurns()
  /**
   * Each turn Hermes lost to an unclean exit that this process acknowledged,
   * by Session and admission, so none is acknowledged twice.
   */
  readonly #resolvedLost = new Set<string>()
  /**
   * The context a turn last measured of each Session (`session.usage`), and
   * the window it measured for each model: what an agentless breakdown,
   * which carries no window, reads its occupancy against.
   */
  readonly #measuredUsage = new Map<string, NativeRecord>()
  readonly #modelWindows = new Map<string, number>()
  /**
   * The invited Sessions read as able to take a guest's message, set up or in
   * use, so each is read once per process.
   */
  readonly #invitesReady = new Set<string>()
  readonly #clock: Clock
  readonly #guestSetupMs: number
  /** How long a Session nothing uses stays: attached here, or left over. */
  readonly #idleMs: number
  /** When each Agent's leftovers were last swept, on `#clock`. */
  readonly #sweptAt = new Map<string, number>()
  /** Who is on each Session, which a sweep spares; set by the coordinator. */
  #sessionUse: SessionUse | undefined
  readonly interactions: HermesInteractions
  /** The typed native turn boundary; `run-native.ts` owns every native outcome. */
  readonly native: HermesNativeRuntime
  readonly turns: HermesTurnEngine
  readonly #promptQueue: HermesPromptQueue
  /**
   * Hermes keeps unread role- and running-blind and moves its watermark only
   * on a write, so the operator's own turn and a streaming answer both re-light
   * a Session in view. It stores an accepted steer as a user turn at once.
   */
  readonly translation: ServerRuntimeTranslation = {
    relighting: ["turn-finished", "turn-failed", "attention-requested"],
    steerAck: "in-history",
  }
  readonly #retry: HermesRetrySchedule
  readonly #rawHistoryPage: number
  /** Absent where the transport streams no dashboard files. */
  readonly readFile?: ServerFileReader
  readonly mcpApps?: ServerMcpApps
  readonly #mcpToolNames?: McpToolNames
  /**
   * Hermes broadcasts a debounced, payload-less `sessions.changed` on the same
   * multiplexed socket whenever its Session store moves. The frame carries no
   * Session id, so it is observed on the gateway's own event fan-out rather than
   * through the per-Session attachment routing. Absent when the transport
   * cannot subscribe, so the catalog never dials a feed that cannot open.
   */
  readonly subscribeCatalogChanges?: (
    listener: () => void
  ) => Promise<() => void>

  private readonly transport: HermesRpcTransport

  constructor(
    transport: HermesRpcTransport,
    options: {
      sessionIdleMs?: number
      log?: Logger
      /** When a transient Hermes refusal is tried again. */
      retry?: HermesRetrySchedule
      /**
       * The gateway's own MCP client and the log of what it reaches upstream;
       * without one, no tool opens a view.
       */
      mcp?: { client: McpAppClient; logger: Logger }
      /** Rows per raw history read. */
      rawHistoryPage?: number
      /** Whether the media an Agent delivers becomes Artifacts; on by default. */
      media?: HermesMediaOptions
      /** Whether one-shot CLI runs are listed and searched; off by default. */
      listOneshotSessions?: boolean
      /** The clock an invitation's setup turn is timed on. */
      clock?: Clock
      /** How long that turn may run; `GUEST_SETUP_MS`. */
      guestSetupMs?: number
    } = {}
  ) {
    this.transport = transport
    this.#clock = options.clock ?? defaultClock
    this.#idleMs = options.sessionIdleMs ?? DEFAULT_IDLE_MS
    this.#guestSetupMs = options.guestSetupMs ?? GUEST_SETUP_MS
    this.#media = options.media ?? {}
    this.#log = options.log
    this.link = transport.link ?? READY_LINK
    this.#retry = options.retry ?? DEFAULT_RETRY_SCHEDULE
    this.#rawHistoryPage = options.rawHistoryPage ?? RAW_HISTORY_PAGE
    this.#dashboard = transport.http
      ? new HermesDashboardClient((path, init) => transport.http!(path, init), {
          listOneshotSessions: options.listOneshotSessions ?? false,
        })
      : undefined
    if (transport.http && transport.stream)
      this.readFile = createHermesFileReader(
        {
          http: (path, init) => transport.http!(path, init),
          stream: (path, init) => transport.stream!(path, init),
        },
        options.log
      )
    if (this.#dashboard && options.mcp) {
      const dashboard = this.#dashboard
      const apps = createHermesMcpApps({
        servers: (profile) => dashboard.listMcpServers(profile),
        scanHistory: (scope, find) => this.#scanRawHistory(scope, find),
        ...options.mcp,
        // A view's requests name a Session this socket resumed.
        host: {
          transport,
          attach: async (scope) => {
            await this.#attachments.ensure(scope)
          },
          attached: (scope) => this.#attachments.bound(scope) !== undefined,
          invalidate: (scope) =>
            this.#attachments.invalidate(scope.providerSessionId),
        },
      })
      this.mcpApps = apps.mcpApps
      this.#mcpToolNames = apps.names
    }
    if (transport.subscribeEvents)
      this.subscribeCatalogChanges = async (listener) =>
        // A lost connection is not a catalog change, and this listener survives
        // it: the next authoritative read reconciles whatever was missed.
        transport.subscribeEvents!((event) => {
          if (isRecord(event) && event.type === "sessions.changed") listener()
        })
    const requireSession = (agentId: string, publicSessionId: string) =>
      this.#requireResumedSession(agentId, publicSessionId)
    this.#workspace = createHermesWorkspaceOperations({
      authority: { requireSession },
      transport: {
        request: (method, params) => this.transport.request(method, params),
        // A model or effort pick re-applies its value, so a fence refused as
        // stale is sent once more on the numbers the refusal carried.
        mutate: (scope, operation, payload) =>
          this.native.mutate(
            this.#scope(scope.agentId, scope.providerSessionId),
            operation,
            payload,
            { retry: true }
          ),
        history: (scope) => this.#rawHistory(scope),
        // Read the retained record, not the snapshot the scope was built from:
        // Hermes pushes `session.info` after every model or effort change, and a
        // read taken right after a write must see what this server just applied.
        sessionInfo: async (scope) => {
          const retained = this.#retainedInfo(
            scope.agentId,
            scope.providerSessionId
          )
          if (retained)
            return isRecord(retained.info) ? retained.info : retained
          return (scope as HermesWorkspaceSession & { info?: unknown }).info
        },
        storedSession: async (scope) =>
          this.#dashboard?.getSession(scope.agentId, scope.providerSessionId),
        measured: (scope) => this.#measured(scope),
        recordSessionInfo: (scope, patch) =>
          this.#recordSessionInfo(
            scope.agentId,
            scope.providerSessionId,
            patch
          ),
      },
    })
    this.#content = createHermesContentOperations({
      authority: {
        requireSession,
        requireArtifact: async (scope, artifactId) => {
          const published = this.#publishedArtifacts.find(scope, artifactId)
          if (published) return published
          return this.#scanRawHistory(scope, (rows) =>
            publishedArtifact(rows, artifactId)
          )
        },
        publishArtifact: (scope, artifact) =>
          this.#publishedArtifacts.record(scope, artifact),
      },
      transport: {
        request: (method, params, maxResponseBytes) =>
          this.transport.request(method, params, { maxResponseBytes }),
        readArtifact: async (scope, reference, maxBytes, maxResponseBytes) => {
          if (!this.#dashboard) throw new HermesUnavailableError()
          const storedId = storedSessionIdentity(
            scope.agentId,
            scope.providerSessionId
          )
          if (!storedId) throw new HermesUnavailableError()
          let payload: unknown
          try {
            payload = await this.#dashboard.readArtifactDataUrl(
              scope.agentId,
              storedId,
              reference,
              maxResponseBytes
            )
          } catch (error) {
            if (
              error instanceof HermesHttpError &&
              UNREADABLE_ARTIFACT_STATUS.has(error.status)
            )
              throw new HermesContentUnreadableError()
            throw error
          }
          const decoded = decodeDataUrl(
            isRecord(payload) ? payload.dataUrl : undefined,
            maxBytes
          )
          if (!decoded) throw new HermesUnavailableError()
          return decoded
        },
        audioConfig: async (scope, kind, maxResponseBytes) => {
          if (!this.#dashboard) throw new HermesUnavailableError()
          return this.#dashboard.getAudioConfig(
            scope.agentId,
            kind,
            maxResponseBytes
          )
        },
        transcribe: async (scope, request, _signal, maxResponseBytes) => {
          if (!this.#dashboard) throw new HermesUnavailableError()
          return this.#dashboard.transcribe(
            scope.agentId,
            request,
            maxResponseBytes
          )
        },
        speak: async (scope, text, _signal, maxResponseBytes) => {
          if (!this.#dashboard) throw new HermesUnavailableError()
          return this.#dashboard.speak(scope.agentId, text, maxResponseBytes)
        },
      },
    })
    this.#attachments = new HermesAttachmentRegistry(
      {
        resume: (scope) => this.#resumeNative(scope),
        detach: (scope, subscriptionId) =>
          this.#detachSession(scope, subscriptionId),
        forget: (scope) =>
          this.#attachmentInfo.delete(
            attachmentInfoKey(scope.agentId, scope.providerSessionId)
          ),
      },
      // The registry requires event subscriptions, so a transport that cannot
      // subscribe is adapted here rather than silently skipped there: such a
      // transport serves only the read-only surfaces, and no turn can attach
      // through it.
      {
        // Every observed `session.info` is retained on its way through, so a
        // workspace read never answers from the attach-time snapshot, and
        // every frame moves its Session's numbers. A frame of an invitation's
        // setup reaches no observer but its place in the stream.
        subscribeEvents: (listener) =>
          transport.subscribeEvents?.((event) => {
            this.#retainObservedInfo(event)
            this.#observeQueue(event)
            this.#observeNumbers(event)
            this.#observeUsage(event)
            listener(this.#concealed.observe(event))
          }) ?? (() => undefined),
        subscribeConnection: (handler) =>
          transport.subscribeConnection?.(handler) ?? (() => undefined),
      },
      { idleMs: this.#idleMs, log: options.log }
    )
    // `refresh` must reach the registry: a caller reconciling a Session (an
    // interactions `resume`) needs Hermes' own answer, whose `prompts` list
    // whatever is still waiting on it.
    const ensureResumed = async (
      scope: HermesTurnScope,
      resume: { refresh?: boolean } = {}
    ) => ({
      liveSessionId: (await this.#attachments.ensure(scope, resume))
        .liveSessionId,
      running: this.#resumedRunning(scope.agentId, scope.providerSessionId),
      info: this.#retainedInfo(scope.agentId, scope.providerSessionId)?.info,
      ...runningAdmission(
        this.#attachmentInfo.get(
          attachmentInfoKey(scope.agentId, scope.providerSessionId)
        )
      ),
    })
    this.interactions = new HermesInteractions(
      {
        // A transport that cannot carry server→client requests claims none:
        // read-only surfaces still work, no held prompt is ever reported.
        subscribeRequests: (handler) =>
          transport.subscribeRequests?.(handler) ?? (() => undefined),
        // A setup's prompts are its own to decline: none is raised here.
        subscribeEvents: (listener) =>
          transport.subscribeEvents?.((event) => {
            if (!this.#concealed.conceals(event)) listener(event)
          }) ?? (() => undefined),
        // Only the gateway knows its socket; a transport that cannot say is
        // taken at its word when a write does not throw.
        connected: () => transport.connected?.() ?? true,
        request: (method, params, options) =>
          transport.request(method, params, options),
      },
      {
        ensure: ensureResumed,
        retain: (scope, reason) => this.#attachments.retain(scope, reason),
        scopeFor: (sessionId) => this.#attachments.scopeFor(sessionId),
        updateNumbers: (scope, reported) =>
          this.#attachments.updateNumbers(scope, reported),
        invalidate: (scope) =>
          this.#attachments.invalidate(scope.providerSessionId),
      },
      ...(options.log ? [{ log: options.log }] : [])
    )
    this.native = new HermesNativeRuntime({
      transport,
      attachments: {
        ensure: ensureResumed,
        retain: (scope, reason) => this.#attachments.retain(scope, reason),
        subscribe: (scope, observer) =>
          this.#attachments.subscribe(scope, observer),
        invalidate: (scope) =>
          this.#attachments.invalidate(scope.providerSessionId),
        numbers: (scope) => this.#attachments.numbers(scope),
        updateNumbers: (scope, reported) =>
          this.#attachments.updateNumbers(scope, reported),
      },
      interactions: this.interactions,
      history: (scope) => this.#rawHistory(scope),
      restage: (scope, images) => this.#content.restage(scope, images),
      compacted: (scope) => this.#forgetOccupancy(scope),
      retry: this.#retry,
      conceal: (event) => this.#concealed.shown(event),
      ...(options.log ? { log: options.log } : {}),
    })
    this.#promptQueue = new HermesPromptQueue(this.native)
    this.turns = new HermesTurnEngine(this.native, {
      queue: this.#promptQueue,
      ...(options.log ? { log: options.log } : {}),
      ...(this.#mcpToolNames ? { mcpToolNames: this.#mcpToolNames } : {}),
      publishedArtifacts: this.#publishedArtifacts,
      childSessions: this.#childSessions,
      media: this.#media,
      // An invitation's setup is no turn anyone joins.
      conceals: (scope) => this.#concealed.running(scope.providerSessionId),
      // A watch stops where the adapter reports a Session gone or the token
      // refused, and redials once the gateway is up again.
      watch: {
        publicError: (cause) => this.publicError(cause),
        upstream: this.link,
        ...(options.log ? { logger: options.log } : {}),
      },
    })
  }

  resolveProviderSessionId(agentId: string, publicSessionId: string) {
    const stored = storedSessionIdentity(agentId, publicSessionId)
    return stored === undefined ? undefined : ids.providerSessionId(stored)
  }

  async resolveInvitedSession(
    agentId: string,
    ref: string,
    create?: { readonly firstTurnInstruction?: string }
  ): Promise<
    { providerSessionId: ids.ProviderSessionId; created: boolean } | undefined
  > {
    if (
      Buffer.byteLength(agentId, "utf8") > 256 ||
      !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(agentId) ||
      !/^[A-Za-z0-9_-]{1,128}$/u.test(ref)
    )
      throw new HermesSessionNotFoundError()
    const title = inviteSessionKey(ref)
    if (!create) {
      const providerSessionId = await this.#findInvitedSession(agentId, title)
      return providerSessionId
        ? { providerSessionId, created: false }
        : undefined
    }

    const key = `${agentId}\u0000${ref}`
    const existing = this.#invitedSessionCreates.get(key)
    if (existing) return existing
    const pending = this.#openInvitedSession(
      agentId,
      title,
      create.firstTurnInstruction
    )
    this.#invitedSessionCreates.set(key, pending)
    try {
      return await pending
    } finally {
      if (this.#invitedSessionCreates.get(key) === pending)
        this.#invitedSessionCreates.delete(key)
    }
  }

  /**
   * The invited Session titled `title`, if Hermes holds one: a title nobody
   * holds lists none. Hermes refuses as not found a title held by a Session
   * this caller may not use, a messaging platform's among them, and a title
   * it resolves to a Session a platform took over lists that platform's
   * source; both are refused, and nothing is created under them, so a guest
   * can never have a reply posted to an outside chat. A compaction may
   * continue the Session under a numbered title; the lookup still names the
   * title it began with.
   */
  async #findInvitedSession(agentId: string, title: string) {
    let payload: unknown
    try {
      payload = await this.transport.request("session.list", {
        profile: agentId,
        title,
        include_hidden: true,
      })
    } catch (error) {
      if (isSessionGone(error)) throw new HermesSessionNotFoundError()
      throwUnavailable(error)
    }
    if (!isRecord(payload) || !Array.isArray(payload.sessions))
      throw new HermesUnavailableError()
    if (payload.sessions.length > 1) throw new HermesSessionConflictError()
    const row = payload.sessions[0]
    if (row === undefined) return undefined
    if (
      !isRecord(row) ||
      (row.profile !== undefined && row.profile !== agentId) ||
      (row.title !== title && row.root_title !== title) ||
      !validLiveSessionId(row.id) ||
      (row.resolved_id !== undefined &&
        row.resolved_id !== "" &&
        !validLiveSessionId(row.resolved_id))
    )
      throw new HermesUnavailableError()
    if (!isLocalSource(row.source)) throw new HermesSessionNotFoundError()
    return ids.providerSessionId(
      validLiveSessionId(row.resolved_id) ? row.resolved_id : row.id
    )
  }

  /**
   * The invited Session, found by its title or made under it, ready for a
   * guest's message. An invite with an instruction has its Session set up
   * first, in place, and no guest message reaches it before that; one
   * without opens its Session as it stands. No invited Session is deleted.
   */
  async #openInvitedSession(
    agentId: string,
    title: string,
    instruction: string | undefined
  ) {
    let storedId: string | undefined = await this.#findInvitedSession(
      agentId,
      title
    )
    let created = false
    // Another opener's Session, when it holds the title first, is the
    // invite's as a found one is.
    if (!storedId) {
      const made = await this.#createInvitedSession(agentId, title)
      storedId = made.storedId
      created = made.fresh
    }
    const scope = this.#scope(agentId, storedId)
    if (instruction !== undefined)
      await this.#prepareInvitedSession(scope, instruction, created)
    // Relaxed only once the Session is set up, so the Agent edits nothing for
    // a guest who has not written yet.
    else if (created) await this.#allowSessionEdits(scope)
    return { providerSessionId: ids.providerSessionId(storedId), created }
  }

  /**
   * Makes the invited Session under its title, as `acp`, bound to this
   * socket. A lost answer is unavailable, not uncertain: the create carries
   * the title, so the next open finds by it a Session that landed. Hermes
   * answers a create under a title it holds with that Session, and refuses
   * one another opener won meanwhile, whose Session is then read again;
   * either way it is not this create's own (`fresh: false`).
   */
  async #createInvitedSession(agentId: string, title: string) {
    let payload: unknown
    try {
      payload = await this.transport.request("session.create", {
        profile: agentId,
        source: HERMES_SESSION_SOURCE,
        title,
        // Hermes writes a seeded row at create time with the launch profile's
        // model, not this Agent's; following the profile keeps the Agent's.
        follow_profile_config: true,
      })
    } catch (error) {
      if (error instanceof HermesRpcRejectedError) {
        const winner = await this.#findInvitedSession(agentId, title)
        if (winner) return { storedId: winner as string, fresh: false }
      }
      throwUnavailable(error)
    }
    if (
      !isRecord(payload) ||
      !validLiveSessionId(payload.session_id) ||
      !validLiveSessionId(payload.stored_session_id)
    )
      throw new HermesUnavailableError()
    if (
      !isLocalSource(isRecord(payload.info) ? payload.info.source : undefined)
    )
      throw new HermesSessionNotFoundError()
    const storedId = payload.stored_session_id
    const scope = this.#scope(agentId, storedId)
    // A titled create answers the Session already under the title, which a
    // crash may have left a lost turn on.
    this.#attachments.attached(
      scope,
      this.#bindingOf(scope, await this.#resolveLostTurns(scope, payload))
    )
    return { storedId, fresh: resumedUnused(payload) }
  }

  /**
   * Makes an invited Session ready for a guest's message, read once per
   * process: one set up, or one holding anything else, as it stands; one
   * with no row is set up; one whose setup did not complete is taken back
   * to before its envelope and set up again, in the same Session. While a
   * setup runs in it, Hermes' own or one it lists as pending, no guest
   * message is let in, and one that ran past its time is stopped.
   */
  async #prepareInvitedSession(
    scope: HermesAttachmentScope,
    instruction: string,
    created: boolean
  ) {
    const key = attachmentInfoKey(scope.agentId, scope.providerSessionId)
    if (this.#invitesReady.has(key)) return
    if (!created) {
      const read = await this.#readInvitedSession(scope)
      // A Session set up, or in use, is ready whatever turn runs in it.
      if (read.state === "set-up" || read.state === "in-use") {
        // A summary of a long conversation, or a rewind, can drop the
        // envelope.
        if (!read.envelope)
          this.#log?.warn(
            { profile: scope.agentId, sessionId: scope.providerSessionId },
            "hermes.invite.envelope_unread"
          )
        this.#invitesReady.add(key)
        return
      }
      if (read.running) {
        const stalled = this.#concealed.stalled(
          scope.providerSessionId,
          this.#clock.now(),
          this.#guestSetupMs
        )
        if (stalled)
          await this.native
            .interrupt(this.#turnScope(scope), stalled.generation)
            .catch((error: unknown) =>
              this.#log?.warn(
                { reason: publicReason(error) },
                "hermes.invite.setup_stop_failed"
              )
            )
        throw new HermesUnavailableError()
      }
      if (read.state === "broken" && !(await this.#rewindSetup(scope, read)))
        throw new HermesUnavailableError()
    }
    await this.#setUpInvitedSession(scope, instruction)
    // The setup turn moved the numbers the edit policy is fenced on.
    await this.#attachments.ensure(scope, { refresh: true })
    await this.#allowSessionEdits(scope)
  }

  /** The turn scope of an invited Session, as its turns are sent under. */
  #turnScope(scope: HermesAttachmentScope) {
    return {
      agentId: scope.agentId,
      providerSessionId: ids.providerSessionId(scope.providerSessionId),
      sessionId: ids.sessionId(scope.sessionId),
    }
  }

  /**
   * An invited Session's state, as a fresh resume and its stored rows tell
   * it. A Session longer than one page holds more than a setup turn, so all
   * that is left to read is whether its envelope is still there, on its first
   * rows: a compaction rewrites the rows and keeps the envelope first.
   */
  async #readInvitedSession(scope: HermesAttachmentScope) {
    await this.#attachments.ensure(scope, { refresh: true })
    const running = resumedRunning(
      this.#retainedInfo(scope.agentId, scope.providerSessionId)
    )
    // The numbers the rows are read on, which a rewind of it is fenced on.
    const fence = this.#attachments.numbers(scope)
    const page = this.#rawHistoryPage
    const newest = await this.#rawPage(scope, 0)
    if (newest.rows.length < page)
      return { ...invitedSessionState(newest.rows), running, fence }
    const { total } = historyPagination(
      page,
      0,
      newest.rows.length,
      newest.pagination
    )
    let envelope = newest.rows.some(
      (row) => isRecord(row) && isSetupEnvelopeRow(row)
    )
    // From the first rows Hermes counts, or back to them where it counts none.
    for (
      let offset = Math.max(total - page, page), fetches = 0;
      !envelope && fetches < MAX_EXTRA_HISTORY_PAGE_FETCHES;
      offset += page, fetches += 1
    ) {
      const older = await this.#rawHistory(scope, offset)
      envelope = older.some((row) => isRecord(row) && isSetupEnvelopeRow(row))
      if (older.length < page) break
    }
    return { state: "in-use" as const, envelope, running, fence }
  }

  /**
   * Takes an invited Session back to before its envelope, the first of a
   * broken setup's rows, fenced on the numbers its rows were read on: a
   * Session written to since refuses the rewind as a conflict, and nothing
   * changes. Answers whether Hermes took it back.
   */
  async #rewindSetup(
    scope: HermesAttachmentScope,
    read: {
      envelopeRowId?: number
      fence?: Readonly<HermesSessionNumbers>
    }
  ) {
    const { envelopeRowId, fence } = read
    if (envelopeRowId === undefined || !fence) return false
    let receipt: unknown
    try {
      receipt = await this.transport.request("session.mutate", {
        request_id: randomUUID(),
        expected_revision: fence.revision,
        expected_generation: fence.executionGeneration,
        operation: "rewind",
        payload: { target_message_id: envelopeRowId },
        ...sessionParams(scope),
      })
    } catch (error) {
      if (!(error instanceof HermesRpcRejectedError)) throwUnavailable(error)
      if (isFenceRefusal(error))
        this.#attachments.updateNumbers(scope, error.data)
      this.#log?.warn(
        {
          profile: scope.agentId,
          sessionId: scope.providerSessionId,
          ...(error.reason ? { refusal: error.reason } : {}),
        },
        "hermes.invite.setup_rewind_refused"
      )
      return false
    }
    this.#attachments.updateNumbers(scope, receipt)
    return true
  }

  /**
   * Runs the invitation's setup turn on a Session with no row. A setup that
   * ends without the Agent's reply was stopped already; it is taken back to
   * before its envelope once, and the open is unavailable, so the next one
   * sets it up again; one the rewind cannot take back is read again then.
   */
  async #setUpInvitedSession(
    scope: HermesAttachmentScope,
    instruction: string
  ) {
    const turn = this.#turnScope(scope)
    let replied = false
    let cause: unknown
    try {
      replied = await runGuestSetup(
        {
          concealed: this.#concealed,
          submit: (text) =>
            this.native.submit({
              scope: turn,
              text,
              // No run has it, and Hermes runs one id once: each setup has its own.
              turnId: `aos-guest-setup-${randomUUID()}`,
              hidden: true,
            }),
          interrupt: (generation) => this.native.interrupt(turn, generation),
          respond: async (method, params) =>
            this.#attachments.updateNumbers(
              scope,
              await this.transport.request(method, {
                ...params,
                // A connection card names its Session as its owner, and Hermes
                // refuses any other key.
                ...(method === "connection.respond"
                  ? { profile: scope.agentId }
                  : sessionParams(scope)),
              })
            ),
          hold: (lost) =>
            this.#attachments.subscribe(scope, (signal) => {
              if (signal.kind === "lost") lost()
            }),
          clock: this.#clock,
          timeoutMs: this.#guestSetupMs,
          ...(this.#log ? { log: this.#log } : {}),
        },
        scope.providerSessionId,
        instruction
      )
    } catch (error) {
      cause = error
    }
    const fields = {
      profile: scope.agentId,
      sessionId: scope.providerSessionId,
    }
    if (replied) {
      this.#invitesReady.add(
        attachmentInfoKey(scope.agentId, scope.providerSessionId)
      )
      return
    }
    this.#log?.warn(
      { ...fields, ...(cause ? { reason: publicReason(cause) } : {}) },
      "hermes.invite.setup_failed"
    )
    try {
      const read = await this.#readInvitedSession(scope)
      if (read.state === "broken" && !read.running)
        await this.#rewindSetup(scope, read)
    } catch (error) {
      this.#log?.warn(
        { ...fields, reason: publicReason(error) },
        "hermes.invite.setup_rewind_failed"
      )
    }
    throw new HermesUnavailableError({ cause })
  }

  publicError(cause: unknown) {
    if (cause instanceof HermesAuthenticationError)
      return failureOf("runtime_authentication_required", cause)
    if (
      cause instanceof HermesAgentNotFoundError ||
      cause instanceof HermesSessionNotFoundError ||
      cause instanceof HermesSessionGoneError ||
      cause instanceof HermesWorkspaceScopeError ||
      cause instanceof HermesContentScopeError ||
      // The artifact is still authoritative history, but the provider no longer
      // holds its bytes: "not found" is the honest answer, and unlike a 503 it
      // never invites a retry that cannot succeed.
      cause instanceof HermesContentUnreadableError
    )
      return failureOf("gone", cause)
    if (
      cause instanceof HermesRevisionConflictError ||
      cause instanceof HermesSessionConflictError ||
      cause instanceof HermesForkConflictError
    )
      return failureOf("revision_conflict", cause)
    // Hermes holds the Session and keeps refusing this write: no retry helps.
    if (cause instanceof HermesSessionWriteRefusedError)
      return failureOf("unsupported", cause)
    // A write that went out with no known result may have landed, so the
    // browser reconciles before trying it again. A read never reaches here:
    // each read path reports the same lost answer as an outage.
    if (
      cause instanceof HermesRpcUncertainError ||
      cause instanceof HermesForkUncertainError
    )
      return failureOf("uncertain", cause)
    // Hermes refuses to fork a Session with no visible message yet; the same
    // fork meets the same refusal until one is sent. A model choice it cannot
    // take is refused before anything is written.
    if (
      cause instanceof HermesForkRefusedError ||
      cause instanceof HermesModelChoiceRefusedError
    )
      return failureOf("invalid_request", cause)
    // An unconfirmed Stop is not an outage: Hermes may have accepted it, so the
    // browser must reconcile instead of treating the Session as unavailable.
    if (cause instanceof HermesTurnPublicError)
      return (
        publicFailure(cause, TURN_FAILURES) ?? failureOf("unavailable", cause)
      )
    if (
      cause instanceof HermesWorkspaceUnavailableError ||
      cause instanceof HermesContentUnavailableError ||
      cause instanceof HermesUnavailableError ||
      (cause instanceof HermesInteractionPublicError &&
        cause.code === "HGW_PROVIDER_UNAVAILABLE")
    )
      return failureOf("unavailable", cause)
    if (cause instanceof HermesInteractionPublicError)
      return failureOf(
        cause.code === "HGW_INTERACTION_NOT_FOUND" ? "gone" : "invalid_request",
        cause
      )
    return undefined
  }

  #retainedInfo(agentId: string, publicSessionId: string) {
    const storedId = storedSessionIdentity(agentId, publicSessionId)
    return storedId
      ? this.#attachmentInfo.get(attachmentInfoKey(agentId, storedId))
      : undefined
  }

  /**
   * Folds a Session-info change this server applied into the retained record, so
   * the Session's own model state is fresh before Hermes echoes it back.
   */
  #recordSessionInfo(
    agentId: string,
    publicSessionId: string,
    patch: Readonly<NativeRecord>
  ) {
    const storedId = storedSessionIdentity(agentId, publicSessionId)
    if (!storedId) return
    const key = attachmentInfoKey(agentId, storedId)
    const retained = this.#attachmentInfo.get(key)
    this.#attachmentInfo.set(key, {
      ...retained,
      info: { ...(isRecord(retained?.info) ? retained.info : {}), ...patch },
    })
  }

  /**
   * Hermes pushes `session.info` after every model, effort, and activity change.
   * Retaining the latest one keeps workspace reads off the attach-time snapshot,
   * which would otherwise report the Session's model for the life of the socket.
   */
  #retainObservedInfo(event: unknown) {
    if (!isRecord(event) || event.type !== "session.info") return
    if (!validLiveSessionId(event.session_id)) return
    const bound = this.#attachments.scopeFor(event.session_id)
    const payload = isRecord(event.payload) ? event.payload : undefined
    if (!bound || !payload) return
    const key = attachmentInfoKey(bound.agentId, bound.providerSessionId)
    const retained = this.#attachmentInfo.get(key)
    this.#attachmentInfo.set(key, {
      ...retained,
      info: payload,
      ...(typeof payload.running === "boolean"
        ? { running: payload.running }
        : {}),
    })
  }

  /** The queue reads each frame that moves it, before a run is shown it. */
  #observeQueue(value: unknown) {
    const event = nativeEvent(value)
    const scope = event && this.#attachments.scopeFor(event.session_id)
    if (event && scope) this.#promptQueue.observe(scope, event)
  }

  /**
   * Each frame of a bound Session moves the numbers its binding holds: its
   * sequence and replay epoch, and the execution it ran in. A turn moves the
   * Session's revision with no write receipt, so its `session.info` is where
   * the revision a later write presents is learnt, as a mutation's
   * `session.updated` names the one it committed.
   */
  /**
   * A turn's measured context (`session.usage`, and the `usage` its
   * completion carries): kept for the Session and its model, newest last,
   * so a breakdown with no agent behind it still reads against a window.
   */
  #observeUsage(event: unknown) {
    if (
      !isRecord(event) ||
      (event.type !== "session.usage" && event.type !== "message.complete") ||
      !validLiveSessionId(event.session_id)
    )
      return
    const bound = this.#attachments.scopeFor(event.session_id)
    const usage =
      isRecord(event.payload) && isRecord(event.payload.usage)
        ? event.payload.usage
        : undefined
    const window = usage?.context_max
    if (
      !bound ||
      !usage ||
      typeof window !== "number" ||
      !Number.isSafeInteger(window) ||
      window <= 0
    )
      return
    remember(
      this.#measuredUsage,
      attachmentInfoKey(bound.agentId, bound.providerSessionId),
      usage
    )
    const model = trimmedText(usage.model)
    if (model) remember(this.#modelWindows, model, window)
  }

  /**
   * What this process measured of a Session's context, for its reading: the
   * occupancy its last turn measured, and the window of its model.
   */
  #measured(scope: { agentId: string; providerSessionId: string }) {
    const usage = this.#measuredUsage.get(
      attachmentInfoKey(scope.agentId, scope.providerSessionId)
    )
    const info = this.#retainedInfo(scope.agentId, scope.providerSessionId)
    const model =
      trimmedText(usage?.model) ??
      (isRecord(info?.info) ? trimmedText(info.info.model) : undefined)
    const window =
      (model ? this.#modelWindows.get(model) : undefined) ??
      (typeof usage?.context_max === "number" ? usage.context_max : undefined)
    return {
      ...(usage && usage.context_used !== undefined ? { usage } : {}),
      ...(window ? { window } : {}),
    }
  }

  /**
   * A compaction moved the Session's occupancy, not its model's window: only
   * the window it measured is kept, until its next turn measures again.
   */
  #forgetOccupancy(scope: { agentId: string; providerSessionId: string }) {
    const key = attachmentInfoKey(scope.agentId, scope.providerSessionId)
    const usage = this.#measuredUsage.get(key)
    if (usage)
      this.#measuredUsage.set(key, {
        model: usage.model,
        context_max: usage.context_max,
      })
  }

  #observeNumbers(event: unknown) {
    if (!isRecord(event) || !validLiveSessionId(event.session_id)) return
    const bound = this.#attachments.scopeFor(event.session_id)
    if (!bound) return
    this.#attachments.updateNumbers(bound, event)
    if (event.type === "session.info" || event.type === "session.updated")
      this.#attachments.updateNumbers(bound, event.payload)
  }

  async #requireResumedSession(agentId: string, publicSessionId: string) {
    const storedId = storedSessionIdentity(agentId, publicSessionId)
    if (!storedId) throw new HermesSessionNotFoundError()
    await this.getSession(agentId, storedId)
    await this.#attachments.ensure(this.#scope(agentId, storedId))
    const resumed = this.#attachmentInfo.get(
      attachmentInfoKey(agentId, storedId)
    )
    const info = resumed && isRecord(resumed.info) ? resumed.info : undefined
    return {
      agentId,
      providerSessionId: storedId,
      resumed: true,
      active: this.#resumedRunning(agentId, storedId),
      usage: info?.usage,
      info: info ?? resumed,
    }
  }

  /**
   * Last known native turn state of a bound Session, from the authoritative
   * `session.resume` payload the registry recorded.
   */
  #resumedRunning(agentId: string, sessionId: string) {
    return resumedRunning(
      this.#attachmentInfo.get(attachmentInfoKey(agentId, sessionId))
    )
  }

  /**
   * What `find` makes of the first page of raw rows that answers it, newest
   * page first: a long Session's row can sit far past the newest page, so the
   * scan keeps reading older pages until Hermes runs out.
   */
  async #scanRawHistory<T>(
    scope: RawHistoryScope,
    find: (rows: readonly unknown[]) => T | undefined
  ) {
    for (let offset = 0; ; offset += this.#rawHistoryPage) {
      const rows = await this.#rawHistory(scope, offset)
      const found = find(rows)
      if (found !== undefined || rows.length < this.#rawHistoryPage)
        return found
    }
  }

  async #rawHistory(scope: RawHistoryScope, offset = 0) {
    return (await this.#rawPage(scope, offset)).rows
  }

  /** One raw page of rows, newest first, with the pagination Hermes sent. */
  async #rawPage(scope: RawHistoryScope, offset: number) {
    if (!this.#dashboard) throw new HermesUnavailableError()
    const storedId = storedSessionIdentity(
      scope.agentId,
      scope.providerSessionId
    )
    if (!storedId) throw new HermesSessionNotFoundError()
    let value: unknown
    try {
      value = await this.#dashboard.getSessionMessages(
        scope.agentId,
        storedId,
        this.#rawHistoryPage,
        offset
      )
    } catch (error) {
      // No row is a transcript of none for a Session Hermes holds unused.
      if (
        error instanceof HermesHttpError &&
        error.status === 404 &&
        resumedUnused(this.#retainedInfo(scope.agentId, storedId))
      )
        return { rows: [] as unknown[], pagination: undefined }
      throw error
    }
    if (
      !isRecord(value) ||
      value.session_id !== storedId ||
      !Array.isArray(value.messages)
    )
      throw new HermesUnavailableError()
    // A stored envelope names a setup admission, which no replay shows, in a
    // Session its latest resume answer named invited.
    this.#concealed.stored(storedId, value.messages)
    return { rows: value.messages, pagination: value.pagination }
  }

  async workspaceCapabilities(agentId: string, publicSessionId: string) {
    let slashCommands
    try {
      slashCommands = {
        status: "available" as const,
        scope: "session" as const,
        commands: await this.slashCommands(agentId, publicSessionId),
      }
    } catch {
      slashCommands = {
        status: "unavailable" as const,
        reason: "command-catalog-unavailable",
      }
    }
    return {
      workspace: { ...this.#workspace.capabilities(), slashCommands },
      interactions: {
        ...this.interactions.capabilities(),
        steering: {
          status: "available" as const,
          scope: "active-turn" as const,
          semantics: "visible-user-message" as const,
          input: "text" as const,
          fallback: "provider-queue" as const,
        },
        // A send naming its source truncates the stored turns from it.
        rewind: { status: "available" as const, scope: "user-turn" as const },
      },
      content: this.#content.capabilities(),
    }
  }

  models(agentId: string, sessionId: string) {
    return this.#workspace.models(agentId, sessionId)
  }

  updateModel(
    agentId: string,
    sessionId: string,
    patch: SessionModelUpdateRequest
  ) {
    return this.#workspace.updateModel(agentId, sessionId, patch)
  }

  context(agentId: string, sessionId: string) {
    return this.#workspace.context(agentId, sessionId)
  }

  todos(agentId: string, sessionId: string) {
    return this.#workspace.todos(agentId, sessionId)
  }

  activity(agentId: string, sessionId: string) {
    return this.#workspace.activity(agentId, sessionId)
  }

  async pendingInteractions(
    agentId: string,
    publicSessionId: string,
    requestedTurnId?: string
  ) {
    const storedId = storedSessionIdentity(agentId, publicSessionId)
    if (!storedId) throw new HermesSessionNotFoundError()
    await this.getSession(agentId, storedId)
    const turnId = requestedTurnId ?? "aos-hermes-restored-interaction"
    return {
      turnId,
      ...(await this.interactions.resume({
        agentId,
        providerSessionId: storedId,
        sessionId: publicSessionId,
      })),
    }
  }

  stageAttachments(
    agentId: string,
    sessionId: string,
    attachments: readonly HermesContentAttachment[]
  ) {
    return this.#content.stage(agentId, sessionId, attachments)
  }

  artifact(
    agentId: string,
    sessionId: string,
    artifactId: string
  ): ReturnType<ServerRuntime["artifact"]> {
    return this.#content.artifact(agentId, sessionId, artifactId)
  }

  transcribe(
    agentId: string,
    bytes: Uint8Array,
    mimeType: string,
    signal?: AbortSignal
  ) {
    return this.#content.transcribe(agentId, bytes, mimeType, signal)
  }

  speak(agentId: string, text: string, signal?: AbortSignal) {
    return this.#content.speak(agentId, text, signal)
  }

  /** The native profile rows, each checked where it is read. */
  async #profiles(): Promise<unknown[]> {
    try {
      return nativeProfiles(
        await this.transport.request("profiles.list", {
          include_sessions: false,
        })
      )
    } catch (error) {
      throwUnavailable(error)
    }
  }

  /**
   * The catalog, one profile row at a time. A row that is not an Agent, or
   * repeats an Agent's name, costs that row alone and leaves a warning; a
   * skip that leaves no Agent a person can pick is an outage.
   */
  async listAgents(): Promise<AgentCatalogResponse> {
    try {
      const profiles = await this.#profiles()
      const agents: AgentCatalogEntry[] = []
      const named = new Set<string>()
      let skipped = 0
      for (const profile of profiles) {
        const agent = catalogEntry(profile)
        if (!agent || named.has(agent.summary.id)) {
          skipped += 1
          this.#log?.warn(
            { profile: loggedId(profile, "name") },
            "hermes.profile.skipped"
          )
          continue
        }
        named.add(agent.summary.id)
        agents.push(agent)
      }
      if (skipped > 0 && !agents.some(({ selectable }) => selectable))
        throw new HermesUnavailableError()
      return AgentCatalogResponseSchema.parse({
        revision: catalogRevision(agents),
        agents,
      })
    } catch (error) {
      throwUnavailable(error)
    }
  }

  /**
   * The folder Hermes resolves for the profile's project: `config.get
   * project`, never the profile row's `path`, which is its home.
   */
  async agentFolder(agentId: string): Promise<string | undefined> {
    try {
      const payload = await this.transport.request("config.get", {
        key: "project",
        profile: agentId,
      })
      if (!isRecord(payload)) throw new HermesUnavailableError()
      const folder = trimmedText(payload.cwd)
      return folder?.startsWith("/") ? folder : undefined
    } catch (error) {
      throwUnavailable(error)
    }
  }

  async runtimeInfo(): Promise<RuntimeInfo> {
    let visibilityAvailable: boolean
    try {
      const catalog = await this.listAgents()
      visibilityAvailable = catalog.agents.every(
        ({ revision }) => revision !== "unavailable"
      )
    } catch (error) {
      if (error instanceof HermesAuthenticationError) throw error
      return RuntimeInfoSchema.parse({
        runtime: { id: "hermes", name: "Hermes" },
        status: "unavailable",
        capabilities: {
          agentCatalog: {
            status: "unavailable",
            reason: "temporarily-unavailable",
          },
          agentVisibility: {
            status: "unavailable",
            reason: "temporarily-unavailable",
          },
          sessionCatalog: {
            status: "unavailable",
            reason: "temporarily-unavailable",
          },
          sessionHistory: {
            status: "unavailable",
            reason: "temporarily-unavailable",
          },
          sessionDetail: {
            status: "unavailable",
            reason: "temporarily-unavailable",
          },
          sessionCreation: {
            status: "unavailable",
            reason: "temporarily-unavailable",
          },
          sessionTitle: {
            status: "unavailable",
            reason: "temporarily-unavailable",
          },
          sessionArchival: {
            status: "unavailable",
            reason: "temporarily-unavailable",
          },
          sessionPin: {
            status: "unavailable",
            reason: "temporarily-unavailable",
          },
          sessionDeletion: {
            status: "unavailable",
            reason: "temporarily-unavailable",
          },
          sessionTurn: {
            status: "unavailable",
            reason: "temporarily-unavailable",
          },
          sessionStop: {
            status: "unavailable",
            reason: "temporarily-unavailable",
          },
          sessionSteer: {
            status: "unavailable",
            reason: "temporarily-unavailable",
          },
          sessionReadState: {
            status: "unavailable",
            reason: "temporarily-unavailable",
          },
        },
      })
    }
    return RuntimeInfoSchema.parse({
      runtime: { id: "hermes", name: "Hermes" },
      status: "ready",
      capabilities: {
        agentCatalog: { status: "available" },
        agentVisibility: visibilityAvailable
          ? { status: "available", concurrency: "revision" }
          : { status: "unavailable", reason: "native-revision-unavailable" },
        sessionCatalog: {
          status: "available",
          scope: "workspace",
          order: "recent",
          defaultPageSize: 50,
          maxPageSize: 100,
          maxWindow: SESSION_CATALOG_MAX_WINDOW,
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
    })
  }

  async updateAgent(
    agentId: string,
    patch: AgentUpdatePatch,
    observedRevision: string
  ): Promise<AgentUpdateResponse> {
    // Hermes keeps no archive for a profile: Bot Mode's `hidden` only leaves
    // the roster, and deleting one is not archiving it.
    if (patch.archived !== undefined)
      throw new ServerAgentUpdateUnsupportedError()
    // Re-checked here so no caller can reach the native write with a bad value.
    if (
      !AgentAvatarSchema.nullable().optional().safeParse(patch.avatar)
        .success ||
      !AgentPositionSchema.optional().safeParse(patch.position).success ||
      !AgentDisplayNameSchema.optional().safeParse(patch.displayName).success
    )
      throw new ServerAgentUpdateUnsupportedError()
    if (patch.displayName !== undefined) {
      // Edited on its own, as every client edits a name.
      if (
        Object.entries(patch).some(
          ([key, value]) => key !== "displayName" && value !== undefined
        )
      )
        throw new ServerAgentUpdateUnsupportedError()
    }
    if (patch.description !== undefined) {
      // Its own `profiles.configure` section, applied apart from `ui_meta`,
      // so it travels alone rather than half-landing beside another field.
      const { description, ...rest } = patch
      if (Object.values(rest).some((value) => value !== undefined))
        throw new ServerAgentUpdateUnsupportedError()
      return await this.#describeAgent(agentId, description, observedRevision)
    }
    // The list row is the only read that carries the CAS revisions and the
    // stored keys the write must preserve; `profiles.configure` then compares
    // those revisions itself and rejects the whole write on any mismatch, so a
    // write that races another client is rejected by Hermes rather than by a
    // second read here.
    const profile = (await this.#profiles()).find(
      // The copy the catalog lists: the first readable row of that name.
      (row): row is NativeRecord =>
        isRecord(row) &&
        trimmedText(row.name) === agentId &&
        catalogEntry(row) !== undefined
    )
    if (!profile) throw new HermesAgentNotFoundError()
    const current = projectProfile(profile)
    const revisions = nativeRevisions(profile)
    if (!current.editable || !revisions) throw new HermesUnavailableError()
    if (current.revision !== observedRevision)
      throw new HermesRevisionConflictError()

    const writes: Partial<Record<UiMetaKey, NativeRecord>> = {}
    if (patch.visibility !== undefined)
      writes["hermes-bots"] = {
        ...nativeNamespace(profile, "hermes-bots"),
        hidden: patch.visibility === "hidden",
      }
    // The Bot Mode title, the name the Hermes desktop's Edit Profile writes
    // and shows before `display_name`; the profile's id never changes.
    if (patch.displayName !== undefined)
      writes["hermes-bots"] = {
        ...nativeNamespace(profile, "hermes-bots"),
        title: AgentDisplayNameSchema.parse(patch.displayName),
      }
    if (
      patch.avatar !== undefined ||
      patch.muted !== undefined ||
      patch.position !== undefined
    ) {
      // One write from the stored keys, so every other key survives and an
      // avatar, a mute, and a position in one patch all land; null drops the
      // avatar, unmute the key.
      const aos = { ...nativeNamespace(profile, "aos") }
      if (patch.avatar === null) delete aos.avatar
      else if (patch.avatar !== undefined) aos.avatar = patch.avatar
      if (patch.muted === false) delete aos.muted
      else if (patch.muted) aos.muted = true
      if (patch.position !== undefined) aos.position = patch.position
      writes.aos = aos
    }
    const touched = UI_META_KEYS.filter((key) => writes[key] !== undefined)

    let configured: unknown
    try {
      configured = await this.transport.request("profiles.configure", {
        name: agentId,
        ui_meta: writes,
        ui_meta_expected_revisions: Object.fromEntries(
          touched.map((key) => [key, revisions[key]])
        ),
      })
    } catch (error) {
      if (error instanceof HermesRpcUncertainError) throw error
      throwUnavailable(error)
    }
    const applied =
      isRecord(configured) && isRecord(configured.applied)
        ? configured.applied
        : undefined
    if (applied?.ui_meta !== true) {
      if (applied && isRecord(applied.ui_meta_conflicts))
        throw new HermesRevisionConflictError()
      throw new HermesUnavailableError()
    }

    const confirmed = await this.listAgents()
    const agent = confirmed.agents.find(({ summary }) => summary.id === agentId)
    if (
      !agent ||
      (patch.visibility !== undefined &&
        agent.visibility !== patch.visibility) ||
      (patch.avatar !== undefined &&
        (agent.summary.avatar ?? null) !== patch.avatar) ||
      (patch.muted !== undefined &&
        (agent.summary.muted ?? false) !== patch.muted) ||
      (patch.position !== undefined && agent.position !== patch.position) ||
      (patch.displayName !== undefined &&
        agent.summary.name !== patch.displayName.trim())
    )
      throw new HermesUnavailableError()
    return AgentUpdateResponseSchema.parse({
      revision: confirmed.revision,
      agent,
    })
  }

  /**
   * Writes the profile's own description with `profiles.configure`, which
   * has no compare-and-set for it: the observed revision is checked against
   * the row read just before, and the last writer wins.
   */
  async #describeAgent(
    agentId: string,
    description: string,
    observedRevision: string
  ): Promise<AgentUpdateResponse> {
    const parsed = AgentDescriptionSchema.safeParse(description)
    if (!parsed.success) throw new ServerAgentUpdateUnsupportedError()
    const profile = (await this.#profiles()).find(
      (row): row is NativeRecord =>
        isRecord(row) &&
        trimmedText(row.name) === agentId &&
        catalogEntry(row) !== undefined
    )
    if (!profile) throw new HermesAgentNotFoundError()
    if (projectProfile(profile).revision !== observedRevision)
      throw new HermesRevisionConflictError()
    let configured: unknown
    try {
      configured = await this.transport.request("profiles.configure", {
        name: agentId,
        description: parsed.data,
      })
    } catch (error) {
      if (error instanceof HermesRpcUncertainError) throw error
      throwUnavailable(error)
    }
    if (
      !isRecord(configured) ||
      !isRecord(configured.applied) ||
      configured.applied.description !== true
    )
      throw new HermesUnavailableError()
    const confirmed = await this.listAgents()
    const agent = confirmed.agents.find(({ summary }) => summary.id === agentId)
    if (!agent || (agent.summary.description ?? "") !== parsed.data)
      throw new HermesUnavailableError()
    return AgentUpdateResponseSchema.parse({
      revision: confirmed.revision,
      agent,
    })
  }

  async close() {
    this.interactions.close()
    await this.#attachments.close()
    await this.transport.close?.()
  }

  async #resumeNative(scope: HermesAttachmentScope) {
    let payload: unknown
    try {
      // A reattach Hermes fences while it settles a disconnect is let through
      // once it has settled, so the caller never sees the fence.
      payload = await retryTransient(
        () =>
          this.transport.request("session.resume", {
            omit_messages: true,
            ...sessionParams(scope),
          }),
        this.#retry
      )
    } catch (error) {
      // A resume addresses the durable Session, so a gone answer means Hermes
      // holds no record of it; every other failure stays an outage.
      if (isSessionGone(error))
        throw new HermesSessionGoneError({ cause: error })
      throwUnavailable(error)
    }
    return this.#bindingOf(scope, await this.#resolveLostTurns(scope, payload))
  }

  /**
   * Acknowledges each turn a resume lists as lost before anything else is
   * admitted for the Session. Hermes recovers a turn its process died in as
   * an `unknown` admission and pauses the Session's queue behind it: a send
   * waits there forever and a rewind is refused (`unknown_execution`), until
   * a client acknowledges it with `prompt.resolve_unknown` under that row's
   * own generation (`gateway/session_authority.py` `resolve_unknown`, as
   * Hermes Desktop does, `apps/desktop/src/api/canonical-protocol.ts:428`).
   * The turn itself was ended when its link was lost; one Hermes refuses to
   * acknowledge leaves the Session unavailable rather than paused.
   */
  async #resolveLostTurns(scope: HermesAttachmentScope, payload: unknown) {
    if (!isRecord(payload) || !Array.isArray(payload.pending)) return payload
    const lost = payload.pending.filter(lostAdmission)
    for (const { admission_id, execution_generation } of lost) {
      const key = `${sessionKey(scope)}\u0000${admission_id}`
      if (this.#resolvedLost.has(key)) continue
      try {
        await this.transport.request("prompt.resolve_unknown", {
          admission_id,
          execution_generation,
          ...sessionParams(scope),
        })
      } catch (error) {
        this.#log?.warn(
          {
            profile: scope.agentId,
            sessionId: scope.providerSessionId,
            ...(error instanceof HermesRpcRejectedError && error.reason
              ? { refusal: error.reason }
              : {}),
          },
          "hermes.session.lost_turn_unresolved"
        )
        throw new HermesUnavailableError({ cause: error })
      }
      this.#resolvedLost.add(key)
      this.#log?.info(
        { profile: scope.agentId, sessionId: scope.providerSessionId },
        "hermes.session.lost_turn_resolved"
      )
    }
    return lost.length === 0
      ? payload
      : {
          ...payload,
          pending: payload.pending.filter((row) => !lost.includes(row)),
        }
  }

  /**
   * What a resume or create answer binds the Session to, its answer retained
   * as the Session's latest state, and the prompts it lists as still open
   * reconciled, as every resume's must be.
   */
  #bindingOf(scope: HermesAttachmentScope, payload: unknown): HermesBinding {
    if (!isRecord(payload) || !validLiveSessionId(payload.session_id))
      throw new HermesUnavailableError()
    this.#attachmentInfo.set(
      attachmentInfoKey(scope.agentId, scope.providerSessionId),
      payload
    )
    this.#promptQueue.resumed(scope, payload)
    // A setup Hermes runs is known by its envelope among the pending
    // admissions of an invited Session, whichever process sent it.
    this.#concealed.listed(
      payload.session_id,
      payload.pending,
      this.#clock.now(),
      isInvitedSession(payload.info)
    )
    // What a setup turn asks is the setup's to decline, never a prompt here.
    if (!this.#concealed.running(payload.session_id))
      this.interactions.reconcile(scope, payload)
    this.#showThoughts(scope)
    return {
      liveSessionId: payload.session_id,
      numbers: sessionNumbers(payload),
    }
  }

  /**
   * Asks Hermes to stream the Session's thoughts, as its own ACP client does
   * on every attach (`_request_live_reasoning`, `acp_adapter/gateway_server.py`):
   * it streams none of an `acp` Session's until a viewer asks, and forgets it
   * was asked when it restarts. History always holds them, and a thought can
   * open a response, so a turn streamed without them would number its replies
   * otherwise than a reload does. The flag is the live Session's, no setting,
   * and nothing waits on it: a refusal is only logged.
   */
  #showThoughts(scope: HermesAttachmentScope) {
    this.transport
      .request("config.set", {
        key: "show_reasoning",
        value: "1",
        ...sessionParams(scope),
      })
      .catch((error: unknown) =>
        this.#log?.warn(
          {
            profile: scope.agentId,
            sessionId: scope.providerSessionId,
            reason: publicReason(error),
          },
          "hermes.session.thoughts_hidden"
        )
      )
  }

  /**
   * Releases this socket's viewer of an idle Session. Nothing is freed:
   * Hermes marks an idle `acp` row ended, keeps listing it, and reopens it on
   * its next turn.
   */
  async #detachSession(scope: HermesAttachmentScope, subscriptionId: string) {
    await this.transport.request("session.detach", {
      subscription_id: subscriptionId,
      ...sessionParams(scope),
    })
  }

  async slashCommands(agentId: string, publicSessionId: string) {
    const scope = await this.#requireResumedSession(agentId, publicSessionId)
    try {
      return await nativeSlashCommands(this.transport, sessionParams(scope))
    } catch (error) {
      throwUnavailable(error)
    }
  }

  /**
   * One native page, validated row by row. Hermes back-fills every pinned
   * Session the page missed onto its tail (`include_pinned=True`, with no query
   * parameter to turn it off), so a page can exceed `limit` and a pinned
   * Session recurs on every page. Only the first `limit` rows are the page;
   * `rows` counts every row Hermes sent, which is what proves a page short.
   */
  async #nativeSessionPage(
    profile: string,
    limit: number,
    offset: number
  ): Promise<{
    sessions: Session[]
    hidden: NativeRecord[]
    rows: number
    total: number
  }> {
    if (!this.#dashboard) throw new HermesUnavailableError()
    let payload: unknown
    try {
      payload = await this.#dashboard.listSessions(profile, limit, offset)
    } catch (error) {
      throwUnavailable(error)
    }
    if (!isRecord(payload) || !Array.isArray(payload.sessions))
      throw new HermesUnavailableError()
    const rows = payload.sessions.length
    const { sessions, hidden } = nativeSessions(
      profile,
      payload.sessions.slice(0, limit),
      (sessionId) => this.#skippedSession(profile, sessionId),
      (row, storedId) => this.#unlisted(profile, row, storedId)
    )
    // A malformed count stays an error even where a short page replaces it.
    if (
      payload.total !== undefined &&
      !(Number.isSafeInteger(payload.total) && (payload.total as number) >= 0)
    )
      throw new HermesUnavailableError()
    const total = typeof payload.total === "number" ? payload.total : rows
    return { sessions, hidden, rows, total }
  }

  /**
   * Whether a list or search leaves a row out: a Session nothing used, which
   * this process holds no binding, turn, admission or prompt of. A Session
   * this gateway created and nobody prompted is the shared catalog's to hide
   * while it holds it (`src/core/catalog.ts`); this rule hides what that misses
   * once nothing holds it here: one left over by a restart, a lost create
   * answer or a failed discard, and one another Hermes client opened and left.
   */
  #unlisted(profile: string, row: NativeRecord, storedId: string) {
    return (
      unusedRow(row) && !this.#attachments.holds(this.#scope(profile, storedId))
    )
  }

  /** Warns that one stored row was left out, by its ids alone. */
  #skippedSession(profile: string, sessionId: string | undefined) {
    this.#log?.warn({ profile, sessionId }, "hermes.session.skipped")
  }

  /**
   * The newest `length` Sessions of one profile, each exactly once and in
   * Hermes's order. Read contiguously from offset 0: every back-filled pin the
   * `limit` cut misses is either already read or sits further down, where its
   * own page carries it; on the short last page it is already read.
   *
   * Hermes counts `total` without the list's hidden-row filter, so once a short
   * page proves the list exhausted, the rows read are the total.
   *
   * A row that cannot be read costs that row alone, and the next page refills
   * the gap. Only the whole read keeping nothing of the rows Hermes sent is an
   * unreadable list: a refill page can hold nothing but skipped rows. A row
   * left unlisted as unused was read, and refilled the same way. Pages keep
   * one size, so a run of skipped or unlisted rows costs a page rather than a
   * call per row, and no row past the catalog window is read: a listable row
   * beyond it is left unlisted, and the list ends there. Hermes' `total`
   * counts the unlisted rows read too, so they come off it.
   *
   * The unused rows read are this Agent's leftovers a sweep may delete, once
   * the list has answered.
   */
  async #sessionPrefix(
    profile: string,
    length: number
  ): Promise<{ sessions: Session[]; total: number }> {
    if (!Number.isSafeInteger(length) || length > SESSION_CATALOG_MAX_WINDOW)
      throw new HermesUnavailableError()
    const sessions: Session[] = []
    const seen = new Set<string>()
    const unused = new Map<string, NativeRecord>()
    let offset = 0
    let total = 0
    let read = 0
    let readable = 0
    let exhausted = false
    const limit = Math.min(100, length)
    while (sessions.length < length) {
      if (offset >= SESSION_CATALOG_MAX_WINDOW) {
        exhausted = true
        break
      }
      const page = await this.#nativeSessionPage(profile, limit, offset)
      total = page.total
      read += Math.min(limit, page.rows)
      readable += page.sessions.length + page.hidden.length
      for (const row of page.hidden) unused.set(trimmedText(row.id)!, row)
      for (const session of page.sessions) {
        if (seen.has(session.id)) continue
        seen.add(session.id)
        sessions.push(session)
      }
      offset += limit
      if (page.rows < limit) {
        exhausted = true
        break
      }
      if (offset >= total) break
    }
    if (read > 0 && readable === 0) throw new HermesUnavailableError()
    this.#sweepLater(profile, [...unused.values()])
    return {
      sessions: sessions.slice(0, length),
      total: exhausted
        ? sessions.length
        : Math.max(sessions.length, total - unused.size),
    }
  }

  async listSessions(profile: string, limit: number, offset: number) {
    const prefix = await this.#sessionPrefix(profile, offset + limit)
    const result = SessionCatalogResponseSchema.safeParse({
      sessions: prefix.sessions.slice(offset),
      total: prefix.total,
      limit,
      offset,
    })
    if (!result.success) throw new HermesUnavailableError()
    return result.data
  }

  async listAllSessions(limit: number, offset: number) {
    const prefixLength = offset + limit
    if (prefixLength > SESSION_CATALOG_MAX_WINDOW)
      throw new HermesUnavailableError()
    const profiles = (await this.listAgents()).agents.map(
      ({ summary }) => summary.id
    )
    const profilePages = await this.#eachProfile(profiles, (profile) =>
      this.#sessionPrefix(profile, prefixLength)
    )
    const merged = profilePages
      .flatMap(({ sessions }) => sessions)
      .sort(newestSessionFirst)
    const result = SessionCatalogResponseSchema.safeParse({
      sessions: merged.slice(offset, prefixLength),
      total: profilePages.reduce((sum, page) => sum + page.total, 0),
      limit,
      offset,
    })
    if (!result.success) throw new HermesUnavailableError()
    return result.data
  }

  /**
   * Hermes' own search, by Session id and then by message content, of one
   * profile or of every profile. Its rows carry no read state or pin.
   */
  async searchSessions(agentId: string | undefined, query: string) {
    const dashboard = this.#dashboard
    if (!dashboard) throw new HermesUnavailableError()
    const profiles =
      agentId === undefined
        ? (await this.listAgents()).agents.map(({ summary }) => summary.id)
        : [agentId]
    const found = await this.#eachProfile(profiles, async (profile) => {
      let payload: unknown
      try {
        payload = await dashboard.searchSessions(
          profile,
          query,
          HERMES_SEARCH_LIMIT
        )
      } catch (error) {
        throwUnavailable(error)
      }
      if (!isRecord(payload) || !Array.isArray(payload.results))
        throw new HermesUnavailableError()
      // A delegated child is no Session of the list: its content can match a
      // search even where the list leaves it out. A fork names a parent too,
      // and stays.
      const results = payload.results.filter(
        (row) => !isRecord(row) || trimmedText(row.source) !== SUBAGENT_SOURCE
      )
      const matches = nativeSessions(
        profile,
        results,
        (sessionId) => this.#skippedSession(profile, sessionId),
        (row, storedId) => this.#unlisted(profile, row, storedId)
      )
      // Results none of which can be read are this profile's outage.
      if (
        results.length > 0 &&
        matches.sessions.length + matches.hidden.length === 0
      )
        throw new HermesUnavailableError()
      return matches.sessions
    })
    const sessions = found
      .flat()
      .sort(newestSessionFirst)
      .slice(0, HERMES_SEARCH_LIMIT)
    const result = SessionCatalogResponseSchema.safeParse({
      sessions,
      total: sessions.length,
      limit: HERMES_SEARCH_LIMIT,
      offset: 0,
    })
    if (!result.success) throw new HermesUnavailableError()
    return result.data
  }

  /**
   * `read` of every profile, a few profiles at a time. One profile Hermes
   * cannot read, such as a new profile whose session store does not exist
   * yet, costs the reader that profile's rows alone and leaves a warning;
   * only Hermes failing every profile is an outage, and an authentication
   * failure is never a profile's.
   */
  async #eachProfile<T>(
    profiles: readonly string[],
    read: (profile: string) => Promise<T>
  ) {
    const results: T[] = []
    let unavailable: unknown
    for (let start = 0; start < profiles.length; start += PROFILE_FANOUT) {
      const batch = profiles.slice(start, start + PROFILE_FANOUT)
      const settled = await Promise.allSettled(batch.map(read))
      settled.forEach((outcome, index) => {
        if (outcome.status === "fulfilled") {
          results.push(outcome.value)
          return
        }
        if (!(outcome.reason instanceof HermesUnavailableError))
          throw outcome.reason
        unavailable = outcome.reason
        this.#log?.warn(
          { err: outcome.reason, profile: batch[index] },
          "hermes.profile.unavailable"
        )
      })
    }
    if (profiles.length > 0 && results.length === 0)
      throw new HermesUnavailableError({ cause: unavailable })
    return results
  }

  async history(
    profile: string,
    storedId: string,
    limit: number,
    offset: number
  ) {
    const dashboard = this.#dashboard
    if (!dashboard) throw new HermesUnavailableError()
    const { branched, invited } = await this.#storedSession(profile, storedId)
    const scope = { agentId: profile, providerSessionId: storedId }
    // The children its turns announced, each after the call that spawned it.
    const announced = this.#childSessions.childrenOf(scope)
    const projection = {
      branched,
      invited,
      steeredId: (anchor: string, text: string, occurrence: number) =>
        this.turns.steeredId(scope, { anchor, text, occurrence }),
      children: (toolCallId: string) =>
        announced.flatMap((report) =>
          report.toolCallId === toolCallId ? [childActivity(report)] : []
        ),
    }
    // This contract pages in conversation messages while Hermes pages in durable
    // rows, and an unbounded number of those rows are display chrome the
    // projection drops. A page that projects to nothing therefore means "keep
    // reading older rows", not "the conversation is empty".
    let rows: unknown[] = []
    let messages: Array<HermesHistoryMessage | SessionPlanActivityMessage> = []
    let pagination: { total: number; nextOffset: number } | undefined
    let resolve: McpToolNameResolver | undefined
    let scanOffset = offset
    for (
      let fetches = 0;
      fetches <= MAX_EXTRA_HISTORY_PAGE_FETCHES;
      fetches += 1
    ) {
      let payload: unknown
      try {
        payload = await dashboard.getSessionMessages(
          profile,
          storedId,
          limit,
          scanOffset
        )
      } catch (error) {
        // Only the first fetch's 404 is read as the Session's own
        // (`#unpersistedDraft`); one part way through the scan contradicts
        // the pages Hermes already served.
        if (
          error instanceof HermesHttpError &&
          error.status === 404 &&
          scanOffset === offset
        ) {
          await this.#unpersistedDraft(profile, storedId)
          return SessionHistoryResponseSchema.parse({
            sessionId: sessionId(profile, storedId),
            messages: [],
            total: 0,
            limit,
            offset,
            nextOffset: offset,
          })
        }
        throwUnavailable(error)
      }
      if (
        !isRecord(payload) ||
        trimmedText(payload.session_id) !== storedId ||
        !Array.isArray(payload.messages)
      )
        throw new HermesUnavailableError()
      const page = payload.messages
      this.#concealed.stored(storedId, page, invited)
      // Validate every fetch against the offset it asked for. The last fetch's
      // arithmetic also carries the whole scan, because its offset already
      // includes every row read before it.
      pagination = historyPagination(
        limit,
        scanOffset,
        page.length,
        payload.pagination
      )
      scanOffset = pagination.nextOffset
      // `order=latest` pages backwards, so each extra fetch holds the rows just
      // older than the ones already read. Projecting the accumulated array as a
      // whole also lets a tool row pair with an assistant tool call that landed
      // on an older page. Every page but the last projects to nothing, and one
      // page holds at most `limit` rows, so the projection stays within `limit`.
      rows = [...page, ...rows]
      resolve = await this.#mcpToolNames?.load(
        profile,
        hermesHistoryToolNames(page)
      )
      messages = projectHermesHistory(rows, resolve, this.#media, projection)
      // A short page means Hermes has no older rows left; an empty page says the
      // same even if a caller passed a degenerate limit.
      if (messages.length > 0 || page.length === 0 || page.length < limit) break
    }
    if (!pagination) throw new HermesUnavailableError()
    // The plan is the Session's current one, so only the newest page carries
    // it, read before the page drops any row, from the rows the projection
    // shows: a setup's own plan is the setup's.
    const setupReply = hermesSetupReply(rows, invited)
    const todos =
      offset === 0
        ? latestHermesTodos(rows.filter((_, index) => !setupReply.has(index)))
        : undefined
    // A page that stops short of the start begins at its oldest turn start, so
    // no turn is split across two pages; the rows before it are re-read as the
    // newest rows of the next page.
    const turnStart = hermesTurnStart(rows)
    if (pagination.nextOffset < pagination.total && turnStart > 0) {
      rows = rows.slice(turnStart)
      pagination = {
        ...pagination,
        nextOffset: pagination.nextOffset - turnStart,
      }
      messages = projectHermesHistory(rows, resolve, this.#media, projection)
    }
    // Hermes keeps a turn that failed out of its transcript, so the newest page
    // ending with an unanswered prompt, or with a tool call nothing answered,
    // is the one history load that asks Hermes for the retained turn. Every
    // other load leaves the Session alone.
    // Activity is no answer, so the newest page is judged by its messages.
    const prompt =
      offset === 0
        ? unansweredPrompt(
            messages.filter(
              (message): message is SessionMessage =>
                message.role !== "activity"
            )
          )
        : undefined
    // A failed setup turn is the setup's, which no reader is shown.
    const restored =
      prompt && !(invited && isFirstTurnEnvelope(prompt.content))
        ? await this.#restoredFailedTurn(profile, storedId, prompt)
        : undefined
    if (restored) messages.push(restored)
    // A child whose spawning call the turn never showed has no place among the
    // messages: the newest page carries it last.
    if (offset === 0)
      for (const report of announced)
        if (report.toolCallId === undefined)
          messages.push(childActivity(report))
    if (todos !== undefined)
      messages.push({
        id: `aos-plan:${sessionId(profile, storedId)}`,
        role: "activity",
        activityType: "PLAN",
        content: { todos },
      })
    const result = SessionHistoryResponseSchema.safeParse({
      sessionId: sessionId(profile, storedId),
      messages,
      total: pagination.total,
      limit,
      offset,
      nextOffset: pagination.nextOffset,
    })
    if (!result.success) throw new HermesUnavailableError()
    return result.data
  }

  /**
   * The whole transcript of a child Session a turn of `storedId` spawned, as
   * one page, read from the child's own stored rows; the children it spawned
   * in turn follow it. A child is one this gateway saw the Session's turns
   * announce, or one whose own row Hermes stored as delegated, by a chain of
   * delegated parents, from the Session. Past the page bound, the newest
   * messages are kept and the page says older ones exist.
   */
  async childHistory(
    profile: string,
    storedId: string,
    childSessionId: string
  ) {
    const dashboard = this.#dashboard
    if (!dashboard) throw new HermesUnavailableError()
    const scope = { agentId: profile, providerSessionId: storedId }
    if (!this.#childSessions.knows(scope, childSessionId))
      await this.#requireDelegated(profile, storedId, childSessionId)
    const rows: unknown[] = []
    let whole = false
    for (let page = 0; page < MAX_CHILD_HISTORY_FETCHES; page += 1) {
      let payload: unknown
      try {
        payload = await dashboard.getSessionMessages(
          profile,
          childSessionId,
          this.#rawHistoryPage,
          rows.length
        )
      } catch (error) {
        // Hermes stores a child's row only once the child has run a little.
        if (
          error instanceof HermesHttpError &&
          error.status === 404 &&
          rows.length === 0
        ) {
          whole = true
          break
        }
        throwUnavailable(error)
      }
      if (
        !isRecord(payload) ||
        trimmedText(payload.session_id) !== childSessionId ||
        !Array.isArray(payload.messages)
      )
        throw new HermesUnavailableError()
      // `order=latest` reads backwards, so each page is older than the last.
      rows.unshift(...payload.messages)
      if (payload.messages.length < this.#rawHistoryPage) {
        whole = true
        break
      }
    }
    const resolve = await this.#mcpToolNames?.load(
      profile,
      hermesHistoryToolNames(rows)
    )
    const messages = [
      ...projectHermesHistory(rows, resolve, this.#media),
      ...this.#childSessions
        .childrenOf(scope, childSessionId)
        .map(childActivity),
    ]
    const kept = messages.slice(-MAX_CHILD_HISTORY_MESSAGES)
    const result = SessionHistoryResponseSchema.safeParse({
      sessionId: childSessionId,
      messages: kept,
      total: kept.length,
      limit: MAX_CHILD_HISTORY_MESSAGES,
      offset: 0,
      nextOffset: kept.length,
      ...(whole && kept.length === messages.length ? {} : { truncated: true }),
    })
    if (!result.success) throw new HermesUnavailableError()
    return result.data
  }

  /**
   * Proves `childSessionId` is a child a turn of `storedId` delegated to:
   * Hermes stores each delegated child with its parent's id and its own
   * `subagent` source, so a fork, which also names a parent, is no child.
   */
  async #requireDelegated(
    profile: string,
    storedId: string,
    childSessionId: string
  ) {
    const dashboard = this.#dashboard
    if (!dashboard) throw new HermesUnavailableError()
    let id = childSessionId
    for (let depth = 0; depth < MAX_CHILD_DEPTH; depth += 1) {
      let row: unknown
      try {
        row = await dashboard.getSession(profile, id)
      } catch (error) {
        if (error instanceof HermesHttpError && error.status === 404)
          throw new HermesSessionNotFoundError()
        throwUnavailable(error)
      }
      if (!isRecord(row) || trimmedText(row.source) !== SUBAGENT_SOURCE) break
      const parent = trimmedText(row.parent_session_id)
      if (parent === storedId) return
      if (!parent) break
      id = parent
    }
    throw new HermesSessionNotFoundError()
  }

  /**
   * The failed turn Hermes retained for the prompt this transcript's newest
   * turn opened with, read from the Session's own inflight snapshot.
   */
  async #restoredFailedTurn(
    agentId: string,
    storedId: string,
    opening: SessionMessage
  ) {
    const prompt = opening.content.find((part) => part.type === "text")
    if (prompt?.type !== "text") return undefined
    try {
      // The registry single-flights `session.resume`: a Session someone is
      // already resuming costs no second RPC, and a bound one is re-read
      // because a binding snapshot taken before the turn failed carries no
      // retained turn at all. A binding Hermes answered for moments ago already
      // carries it, so a burst of history loads costs one resume, not one each.
      await this.#attachments.ensure(
        {
          agentId,
          providerSessionId: storedId,
          sessionId: sessionId(agentId, storedId),
        },
        { refresh: true, freshForMs: RESTORE_SNAPSHOT_FRESH_MS }
      )
    } catch {
      // A Session Hermes cannot resume restores nothing; the authoritative
      // transcript is still served.
      return undefined
    }
    const inflight = this.#resumedInflight(agentId, storedId)
    return inflight === undefined
      ? undefined
      : restoredHermesFailedTurn(
          inflight,
          {
            id: `aos-inflight:${sessionId(agentId, storedId)}`,
            userText: prompt.text,
            createdAt: opening.createdAt,
          },
          this.#media
        )
  }

  /** The retained turn from this Session's last `session.resume`, validated. */
  #resumedInflight(agentId: string, storedId: string) {
    return hermesInflightTurn(
      this.#attachmentInfo.get(attachmentInfoKey(agentId, storedId))?.inflight
    )
  }

  async getSession(profile: string, storedId: string) {
    return (await this.#storedSession(profile, storedId)).session
  }

  /**
   * The Session as Hermes stores it, whether `session.branch` made it (Hermes
   * marks a fork's row with `model_config._branched_from`), and whether it is
   * an invited one.
   */
  async #storedSession(
    profile: string,
    storedId: string
  ): Promise<{
    session: Session
    branched: boolean
    invited: boolean
  }> {
    if (!this.#dashboard) throw new HermesUnavailableError()
    let payload: unknown
    try {
      payload = await this.#dashboard.getSession(profile, storedId)
    } catch (error) {
      if (error instanceof HermesHttpError && error.status === 404)
        return {
          session: await this.#unpersistedDraft(profile, storedId),
          branched: false,
          invited: false,
        }
      throwUnavailable(error)
    }
    if (!isRecord(payload) || trimmedText(payload.id) !== storedId)
      throw new HermesUnavailableError()
    if (trimmedText(payload.profile) !== profile)
      throw new HermesSessionNotFoundError()
    // A delegated child is its parent's, as no list or search shows it.
    if (trimmedText(payload.source) === SUBAGENT_SOURCE)
      throw new HermesSessionNotFoundError()
    const pinned = nativeFlag(payload.pinned)
    const result = SessionSchema.safeParse({
      id: sessionId(profile, storedId),
      agentId: profile,
      ...titled(payload),
      // This read reports the stored flags as SQLite integers, so an archived
      // Session arrives as `1`; an unreadable flag stays the archive default.
      archived: nativeFlag(payload.archived) ?? false,
      ...(untouchedRow(payload)
        ? {}
        : { ...createdAt(payload.started_at), ...updatedAt(payload) }),
      status: SETTLED,
      ...(pinned === undefined ? {} : { pinned }),
      // `unread` is omitted: the Session detail read carries no derived
      // activity timestamp, so read state is unknowable here.
    })
    if (!result.success) throw new HermesUnavailableError()
    const config = parseJson(payload.model_config)
    return {
      session: result.data,
      branched:
        isRecord(config) && trimmedText(config._branched_from) !== undefined,
      invited: isInvitedSession(payload),
    }
  }

  /** The registry scope of an ordinary Session, by its stored id. */
  #scope(profile: string, storedId: string): HermesAttachmentScope {
    return {
      agentId: profile,
      providerSessionId: storedId,
      sessionId: sessionId(profile, storedId),
    }
  }

  /**
   * A Session Hermes' REST detail read finds no row of. Hermes writes a
   * Session's row in the commit of its `session.create`, before it answers,
   * so the read misses only a Session that is gone or was never made; a
   * fresh resume settles which: one Hermes holds no record of, or holds
   * messages of, is not found, and one it holds with no message is shown
   * untitled and idle.
   */
  async #unpersistedDraft(profile: string, storedId: string) {
    try {
      await this.#attachments.ensure(this.#scope(profile, storedId), {
        refresh: true,
      })
    } catch (error) {
      if (error instanceof HermesSessionGoneError)
        throw new HermesSessionNotFoundError()
      throwUnavailable(error)
    }
    if (!resumedUnused(this.#retainedInfo(profile, storedId)))
      throw new HermesSessionNotFoundError()
    // No turn named it or ran in it, so it has neither title nor date.
    const result = SessionSchema.safeParse({
      id: sessionId(profile, storedId),
      agentId: profile,
      archived: false,
      status: "idle" as const,
      // `unread` is omitted: an unused Session has no derived activity
      // timestamp for Hermes to compare a read marker against.
    })
    if (!result.success) throw new HermesUnavailableError()
    return result.data
  }

  async createSession(profile: string, title?: string) {
    const catalog = await this.listAgents()
    if (!catalog.agents.some(({ summary }) => summary.id === profile))
      throw new HermesAgentNotFoundError()
    let payload: unknown
    try {
      payload = await this.transport.request("session.create", {
        profile,
        source: HERMES_SESSION_SOURCE,
        client: HERMES_CLIENT,
        ...(title ? { title } : {}),
      })
    } catch (error) {
      // Unavailable even if it landed: a retry leaves at most an empty
      // Session behind, holding nothing.
      throwUnavailable(error)
    }
    const storedId = isRecord(payload)
      ? trimmedText(payload.stored_session_id)
      : undefined
    if (!storedId) throw new HermesUnavailableError()
    const scope = this.#scope(profile, storedId)
    // The create attached the Session to this socket, as a resume does.
    this.#attachments.attached(scope, this.#bindingOf(scope, payload))
    await this.#allowSessionEdits(scope)
    return SessionCreateResponseSchema.parse({
      session: {
        id: sessionId(profile, storedId),
        agentId: profile,
      },
    })
  }

  /**
   * Sets a new Session's edit policy, fenced on the numbers its create
   * answered. A refusal or a lost answer leaves Hermes' default, under which
   * every file edit asks: the safe side, so the Session still opens and the
   * failure is only logged.
   */
  async #allowSessionEdits(scope: HermesAttachmentScope) {
    const unset = (fields: Readonly<Record<string, unknown>>) =>
      this.#log?.warn(
        {
          profile: scope.agentId,
          sessionId: scope.providerSessionId,
          ...fields,
        },
        "hermes.session.edit_policy_unset"
      )
    const numbers = this.#attachments.numbers(scope)
    if (!numbers) return unset({ reason: "unnumbered" })
    try {
      const receipt = await this.transport.request("session.mutate", {
        request_id: randomUUID(),
        expected_revision: numbers.revision,
        expected_generation: numbers.executionGeneration,
        operation: "edit_policy",
        payload: { policy: SESSION_EDIT_POLICY },
        ...sessionParams(scope),
      })
      this.#attachments.updateNumbers(scope, receipt)
    } catch (error) {
      unset({
        reason: publicReason(error),
        ...(error instanceof HermesRpcRejectedError && error.reason
          ? { refusal: error.reason }
          : {}),
      })
    }
  }

  /**
   * Forks a Session through `session.mutate` `branch` on its binding: the
   * fork keeps the conversation and stays listed, and the original is left as
   * it was. Answered as `createSession` answers.
   */
  async forkSession(profile: string, storedId: string) {
    const branch = await this.#branch(profile, storedId)
    return SessionCreateResponseSchema.parse({
      session: {
        id: sessionId(profile, branch.storedSessionId),
        agentId: profile,
      },
    })
  }

  /**
   * Branches the Session on its binding, fenced on its numbers. A binding
   * Hermes no longer honours refused the branch before writing anything, so
   * the binding is renewed and the branch sent once more; a fork refused for
   * a Session that moved is never sent again.
   */
  async #branch(profile: string, storedId: string) {
    const scope = this.#scope(profile, storedId)
    for (let attempt = 0; ; attempt += 1) {
      await this.#requireResumedSession(profile, storedId)
      try {
        return await branchSession(
          this.transport,
          (operation, payload) => this.native.mutate(scope, operation, payload),
          profile,
          this.#log ? { log: this.#log } : {}
        )
      } catch (error) {
        if (!bindingRefused(error)) throw error
        if (attempt > 0) throw new HermesUnavailableError({ cause: error })
      }
    }
  }

  async updateSession(profile: string, storedId: string, patch: SessionPatch) {
    await this.#storedSession(profile, storedId)
    // The native patch owns every flag's side effects: pinning a Session also
    // clears `hidden` and exempts the row from auto-archive. It carries a
    // rename and an archive too, Hermes' own sidebar write for both.
    await this.#mutateSession((dashboard) =>
      dashboard.updateSession(profile, storedId, patch)
    )
  }

  async deleteSession(profile: string, storedId: string) {
    // One Hermes holds no record of is gone already, as the read finds it.
    await this.#storedSession(profile, storedId)
    await this.#deleteStored(profile, storedId)
    this.turns.forgetSession({ agentId: profile, providerSessionId: storedId })
  }

  /**
   * Deletes a Session through the dashboard's fenced delete, and drops its
   * binding here, since nothing is left to release.
   */
  async #deleteStored(profile: string, storedId: string) {
    await this.#mutateSession((dashboard) =>
      dashboard.deleteSession(profile, storedId)
    )
    this.#forgetDeleted(profile, storedId)
  }

  /** Drops what this gateway kept of a Session Hermes deleted. */
  #forgetDeleted(profile: string, storedId: string) {
    const live = this.#attachments.bound(this.#scope(profile, storedId))
    if (live) this.#attachments.invalidate(live)
    this.#promptQueue.gone(this.#scope(profile, storedId))
    this.#concealed.forget(storedId)
    this.#invitesReady.delete(attachmentInfoKey(profile, storedId))
  }

  /**
   * Frees a Session this gateway created and never prompted. Hermes' gateway
   * stores a Session when it creates it, so the unused one is deleted as any
   * Session is, as OpenCode's and OpenClaw's discards delete a Session with
   * no message. A fresh resume says whether it is still unused: a Session
   * Hermes since stored a message of, runs a turn of, lists an admission or
   * a prompt of, or holds a title of, is kept. A title given at create is
   * the operator's as much as one given since.
   */
  async discardSession(profile: string, storedId: string) {
    // Rejects a Session Hermes holds no record of as gone.
    await this.#attachments.ensure(this.#scope(profile, storedId), {
      refresh: true,
    })
    const resumed = this.#retainedInfo(profile, storedId)
    if (!resumedUnused(resumed) || resumedKept(resumed)) return false
    await this.#deleteStored(profile, storedId)
    this.turns.forgetSession({ agentId: profile, providerSessionId: storedId })
    return true
  }

  watchSessionUse(use: SessionUse) {
    this.#sessionUse = use
  }

  /**
   * Whether anything here is on the Session. An attachment alone does not
   * tell: it is let go of after an idle window, while a browser may keep an
   * unsent draft open on its Session for hours.
   */
  #inUse(scope: HermesAttachmentScope) {
    return (
      this.#attachments.holds(scope) ||
      this.#sessionUse?.inUse(this.#turnScope(scope)) === true
    )
  }

  /**
   * Starts, once the list read that found them has answered, the eviction of
   * an Agent's leftovers: Sessions this gateway created that nothing used and
   * nothing here holds, idle a whole window, which no discard freed (a restart
   * lost the shared layer's marks, a create's answer was lost, or a discard
   * kept failing). At most once per idle window per Agent, `SWEEP_LIMIT`
   * Sessions a run; a read finding none due starts no window.
   */
  #sweepLater(profile: string, unused: readonly NativeRecord[]) {
    const now = this.#clock.now()
    const last = this.#sweptAt.get(profile)
    if (last !== undefined && now - last < this.#idleMs) return
    const due = unused.filter(
      (row) =>
        this.#leftOver(row) &&
        !this.#inUse(this.#scope(profile, trimmedText(row.id)!))
    )
    if (due.length === 0) return
    this.#sweptAt.set(profile, now)
    this.#sweep(profile, due.slice(0, SWEEP_LIMIT)).catch((error: unknown) =>
      this.#log?.debug(
        { profile, reason: publicReason(error) },
        "hermes.session.sweep_skipped"
      )
    )
  }

  /**
   * Whether an unused row may be one of this gateway's leftovers: created as
   * `acp`, as Hermes' own editor threads are too, and last active a whole
   * idle window ago by Hermes' wall-clock stamp. Its resume settles whose it
   * is.
   */
  #leftOver(row: NativeRecord) {
    const active = timestampMs(row.last_active ?? row.started_at)
    return (
      trimmedText(row.created_source) === HERMES_SESSION_SOURCE &&
      active !== undefined &&
      Date.now() - active >= this.#idleMs
    )
  }

  /**
   * Deletes each leftover a fresh resume proves this gateway's own and still
   * unused: created under this gateway's client label, no message, nothing
   * running, listed or open, and no title. The resume attaches the Session to
   * this socket, so one it keeps is detached again, unless this process took
   * the Session up meanwhile. A refusal or a failure skips that Session until
   * the next run. Never awaited by the list read that started it.
   */
  async #sweep(profile: string, rows: readonly NativeRecord[]) {
    for (const row of rows) {
      const scope = this.#scope(profile, trimmedText(row.id)!)
      try {
        if (this.#inUse(scope)) continue
        const resumed: unknown = await this.transport.request(
          "session.resume",
          { omit_messages: true, ...sessionParams(scope) }
        )
        if (this.#attachments.holds(scope)) continue
        if (this.#inUse(scope) || !sweptLeftover(resumed)) {
          await this.#releaseSwept(scope, resumed)
          continue
        }
        await this.#mutateSession((dashboard) =>
          dashboard.deleteSession(profile, scope.providerSessionId)
        )
        this.#forgetDeleted(profile, scope.providerSessionId)
        this.turns.forgetSession(scope)
        // One joined while its delete ran hears it is gone.
        if (this.#inUse(scope))
          this.#sessionUse?.endIfGone(
            this.#turnScope(scope),
            new HermesSessionNotFoundError()
          )
        this.#log?.info(
          { profile, sessionId: scope.providerSessionId },
          "hermes.session.swept"
        )
      } catch (error) {
        this.#log?.debug(
          {
            profile,
            sessionId: scope.providerSessionId,
            reason: publicReason(error),
          },
          "hermes.session.sweep_skipped"
        )
      }
    }
  }

  /** Detaches the viewer a sweep's resume opened, as nothing here holds it. */
  async #releaseSwept(scope: HermesAttachmentScope, resumed: unknown) {
    const subscription = isRecord(resumed)
      ? nativeId(resumed.subscription_id, 256)
      : undefined
    if (subscription !== undefined)
      await this.#detachSession(scope, subscription)
  }

  /** One dashboard write to a Session already read, its refusals mapped. */
  async #mutateSession(
    write: (dashboard: HermesDashboardClient) => Promise<unknown>
  ) {
    if (!this.#dashboard) throw new HermesUnavailableError()
    try {
      await write(this.#dashboard)
    } catch (error) {
      if (error instanceof HermesHttpError && error.status === 404)
        throw new HermesSessionNotFoundError()
      if (error instanceof HermesHttpError && error.status === 409)
        throw new HermesSessionConflictError()
      if (
        error instanceof HermesRpcUncertainError ||
        error instanceof HermesSessionWriteRefusedError
      )
        throw error
      throw new HermesUnavailableError()
    }
  }
}
