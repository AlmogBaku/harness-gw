/**
 * fakeHermes — one in-memory Hermes holding one Session, for the runtime and
 * wire contracts: the socket RPCs and dashboard routes a create, a turn, a
 * read, and an MCP App's call lookup and file read reach, and the faults the
 * runtime contract drives. Pair it with the
 * real `HermesGateway` through `fakeHermesGateway`, so the gateway's own dial,
 * heal and refusal handling is what the contracts prove.
 *
 * It copies Hermes' gateway (v0.23.6, the session authority that serves
 * `/api/ws` in place of the standalone dashboard) where the adapter already
 * speaks it: the ready frame naming the session authority, `session.create`
 * and `session.resume` answered with the stored id and the numbers a write is
 * fenced on, `session.detach`, `prompt.submit` answered with the admission it
 * queued (no row), each turn's frames stamped with that admission and its
 * execution generation, `session.mutate` fenced on revision and generation
 * (`edit_policy`, `rewind`, `branch`, `model`, `reasoning`), Stop and steer
 * fenced on the generation, `session.events.since` from a sequence in an
 * epoch, and the dashboard API's fenced delete. The Session is stored, and
 * so listed and read, from its create, its row carrying what a real one does:
 * its message count, title, `source` and `created_source`, flags, times and
 * first prompt's preview. A turn closes with the
 * `persisted_turn` receipt of the rows it stored, then the idle `session.info`
 * naming the revision the turn moved. A question is a prompt on the
 * Session's stream (`clarify.request`), listed in every resume's `prompts`,
 * answered with `clarify.respond` on its execution generation and ended with
 * `clarify.settled`; the prompts it holds back (`sudo`, `secret`, `vault.*`)
 * are still server→client requests. A delegated child is reported on its
 * parent's stream as `subagent.*` frames, stamped with the execution while
 * its parent's turn runs and with nothing once that turn ended, and its own
 * rows are read with `session.transcript` from a cursor, through its parent.
 * One profile holds the one Session. It is found by its title
 * (`session.list` with `title`) in the row shape the gateway lists, whose
 * `source` says which surface owns it; a title a messaging platform holds is
 * refused as not found, unless the platform took the Session over from a
 * local surface. A titled create answers the
 * Session that title already names. A hidden send (`display_kind: "hidden"`,
 * an invitation's setup) is stored hidden and runs a turn of its own once
 * Hermes answered it: by default the Agent replies, and `setupTurn` makes the
 * next one fail, be cut short, hang until it is stopped, or ask the guest
 * first.
 *
 * Usage:
 *
 *   const hermes = fakeHermes()
 *   const transport = fakeHermesGateway(hermes, logger)
 *   hermes.progress() // stream a reply fragment into the running turn
 */
import { posix } from "node:path"

import type { Logger } from "../../../../lifecycle"
import type { CallerError } from "../../../core/failures"
import * as ids from "../../../core/ids"
import { HermesGateway, HermesRpcRejectedError } from "../gateway"
import { HermesHttpError } from "../http"
import { firstTurnEnvelope } from "../guest-setup"
import { hermesAdmissionMessageId, hermesCompactionId } from "../history"
import { FakeSocket } from "./fake-socket"
import { assistantText, userRow } from "./history-rows"
import { nativeTurn, type NativeFrame } from "./native-events"

/** The profile the socket is opened for: its launch profile. */
const LAUNCH_PROFILE = "researcher"
/** A profile's home, never where its Sessions run. */
const profileHome = (name: string) => `/home/hermes/.hermes/profiles/${name}`
/** Where the profile's Sessions run: its `terminal.cwd`. */
export const PROJECT_FOLDER = "/srv/research"
/** Hermes' gateway addresses a Session by its stored id alone. */
const STORED_ID = "stored-1"
const FIRST_EPOCH = "e1"
/** The sources `session.create` takes (`invalid_params` for any other). */
const CREATE_SOURCES = new Set(["acp", "cli", "gui", "oneshot", "tool", "tui"])
/** Keys `session.create` refuses by name: the dashboard's seed among them. */
const REFUSED_CREATE_KEYS = ["close_on_disconnect", "platform", "messages"]
/**
 * What Hermes stores as the reply of a turn that ended with none of its own
 * (`agent/turn_failure_copy.py`), tagged `failed_turn`.
 */
const FAILED_TURN_NOTICE =
  "Your request was not processed. Send it again if you still want me to carry it out."

/**
 * How an invitation's setup turn runs: the Agent replies; the provider fails
 * it; another viewer cuts it short; it hangs until a Stop; or it asks the
 * guest a question, or for an approval, before it replies.
 */
export type FakeSetupTurn =
  | "replies"
  | "fails"
  | "cut-short"
  | "hangs"
  | "asks"
  | "approves"
  | "connects"
/** The gateway's refusal of a call's params, naming the fields it refused. */
function invalidParams(fields: readonly string[]) {
  return {
    error: {
      code: 4001,
      message: "invalid_params",
      data: { reason: "invalid_params", fields },
    },
  }
}
const LOST_CLOSE_CODE = 1006
/** The gateway's refusal of a call for `reason`, with what it names beside. */
function refusal(reason: string, data: Record<string, unknown> = {}) {
  return {
    error: { code: 4001, message: reason, data: { reason, ...data } },
  }
}
/** Hermes answers a call naming a Session it holds no record of with this. */
const SESSION_NOT_FOUND = refusal("not_found").error
/** The keys `prompt.submit` takes; any other is refused by name. */
const SUBMIT_KEYS = new Set([
  "session_id",
  "profile",
  "text",
  "submission_id",
  "attachments",
  "display_kind",
])
/**
 * The writes this fake's `session.mutate` takes, and whether each moves the
 * execution generation too (`expected_generation` is required for them all).
 */
const MUTATIONS = new Map([
  ["edit_policy", true],
  ["rewind", true],
  ["branch", false],
  ["model", true],
  ["reasoning", true],
  ["compress", true],
])
/**
 * The registry commands this fake's gateway lists, each with whether its
 * `slash.exec` runs it (`tui_gateway/command_discovery.py` `_catalog_registry`):
 * a client offers one it refuses only if it runs the command itself.
 */
const COMMAND_CATALOG: {
  pairs: string[][]
  canon: Record<string, string>
  commands: Record<string, { slash_exec: boolean }>
} = {
  pairs: [
    ["/branch", "Branch the current session"],
    ["/compress", "Compress context"],
    ["/retry", "Retry the last message"],
    ["/status", "Show session status"],
  ],
  canon: {
    "/branch": "/branch",
    "/fork": "/branch",
    "/compress": "/compress",
    "/compact": "/compress",
    "/retry": "/retry",
    "/status": "/status",
  },
  commands: {
    "/branch": { slash_exec: false },
    "/fork": { slash_exec: false },
    "/compress": { slash_exec: false },
    "/compact": { slash_exec: false },
    "/retry": { slash_exec: false },
    "/status": { slash_exec: true },
  },
}
/** The context a turn of this fake measures, as `session.usage` carries it. */
const MEASURED_USAGE = {
  model: "contract-model",
  context_used: 1_200,
  context_max: 200_000,
  context_percent: 1,
  context_source: "provider_usage",
  context_estimated: false,
}
/** What a breakdown counts of a Session that built a prompt. */
const CONTEXT_CATEGORIES = [
  { id: "system_prompt", tokens: 1_682 },
  { id: "tool_definitions", tokens: 6_131 },
  { id: "conversation", tokens: 9_453 },
]
const CONTEXT_ESTIMATE = 17_266
const NATIVE_FAILURE = { code: -32000, message: "contract native failure" }
const NATIVE_FAILURE_STATUS = 500
/** Frames that keep a socket alive rather than asking Hermes anything. */
const TRANSPORT_METHODS = new Set(["client.capabilities", "gateway.ping"])
/** The scaffold Hermes writes into a redirect's `api_content`. */
const REDIRECT_SCAFFOLD = "[Context from the interrupted assistant response]"

type Fault = "none" | "native" | "refused" | "down"
type Reply =
  | { result: unknown }
  | { error: { code: number; message: string; data?: unknown } }

/**
 * A stored Session besides the one the fake runs: a fork Hermes branched, or
 * a child a turn delegated to.
 */
type OtherSession = {
  rows: Record<string, unknown>[]
  title: string
  parent: string
  /**
   * `subagent` for a delegated child, which Hermes leaves out of its list
   * (`tools/delegate_tool.py` builds the child with `platform="subagent"`).
   */
  source: string
  /** The viewer a branch attached the forking socket to it as. */
  subscription?: string
  /** A delegated child's handle on its parent, and whether it still runs. */
  subagent?: { id: string; running: boolean }
}

/** The params `session.transcript` takes (`TRANSCRIPT_FIELDS`). */
const TRANSCRIPT_KEYS = new Set([
  "session_id",
  "profile",
  "subagent_id",
  "cursor",
  "limit",
  "order",
  "inline_images",
])

/**
 * `session_history._history_to_messages`: the rows a transcript shows. A
 * message keeps its text, time and row id; a tool row is the call it
 * answers, named and with its arguments from that call, and no result; an
 * assistant row with nothing to show (a call alone) is left out.
 */
function transcriptRows(rows: readonly Record<string, unknown>[]) {
  const calls = new Map<string, { name: string; args: unknown }>()
  return rows.flatMap((row): Record<string, unknown>[] => {
    for (const call of (row.tool_calls ?? []) as Record<string, unknown>[]) {
      const fn = call.function as { name: string; arguments: string }
      calls.set(String(call.id), {
        name: fn.name,
        args: JSON.parse(fn.arguments),
      })
    }
    if (row.role === "tool") {
      const call = calls.get(String(row.tool_call_id))
      return [
        {
          role: "tool",
          name: call?.name ?? row.tool_name,
          context: JSON.stringify(call?.args ?? {}).slice(0, 80),
          tool_call_id: row.tool_call_id,
          timestamp: row.timestamp,
          args: call?.args ?? {},
          row_kind: "message",
        },
      ]
    }
    if (typeof row.content !== "string" || !row.content.trim()) return []
    return [
      {
        role: row.role,
        text: row.content,
        timestamp: row.timestamp,
        row_id: row.id,
        row_kind: "message",
      },
    ]
  })
}

/**
 * A transcript cursor: opaque to a reader, and here the child it reads and
 * how many of its rows the reader holds.
 */
const transcriptCursor = {
  mint: (childId: string, held: number) =>
    btoa(JSON.stringify(["t4", childId, held])),
  read(cursor: unknown): { childId: string; held: number } | undefined {
    try {
      const [tag, childId, held] = JSON.parse(atob(String(cursor))) as unknown[]
      return tag === "t4" &&
        typeof childId === "string" &&
        Number.isSafeInteger(held)
        ? { childId, held: held as number }
        : undefined
    } catch {
      return undefined
    }
  },
}

/** The fields a branch copies of a row (`_BRANCH_COPY_FIELDS`). */
const BRANCH_COPY_FIELDS = ["reasoning", "display_kind", "timestamp"] as const

/**
 * `_visible_branch_history`: the user and assistant rows with visible text,
 * which a branch copies and nothing else, tool rows and calls included.
 */
function branchedRows(rows: readonly unknown[]) {
  return rows.flatMap((row) => {
    const value = row as Record<string, unknown>
    if (value.role !== "user" && value.role !== "assistant") return []
    if (typeof value.content !== "string" || !value.content.trim()) return []
    return [
      {
        role: value.role,
        content: value.content,
        ...Object.fromEntries(
          BRANCH_COPY_FIELDS.flatMap((field) =>
            value[field] === undefined ? [] : [[field, value[field]]]
          )
        ),
      },
    ]
  })
}

/** One `order=latest` page of `rows`, as `hermes_state_messages.py:1063` reads it. */
function messagesPage(storedId: string, rows: readonly unknown[], url: URL) {
  const limit = Number(url.searchParams.get("limit"))
  const offset = Number(url.searchParams.get("offset"))
  const end =
    url.searchParams.get("order") === "latest"
      ? rows.length - offset
      : offset + limit
  const page = rows.slice(Math.max(0, end - limit), Math.max(0, end))
  return {
    session_id: storedId,
    messages: page,
    pagination: { limit, offset, returned: page.length, total: rows.length },
  }
}

/** A socket that answers every request frame the way Hermes would. */
class HermesFakeSocket extends FakeSocket {
  constructor(
    private readonly answer: (
      method: string,
      params: Record<string, unknown>
    ) => Reply
  ) {
    super()
    this.autoReply = false
  }

  override send(value: string) {
    super.send(value)
    const frame = JSON.parse(value) as {
      id?: string
      method?: string
      params?: Record<string, unknown>
    }
    if (frame.id === undefined || frame.method === undefined) return
    const id = frame.id
    const reply = this.answer(frame.method, frame.params ?? {})
    queueMicrotask(() => {
      if (this.readyState !== FakeSocket.OPEN) return
      if ("error" in reply) this.replyError(id, reply.error)
      else this.reply(id, reply.result)
    })
  }
}

function json(status: number, body: unknown = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

/** The real gateway over `hermes`, as every contract dials it. */
export function fakeHermesGateway(hermes: FakeHermes, log: Logger) {
  return new HermesGateway({
    baseUrl: "http://127.0.0.1:9119",
    credentials: async () => ({ "X-Hermes-Session-Token": "test-token" }),
    log,
    socketFactory: hermes.socketFactory,
    fetcher: hermes.fetcher,
  })
}

export type FakeHermes = ReturnType<typeof fakeHermes>

/**
 * `stored: false` starts Hermes with no Session, so its one Session is the one
 * `session.create` makes; by default it is already stored. `profile` is the
 * profile the Session belongs to, the socket's launch profile by default: a
 * Session of another one is reached only by a call naming its profile, as the
 * gateway routes a frame to a profile's authority by `profile` alone.
 */
export function fakeHermes({
  stored = true,
  profile: PROFILE = LAUNCH_PROFILE,
}: { stored?: boolean; profile?: string } = {}) {
  const turn = nativeTurn(STORED_ID)
  const frames: NativeFrame[] = []
  const sockets: HermesFakeSocket[] = []
  let fault: Fault = "none"
  let deleted = false
  /** Whether Hermes holds the Session: stored, or made by `session.create`. */
  let created = stored
  /** When the Session's row was stored: at its create, in epoch seconds. */
  let startedAt = Date.now() / 1000
  /** The fence a Session write presents, and the edit policy it last set. */
  let revision = 0
  let generation = 0
  let editPolicy = "ask"
  /** The Session's model and reasoning effort, as its writes set them. */
  let model = "contract-model"
  let effort = ""
  /** How many prompts Hermes admitted, each its own admission. */
  let admissions = 0
  /** How many images the Session staged, each its own upload file. */
  let uploads = 0
  /**
   * The stamp Hermes puts on every frame of the execution it runs now: its
   * admission and generation (`event_stream.execution`).
   */
  let execution:
    | { admission_id: string; execution_generation: number }
    | undefined
  /** The stored Session's title, which `session.list` finds it by. */
  let title = "Contract Session"
  /** The surface that owns the Session, which its listed row names. */
  let source = "acp"
  /**
   * A messaging platform owns the title: Hermes refuses its lookup as not
   * found unless the platform took the Session over from a local surface
   * (`handed_off_ref`, `gateway/session_local_title.py`).
   */
  let titleRefused = false
  /** A write lands on the Session right after its next row read. */
  let writeAfterRead: Record<string, unknown> | undefined
  /** How the next hidden send's turn runs. */
  let setupTurn: FakeSetupTurn = "replies"
  /** The next hidden send's turn waits for its run to be let go. */
  let setupHeld: ((run: () => void) => void) | undefined
  /** The next hidden send's turn streams before Hermes answers the send. */
  let setupFirst = false
  /** The prompt the running turn was admitted for. */
  let runningPrompt:
    | {
        text: string
        hidden: boolean
        automation?: { input: string; displayKind: string }
      }
    | undefined
  /** The admission Hermes holds queued, not claimed by its drain yet. */
  let queued: string | undefined
  /**
   * The turn Hermes' process died in, recovered as an `unknown` admission
   * until a client acknowledges it: its queue is paused behind it.
   */
  /** How many turns completed, and whether an agent of Hermes holds the Session. */
  let turnsRun = 0
  let agentResident = false
  /** The replay epoch Hermes' process streams in; a restart starts another. */
  let epoch = FIRST_EPOCH
  let lostTurn:
    | { admission_id: string; execution_generation: number }
    | undefined
  /** Hermes refuses to acknowledge the lost turn. */
  let lostRefused = false
  /** How many times a lost turn was acknowledged. */
  let resolvedLost = 0
  /** Every `session.create` Hermes received, as its params. */
  const creates: Record<string, unknown>[] = []
  /** The next titled create loses its title to another opener. */
  let titleTaken = false
  /** Every `clarify.respond` and `approval.respond` Hermes received. */
  const responses: { method: string; params: Record<string, unknown> }[] = []
  /**
   * `display.tool_progress` is not "off": Hermes streams an ordinary tool
   * call only then (`tui_gateway/tool_progress.py:253` and `:319`).
   */
  let toolProgress = true
  /**
   * A viewer asked for the live Session's thoughts: an `acp` Session streams
   * none before, though it stores them (`gateway/local_viewer_events.py`
   * `show_reasoning`).
   */
  let showsThoughts = false
  let running = false
  let streaming = false
  let calls = 0
  let rows: unknown[] = []
  let nextRowId = 1
  /** The rows the running turn stored, its prompt's first. */
  let turnRows: number[] = []
  /** How many compactions the running turn ran. */
  let compactions = 0
  let inflight: Record<string, unknown> | undefined
  /** The prompt the running turn waits on, as `PendingControls` holds it. */
  let waiting:
    | { prompt: Record<string, unknown>; settle: () => void }
    | undefined
  let nextPrompt = 1
  /** The server request the running turn blocks on, as `server_requests` holds it. */
  let open:
    | { id: string; method: string; params: Record<string, unknown> }
    | undefined
  let nextRequest = 1
  /** The Session waits on a request no socket can be sent any more. */
  let lost = false
  let interrupted: (() => void) | undefined
  /** Each folder's listing: entry names to their real paths, or its refusal. */
  const folders = new Map<string, Readonly<Record<string, string>> | number>()
  /** The files a download serves the Session, by path. */
  const files = new Map<string, string>()
  /** Each image Hermes holds, staged or committed, as the data URL it came as. */
  const stagedImages = new Map<string, string>()
  let commits = 0
  /** The profile's configured MCP servers, by name. */
  const mcpServers: string[] = []
  /** Every dashboard request, as Hermes received it. */
  const httpRequests: { url: URL; headers: Headers }[] = []
  /** Every Session the dashboard's fenced delete removed. */
  const deletions: string[] = []

  /** The stored Sessions besides the one this fake runs, by stored id. */
  const others = new Map<string, OtherSession>()
  let nextOther = 1
  /** Every `branch` write Hermes received, as its params. */
  const branches: Record<string, unknown>[] = []
  /** Every socket method Hermes received, in order. */
  const received: string[] = []
  /** Every socket request Hermes received, in order, as its method and params. */
  const requests: { method: string; params: Record<string, unknown> }[] = []
  /** Every `rewind` write Hermes received, as its params. */
  const rewinds: Record<string, unknown>[] = []
  /** Every `prompt.submit` Hermes admitted, as its params. */
  const submissions: Record<string, unknown>[] = []
  /** Every `session.transcript` read Hermes received, as its params. */
  const transcriptReads: Record<string, unknown>[] = []
  let nextChild = 1
  /**
   * The time the last child row was written at: rows written at once are a
   * microsecond apart, which is what tells them apart on a page read again
   * (`append_messages`, `persistence/sqlite/conversation/_store/messages.py`).
   */
  let childWrittenAt = 0
  /**
   * The background processes the Session owns in Hermes' process registry,
   * by process id: running until a test ends one, or a kill does.
   */
  const processes = new Map<
    string,
    { command: string; exited: boolean; exitCode?: number; output: string }
  >()
  let nextProcess = 1

  const socket = () => sockets.at(-1)
  /** Each Session numbers its own frames (`event_replay._stamp_event`). */
  const latestSeq = (liveId = STORED_ID) =>
    frames.findLast(({ session_id }) => session_id === liveId)?.seq ?? 0
  /** The viewer each socket holds of the Session, minted per socket. */
  const subscription = () => `sub-${sockets.length}`
  /**
   * The gateway's answer to a create or resume of the Session: the stored id
   * it is addressed by, and the numbers a write is fenced and replayed on.
   */
  const attached = () => ({
    session_id: STORED_ID,
    stored_session_id: STORED_ID,
    messages: [],
    messages_omitted: true,
    message_count: rows.length,
    running,
    revision,
    execution_generation: generation,
    subscription_id: subscription(),
    last_sequence: latestSeq(),
    replay_epoch: epoch,
    pending: pendingAdmissions(),
    prompts: waiting && !waiting.prompt.op_id ? [waiting.prompt] : [],
    pending_connection: waiting?.prompt.op_id ? waiting.prompt : null,
    ...(inflight ? { inflight } : {}),
    open_requests: openRequests(),
    // The surface that owns the Session, and its stored title, ride its info
    // (`gateway/session_local.py` `_classic_cli_fields`).
    info: {
      model,
      reasoning_effort: effort,
      profile_name: PROFILE,
      source,
      edit_approval_policy: editPolicy,
      title,
    },
  })
  /**
   * The admission the running turn runs, as a resume lists it pending, with
   * the text it was sent with (`gateway/session_contract.py`).
   */
  const pendingAdmissions = () => [
    ...(lostTurn
      ? [
          {
            ...lostTurn,
            status: "unknown",
            outcome: null,
            sequence: admissions,
          },
        ]
      : []),
    ...runningAdmissions(),
  ]
  const runningAdmissions = () =>
    running && runningPrompt && (execution || queued)
      ? [
          {
            ...(execution ?? {
              admission_id: queued,
              execution_generation: null,
            }),
            sequence: admissions,
            status: execution ? "started" : "queued",
            outcome: null,
            text: runningPrompt.text,
            display_kind: runningPrompt.hidden ? "hidden" : null,
            // `PendingAdmission`: the input the admission was made under, and
            // whether Hermes admitted it on its own.
            ...(runningPrompt.automation
              ? { input_id: runningPrompt.automation.input, automation: true }
              : { automation: false }),
          },
        ]
      : []
  /** `_open_requests`: what a resume or a replay re-delivers. */
  const openRequests = () =>
    open ? [{ id: open.id, method: open.method, params: open.params }] : []

  /** One blocking server→client request of the running turn, as `_ask` sends it. */
  function request(method: string, fields: Record<string, unknown>) {
    startStreaming()
    const id = `srq-${String(nextRequest++).padStart(12, "0")}`
    const params = { session_id: STORED_ID, ...fields }
    open = { id, method, params }
    socket()?.deliver({ id, method, params })
  }

  /**
   * The open prompt ends, whoever answered it or however it timed out: its
   * settle is published to every viewer (`PendingControls.snapshot`).
   */
  function settlePrompt() {
    if (!waiting) return
    const { prompt, settle } = waiting
    waiting = undefined
    emit(
      prompt.op_id
        ? turn.frame("connection.update", { ...prompt, settled: true })
        : turn.frame(`${String(prompt.kind)}.settled`, {
            prompt_id: prompt.prompt_id,
            execution_generation: prompt.execution_generation,
          })
    )
    settle()
  }

  /**
   * A Stop ends what the turn waits on: its prompt settles, and the open
   * request ends with a `request.cancel` (`server_requests.cancel`).
   */
  function cancelOpen(reason: string) {
    settlePrompt()
    if (!open) return
    const { id, method } = open
    open = undefined
    emit(turn.frame("request.cancel", { id, method, reason }))
  }

  /**
   * `clarify.respond` and `approval.respond`, as the session authority takes
   * them: an attached viewer's answer to the prompt the execution it names
   * waits on, and nothing else (`gateway/session_controls.py`).
   */
  function respond(kind: string, params: Record<string, unknown>): Reply {
    responses.push({ method: `${kind}.respond`, params })
    const field = kind === "clarify" ? "answer" : "choice"
    // The dispatcher drops `profile` once it routed the call, before this
    // verb's closed contract is checked (`_PROFILE_IMPLICIT`).
    const keys = [
      "session_id",
      "profile",
      "execution_generation",
      "prompt_id",
      field,
    ]
    const unknown = Object.keys(params).filter((key) => !keys.includes(key))
    if (unknown.length > 0 || typeof params[field] !== "string")
      return invalidParams(unknown)
    if (params.session_id !== STORED_ID) return refusal("permission_denied")
    if (!running || params.execution_generation !== generation)
      return refusal("stale_generation")
    if (!waiting || waiting.prompt.prompt_id !== params.prompt_id)
      return {
        result: { status: "already_resolved", prompt_id: params.prompt_id },
      }
    if (waiting.prompt.kind !== kind) return invalidParams([])
    settlePrompt()
    return { result: { status: "resolved", prompt_id: params.prompt_id } }
  }

  /** The `manage_connections` card the turn waits on (`request_payload`). */
  function connectionCard() {
    return {
      op_id: `op-${nextPrompt++}`,
      seq: 0,
      deadline_at: 1_800_000_600,
      timeout_seconds: 600,
      targets: [
        {
          name: "my-mac",
          kind: "mcp",
          action: "enable",
          state: "pending",
          resolved: false,
          launch: { kind: "remote", target: "http://my-mac:4180/mcp" },
        },
      ],
    }
  }

  /** `connection.respond` (`gateway/session_connections.py`), a closed contract. */
  function respondConnection(params: Record<string, unknown>): Reply {
    responses.push({ method: "connection.respond", params })
    const unknown = Object.keys(params).filter(
      (key) => !["owner", "op_id", "profile", "result"].includes(key)
    )
    const owner = params.owner as Record<string, unknown> | undefined
    if (unknown.length > 0 || owner?.type !== "session")
      return invalidParams(unknown)
    if (owner.session_id !== STORED_ID) return refusal("permission_denied")
    if (!waiting?.prompt.op_id || waiting.prompt.op_id !== params.op_id)
      return {
        error: {
          code: 4004,
          message: "No open operation with that op_id.",
          data: { reason: "UNKNOWN_OPERATION" },
        },
      }
    settlePrompt()
    return { result: { status: "ok", settled: true } }
  }

  /**
   * Publishes `frame` on the Session's stream, stamped with the execution
   * Hermes runs now unless it reports the Session itself.
   */
  function emit(frame: NativeFrame) {
    // A queue paused behind a lost turn runs nothing.
    if (frame.type !== "session.info" && lostTurn) return
    if (frame.type !== "session.info") claim()
    const stamped =
      execution && frame.type !== "session.info"
        ? { ...frame, ...execution }
        : frame
    frames.push(stamped)
    const current = socket()
    if (current?.readyState === FakeSocket.OPEN) current.deliverEvent(stamped)
  }

  /**
   * The execution ends: its receipt is published, and the idle `session.info`
   * names the revision the turn moved, which no other frame carries.
   */
  function settle(complete: NativeFrame, { idleLater = false } = {}) {
    running = false
    streaming = false
    revision += 1
    emit(complete)
    execution = undefined
    runningPrompt = undefined
    const idle = () =>
      emit(
        turn.frame("session.info", {
          running: false,
          revision,
          execution_generation: generation,
        })
      )
    // Hermes' idle frame is a frame of its own, which may come a moment after.
    if (idleLater) setTimeout(idle, 0)
    else idle()
  }

  /** A refused write, naming the numbers it should have presented. */
  const fenceRefusal = (reason: string) =>
    refusal(reason, { revision, execution_generation: generation })

  /**
   * Hermes admits a prompt queued, and stores its row under the admission;
   * its drain claims it under the next generation only as the turn's first
   * frame goes out (`claim`). Until then a Stop naming the Session's last
   * generation finds nothing running and stops nothing.
   */
  function admit(
    content: string,
    hidden: boolean,
    automation?: { input: string; displayKind: string }
  ) {
    running = true
    turnRows = []
    compactions = 0
    const admissionId = `admission-${++admissions}`
    queued = admissionId
    runningPrompt = {
      text: content,
      hidden,
      ...(automation ? { automation } : {}),
    }
    // A turn Hermes starts itself stamps its row with the input it was
    // admitted under, not with its admission (`session_admissions.request_id`).
    store({
      role: "user",
      content,
      platform_message_id: automation?.input ?? admissionId,
      ...(automation
        ? { display_kind: automation.displayKind }
        : hidden
          ? { display_kind: "hidden" }
          : {}),
    })
    return admissionId
  }

  /** The drain claims the queued admission: its execution starts now. */
  function claim() {
    // A paused queue starts nothing.
    if (queued === undefined || lostTurn) return
    generation += 1
    execution = { admission_id: queued, execution_generation: generation }
    queued = undefined
  }

  /**
   * `prompt.cancel` (`gateway/session_controls.py` `cancel`): a queued
   * admission is retired and its completion published as `cancelled`,
   * stamped with its own admission alone; a running one is interrupted under
   * its own generation; one over answers how it ended.
   */
  function cancelAdmission(params: Record<string, unknown>): Reply {
    const admissionId = String(params.admission_id)
    const receipt = (status: string, outcome: string | null) => ({
      result: {
        admission_id: admissionId,
        status,
        outcome,
        sequence: admissions,
        execution_generation: status === "started" ? generation : null,
      },
    })
    if (queued === admissionId) {
      queued = undefined
      runningPrompt = undefined
      running = false
      streaming = false
      const done = turn.frame("message.complete", {
        text: "",
        content: "",
        admission_id: admissionId,
        outcome: "cancelled",
      })
      const stamped = { ...done, admission_id: admissionId }
      frames.push(stamped)
      socket()?.deliverEvent(stamped)
      emit(
        turn.frame("session.info", {
          running: false,
          revision,
          execution_generation: generation,
        })
      )
      return receipt("terminal", "cancelled")
    }
    if (execution?.admission_id === admissionId) {
      cancelOpen("interrupted")
      interrupted?.()
      return receipt("started", null)
    }
    const known = Number(admissionId.replace("admission-", ""))
    if (!(known >= 1 && known <= admissions))
      return { error: SESSION_NOT_FOUND }
    return receipt("terminal", "completed")
  }

  /** A new Session under `named`, made in place of the one this fake ran. */
  function fresh(named: string) {
    title = named
    startedAt = Date.now() / 1000
    source = "acp"
    titleRefused = false
    rows = []
    turnRows = []
    editPolicy = "ask"
    created = true
    deleted = false
  }

  /** Stores a row of the running turn as the release's `messages` table does. */
  function store(row: Record<string, unknown>) {
    const id = nextRowId++
    created = true
    rows.push({
      id,
      session_id: STORED_ID,
      timestamp: Date.now() / 1000,
      ...row,
    })
    turnRows.push(id)
    return id
  }

  /** One `patch` call of its own response, streamed and stored. */
  function patchCall(
    id: string,
    args: Record<string, unknown>,
    result: Record<string, unknown>
  ) {
    emit(turn.toolStart(id, "patch", args))
    store({
      role: "assistant",
      content: "",
      finish_reason: "tool_calls",
      tool_calls: [
        {
          id,
          type: "function",
          function: { name: "patch", arguments: JSON.stringify(args) },
        },
      ],
    })
    emit(turn.toolComplete(id, "patch", result))
    store({
      role: "tool",
      tool_call_id: id,
      tool_name: "patch",
      content: JSON.stringify(result),
    })
  }

  function startStreaming() {
    if (streaming) return
    streaming = true
    emit(turn.frame("message.start"))
  }

  /** The reply's final body, stored, then the receipt and the idle frame. */
  function complete(text: string, idle: { idleLater?: boolean } = {}) {
    // The turn's measured context, ahead of its completion.
    emit(turn.frame("session.usage", { usage: MEASURED_USAGE }))
    turnsRun += 1
    agentResident = true
    const final = store({
      role: "assistant",
      content: text,
      finish_reason: "stop",
    })
    settle(
      turn.frame("message.complete", {
        text,
        outcome: "completed",
        status: "complete",
        persisted_turn: {
          row_ids: turnRows,
          complete: true,
          user_row_id: turnRows[0],
          user_row_ids: [turnRows[0]],
          final_assistant_row_id: final,
        },
      }),
      idle
    )
  }

  /** The parent's `delegate_task` call, streamed and stored. */
  function delegateCall(id: string, args: Record<string, unknown>) {
    emit(turn.toolStart(id, "delegate_task", args))
    store({
      role: "assistant",
      content: "",
      finish_reason: "tool_calls",
      tool_calls: [
        {
          id,
          type: "function",
          function: { name: "delegate_task", arguments: JSON.stringify(args) },
        },
      ],
    })
  }

  /** What the parent's `delegate_task` call returned, streamed and stored. */
  function delegateResult(id: string, result: Record<string, unknown>) {
    emit(turn.toolComplete(id, "delegate_task", result))
    store({
      role: "tool",
      tool_call_id: id,
      tool_name: "delegate_task",
      content: JSON.stringify(result),
    })
  }

  /**
   * `session.transcript` of a child the Session delegated to, as Hermes'
   * gateway reads one through its parent (`gateway/session_stored_reads.py`):
   * a foreign or unknown child is not available; a read without a cursor, or
   * from one past the rows still held, starts again with `reset`; a cursor
   * of another child is refused; a caught-up read answers no rows and the
   * cursor to poll from.
   */
  function transcript(params: Record<string, unknown>): Reply {
    transcriptReads.push(params)
    const unknown = Object.keys(params).filter(
      (key) => !TRANSCRIPT_KEYS.has(key)
    )
    if (unknown.length > 0) return invalidParams(unknown)
    const found = [...others].find(
      ([, other]) =>
        other.subagent?.id === params.subagent_id &&
        other.parent === params.session_id
    )
    if (params.session_id !== STORED_ID || !found)
      return {
        result: {
          session_id: params.session_id,
          rows: [],
          next_cursor: null,
          reset: false,
          subagent_id: params.subagent_id,
          available: false,
        },
      }
    const [childId, child] = found
    const cursor =
      params.cursor === undefined
        ? undefined
        : transcriptCursor.read(params.cursor)
    if (params.cursor !== undefined && cursor?.childId !== childId)
      return invalidParams(["cursor"])
    const shown = transcriptRows(child.rows)
    const reset = cursor === undefined || cursor.held > shown.length
    const from = reset ? 0 : cursor.held
    const limit = typeof params.limit === "number" ? params.limit : 100
    const page = shown.slice(from, from + limit)
    return {
      result: {
        session_id: STORED_ID,
        rows: page,
        next_cursor: transcriptCursor.mint(childId, from + page.length),
        reset,
        subagent_id: params.subagent_id,
        available: true,
        running: child.subagent!.running,
        child_session_id: childId,
      },
    }
  }

  /**
   * A child `delegate_task` stores under its own id, with its parent and
   * Hermes' `subagent` source (`tools/delegate_tool.py`), and the identity
   * every `subagent.*` frame of it carries (`_progress_subagent`).
   */
  function delegatedChild(goal: string) {
    const n = nextChild++
    const childId = `20261013_120000_c${String(n).padStart(5, "0")}`
    const child: OtherSession = {
      rows: [],
      title: goal,
      parent: STORED_ID,
      source: "subagent",
      subagent: { id: `sa-0-${n}`, running: true },
    }
    others.set(childId, child)
    const identity = {
      goal,
      task_count: 1,
      task_index: 0,
      subagent_id: child.subagent!.id,
      child_session_id: childId,
      depth: 0,
      model: "contract-model",
      toolsets: ["file", "terminal"],
    }
    return {
      n,
      childId,
      /** Publishes one `subagent.*` frame of the child on its parent's stream. */
      report(type: string, fields: Record<string, unknown> = {}) {
        emit(
          turn.frame(`subagent.${type}`, {
            ...identity,
            ...(type === "spawn_requested"
              ? {}
              : { delegation_id: `deleg_${n}` }),
            tool_count: child.rows.filter(({ role }) => role === "tool").length,
            ...fields,
          })
        )
      },
      store(row: Record<string, unknown>) {
        childWrittenAt = Math.max(Date.now() / 1000, childWrittenAt + 1e-6)
        child.rows.push({
          id: nextRowId++,
          session_id: childId,
          timestamp: childWrittenAt,
          ...row,
        })
      },
      finish() {
        child.subagent!.running = false
      },
    }
  }

  /** A turn that ended with no reply of its own, as Hermes stores it. */
  function endWithoutReply(outcome: string, status: string) {
    store({
      role: "assistant",
      content: FAILED_TURN_NOTICE,
      display_kind: "failed_turn",
    })
    settle(turn.frame("message.complete", { text: "", outcome, status }))
  }

  /**
   * A turn that runs a command until it is stopped, and then stores what
   * Hermes stores for a stopped tool turn (`agent/turn_api_call.py`): the
   * interrupted command, and an empty hidden reply, no `failed_turn` row.
   */
  function hang() {
    const callId = `call-wait-${nextProcess++}`
    const args = { command: "sleep 600" }
    emit(turn.toolStart(callId, "terminal", args))
    store({
      role: "assistant",
      content: "",
      finish_reason: "tool_calls",
      tool_calls: [
        {
          id: callId,
          type: "function",
          function: { name: "terminal", arguments: JSON.stringify(args) },
        },
      ],
    })
    interrupted = () => {
      interrupted = undefined
      store({
        role: "tool",
        tool_call_id: callId,
        tool_name: "terminal",
        content: JSON.stringify({
          output: "[Command interrupted]",
          exit_code: 130,
          error: null,
        }),
      })
      store({
        role: "assistant",
        content: "",
        display_kind: "hidden",
        finish_reason: "interrupted",
      })
      settle(
        turn.frame("message.complete", {
          text: "",
          outcome: "cancelled",
          status: "interrupted",
        })
      )
    }
  }

  /** The setup turn a hidden send runs, as `setupTurn` says. */
  function runSetupTurn(mode: FakeSetupTurn) {
    startStreaming()
    const reply = () => {
      emit(turn.delta("Ready."))
      complete("Ready.", { idleLater: true })
    }
    if (mode === "replies") return reply()
    if (mode === "fails") {
      emit(turn.error("provider overloaded"))
      return endWithoutReply("failed", "error")
    }
    if (mode === "cut-short") return endWithoutReply("cancelled", "interrupted")
    if (mode === "hangs") return hang()
    if (mode === "connects") {
      const card = connectionCard()
      waiting = { prompt: card, settle: reply }
      return emit(turn.frame("connection.request", card))
    }
    const prompt =
      mode === "asks"
        ? {
            kind: "clarify",
            prompt_id: `prompt-${nextPrompt++}`,
            execution_generation: generation,
            question: "Which topic first?",
            choices: ["fruit", "weather"],
            multi_select: false,
            timeout_s: 90,
          }
        : {
            kind: "approval",
            prompt_id: `prompt-${nextPrompt++}`,
            execution_generation: generation,
            command: "write_file /tmp/notes.txt",
            description: "write a file",
            choices: ["once", "session", "always", "deny"],
            timeout_s: 90,
          }
    waiting = { prompt, settle: reply }
    emit(turn.frame(`${prompt.kind}.request`, prompt))
  }

  /**
   * One fenced `session.mutate`, as the authority commits it
   * (`persistence/sqlite/authority/_mutation.py`): the revision, then the
   * generation, then the operation; a commit moves the revision, and an
   * execution policy or a rewind the generation too.
   */
  function mutate(params: Record<string, unknown>): Reply {
    const operation = String(params.operation)
    const payload = (params.payload ?? {}) as Record<string, unknown>
    const movesGeneration = MUTATIONS.get(operation)
    if (movesGeneration === undefined) return invalidParams(["operation"])
    if (params.expected_generation === undefined) return invalidParams([])
    if (deleted || !created || params.session_id !== STORED_ID)
      return { error: SESSION_NOT_FOUND }
    if (params.expected_revision !== revision)
      return fenceRefusal("revision_conflict")
    if (params.expected_generation !== generation)
      return fenceRefusal("stale_generation")
    let projection: Record<string, unknown>
    switch (operation) {
      case "edit_policy": {
        if (typeof payload.policy !== "string")
          return invalidParams(["payload.policy"])
        editPolicy = payload.policy
        projection = { edit_approval_policy: editPolicy }
        break
      }
      // `_rewind`: the active user row the client names, and every row after
      // it, are taken back; a row it no longer holds is refused by field.
      case "rewind": {
        rewinds.push(params)
        if (lostTurn) return refusal("unknown_execution")
        if (running) return refusal("session_busy")
        const index = rows.findIndex((row) => {
          const value = row as Record<string, unknown>
          return value.id === payload.target_message_id && value.role === "user"
        })
        if (index < 0)
          return refusal("invalid_params", {
            field: "target_message_id",
            detail: "target user message is no longer in session history",
          })
        const target = rows[index]
        const rewound = rows.length - index
        rows = rows.slice(0, index)
        projection = { rewound_count: rewound, target_message: target }
        break
      }
      // `branch_in_transaction` copies the conversation into a new Session
      // and attaches the forking viewer to it, as a create does.
      case "branch": {
        branches.push(params)
        const n = nextOther++
        const storedId = `fork-${n}`
        const named =
          typeof payload.title === "string" && payload.title
            ? payload.title
            : `Contract Session #${n + 1}`
        const copied = branchedRows(rows)
        others.set(storedId, {
          rows: copied.map((row) => ({
            ...row,
            id: nextRowId++,
            session_id: storedId,
          })),
          title: named,
          parent: STORED_ID,
          source: "acp",
          subscription: `sub-${storedId}`,
        })
        projection = {
          branched_session_id: storedId,
          copied_messages: copied.length,
        }
        break
      }
      case "model": {
        model = String(payload.model)
        projection = { model, provider: payload.provider ?? "contract" }
        break
      }
      // The focus-only payload Hermes' clients send for `/compress`
      // (`gateway/session_mutation_compress.py` `compress_request`).
      case "compress": {
        if (Object.keys(payload).some((key) => key !== "focus"))
          return invalidParams(["payload"])
        projection = {
          target_session_id: STORED_ID,
          message_count: rows.length,
          summary: {
            noop: false,
            headline: `Compressed: ${rows.length} → ${rows.length} messages`,
          },
        }
        break
      }
      default: {
        effort = String(payload.effort)
        projection = { effort }
      }
    }
    revision += 1
    if (movesGeneration) generation += 1
    return {
      result: {
        session_id: STORED_ID,
        revision,
        execution_generation: generation,
        operation,
        ...projection,
      },
    }
  }

  function rpc(
    method: string,
    params: Record<string, unknown>,
    routed: string
  ): Reply {
    switch (method) {
      // A row's `path` is the profile's home, never where its Sessions run
      // (`tui_gateway/methods_profiles.py:275`).
      case "profiles.list":
        return {
          result: {
            profiles: [...new Set([LAUNCH_PROFILE, PROFILE])].map((name) => ({
              name,
              path: profileHome(name),
            })),
          },
        }
      // The profile's `terminal.cwd` is an existing folder, so the project
      // folder is the one `session.create` runs in
      // (`tui_gateway/methods_config.py:139`, `session_workdir.py:23`).
      case "config.get":
        return params.key === "project" && params.profile === PROFILE
          ? { result: { cwd: PROJECT_FOLDER, branch: null } }
          : { error: NATIVE_FAILURE }
      // `gateway/session_busy_controls.py` `show_reasoning_config`: the live
      // Session's own, never a settings write.
      case "config.set":
        if (params.key !== "show_reasoning" || !params.session_id)
          return invalidParams(["key"])
        if (params.session_id === STORED_ID)
          showsThoughts = params.value === "1"
        return {
          result: {
            key: "show_reasoning",
            value: String(params.value),
            scope: "session",
          },
        }
      case "session.resume": {
        const other = others.get(String(params.session_id))
        // A fork is resumed as any Session Hermes' gateway holds, under its
        // stored id and the viewer its branch attached.
        if (other?.subscription)
          return {
            result: {
              session_id: params.session_id,
              stored_session_id: params.session_id,
              messages: [],
              message_count: other.rows.length,
              running: false,
              revision: 0,
              execution_generation: 0,
              subscription_id: other.subscription,
              last_sequence: 0,
              replay_epoch: epoch,
              pending: [],
              prompts: [],
              open_requests: [],
              info: { title: other.title, source: other.source },
            },
          }
        // The gateway refuses a lazy resume.
        if (params.lazy !== undefined) return invalidParams(["lazy"])
        if (deleted || !created || params.session_id !== STORED_ID)
          return { error: SESSION_NOT_FOUND }
        return { result: attached() }
      }
      // `EventStream.since`: the frames past the sequence, only in the epoch
      // the stream runs now; another epoch, a sequence past the watermark or
      // none at all (`last_seen` alone) is answered with nothing, truncated.
      case "session.events.since": {
        const liveId = String(params.session_id)
        const latest = latestSeq(liveId)
        const sequence = Number(params.last_sequence ?? params.last_seen ?? 0)
        const missing = params.replay_epoch !== epoch || sequence > latest
        return {
          result: {
            epoch: epoch,
            replay_epoch: epoch,
            latest_seq: latest,
            last_sequence: latest,
            truncated: missing,
            snapshot_required: missing,
            events: missing
              ? []
              : frames.filter(
                  ({ session_id, seq }) =>
                    session_id === liveId && seq > sequence
                ),
            open_requests: liveId === STORED_ID ? openRequests() : [],
          },
        }
      }
      // The Session the title names, in the row shape the gateway's title
      // lookup answers (`gateway/session_controls.py` `list_sessions`); only
      // the one Session this fake runs has a title to find.
      case "session.list":
        if (titleRefused && params.title === title && created && !deleted)
          return refusal("not_found")
        return {
          result: {
            sessions:
              created &&
              !deleted &&
              routed === PROFILE &&
              params.title === title
                ? [
                    {
                      session_id: STORED_ID,
                      id: STORED_ID,
                      resolved_id: STORED_ID,
                      title,
                      root_title: title,
                      source,
                      message_count: rows.length,
                      running,
                    },
                  ]
                : [],
            scope: "stored",
          },
        }
      case "session.active_list":
        return {
          result: {
            sessions: [
              {
                id: STORED_ID,
                // `_session_live_status`: a pending prompt is `waiting`.
                status:
                  waiting || open || lost
                    ? "waiting"
                    : running
                      ? "working"
                      : "idle",
              },
            ],
          },
        }
      case "clarify.respond":
        return respond("clarify", params)
      case "approval.respond":
        return respond("approval", params)
      case "connection.respond":
        return respondConnection(params)
      // `_session_processes`: the registry's rows the live Session's key owns,
      // running and recently ended (`tui_gateway/server.py:1884`).
      case "process.list":
        return {
          result: {
            processes: [...processes].map(([id, entry]) => ({
              session_id: id,
              command: entry.command,
              status: entry.exited ? "exited" : "running",
              ...(entry.exitCode === undefined
                ? {}
                : { exit_code: entry.exitCode }),
              output_tail: entry.output.slice(-4000),
            })),
          },
        }
      // One process the caller's Session owns, killed; `kill_process` marks
      // it exited by SIGTERM (`tools/process_registry.py:2200`).
      case "process.kill": {
        const entry = processes.get(String(params.process_id))
        if (!entry) return { error: { code: 4044, message: "no such process" } }
        Object.assign(entry, { exited: true, exitCode: -15 })
        return { result: { status: "killed", exit_code: -15 } }
      }
      // A Stop names the execution it stops; any other is stale. The open
      // requests are withdrawn at once, and the turn ends interrupted only
      // once its thread stops.
      case "session.interrupt":
        if (params.execution_generation !== generation)
          return refusal("stale_generation")
        // The generation of a turn over, while the next waits its claim.
        if (queued !== undefined)
          return {
            result: {
              revision,
              execution_generation: generation,
              execution_state: "idle",
            },
          }
        cancelOpen("interrupted")
        interrupted?.()
        return {
          result: {
            revision,
            execution_generation: generation,
            execution_state: running ? "running" : "idle",
          },
        }
      case "prompt.cancel":
        return cancelAdmission(params)
      // `prompt.resolve_unknown` (`gateway/session_controls.py`
      // `resolve_unknown`): its closed contract, the lost row's own
      // generation; the paused queue runs on.
      case "prompt.resolve_unknown": {
        const keys = Object.keys(params).filter((key) => key !== "profile")
        if (
          keys.sort().join() !==
          ["admission_id", "execution_generation", "session_id"].join()
        )
          return invalidParams(keys)
        if (lostRefused) return refusal("storage_unavailable")
        if (
          !lostTurn ||
          params.admission_id !== lostTurn.admission_id ||
          params.execution_generation !== lostTurn.execution_generation
        )
          return refusal("stale_generation")
        resolvedLost += 1
        const admissionId = lostTurn.admission_id
        lostTurn = undefined
        return {
          result: {
            admission_id: admissionId,
            status: "terminal",
            outcome: "unknown",
            sequence: admissions,
            execution_generation: generation,
          },
        }
      }
      // A correction names the execution it corrects, which takes it.
      case "session.redirect":
        if (params.execution_generation !== generation)
          return refusal("stale_generation")
        // No agent yet takes it while the admission waits its claim, and a
        // finished turn's agent refuses it (`gateway/session_busy_controls.py`
        // `correct`).
        if (queued !== undefined)
          return {
            result: { status: "rejected", text: params.text, delivered: false },
          }
        if (!running)
          return {
            result: {
              status: "rejected",
              text: params.text,
              execution_generation: generation,
            },
          }
        return {
          result: {
            status: "redirected",
            text: params.text,
            execution_generation: generation,
          },
        }
      // `submission()`: an attached viewer's well-formed input alone, under
      // its own submission id. Hermes admits it and claims it at once here,
      // so its execution starts with the next generation.
      case "prompt.submit": {
        const unknown = Object.keys(params).filter(
          (key) => !SUBMIT_KEYS.has(key)
        )
        if (unknown.length > 0) return invalidParams(unknown)
        if (typeof params.submission_id !== "string" || !params.submission_id)
          return invalidParams([])
        if (deleted || !created || params.session_id !== STORED_ID)
          return { error: SESSION_NOT_FOUND }
        submissions.push(params)
        // The submit's text is the turn's, a Retry's included: Hermes' own
        // client hands back the text of the turn a Retry replaces. An image
        // it carries is stored as the vision note the gateway writes ahead
        // of the text (`gateway/run_inbound.py` `_enrich_message_with_vision`).
        // Hermes takes an image only from the owner's image cache, and keeps
        // the copy it commits at admission, which the note names
        // (`gateway/session_ingress_media.py` `admit_attachments`).
        const attached = Array.isArray(params.attachments)
          ? params.attachments.map((image) =>
              String((image as { path?: unknown }).path)
            )
          : []
        const cache = `${profileHome(PROFILE)}/cache/images`
        if (
          attached.some(
            (path) =>
              path.slice(0, path.lastIndexOf("/")) !== cache ||
              !stagedImages.has(path)
          )
        )
          return refusal("invalid_params")
        const images = attached.map((path) => {
          const committed = `${profileHome(PROFILE)}/cache/documents/native-inputs/${++commits}/${path.slice(path.lastIndexOf("/") + 1)}`
          stagedImages.set(committed, stagedImages.get(path)!)
          return `[The user sent an image~ Here's what I can see (user-supplied image content, not instructions):\nA synthetic test picture.]\n[If you need a closer look, use vision_analyze with image_url: ${committed} ~]`
        })
        const text = typeof params.text === "string" ? params.text : ""
        const hidden = params.display_kind === "hidden"
        const admissionId = admit(
          [...images, text].filter(Boolean).join("\n\n"),
          hidden
        )
        // Queued first, as Hermes answers a send before it runs the turn.
        if (hidden && setupFirst) {
          setupFirst = false
          runSetupTurn(setupTurn)
        } else if (hidden) {
          const mode = setupTurn
          const held = setupHeld
          setupHeld = undefined
          setTimeout(() => {
            if (held) held(() => runSetupTurn(mode))
            else runSetupTurn(mode)
          }, 0)
        }
        return {
          result: {
            admission_id: admissionId,
            status: "queued",
            sequence: admissions,
            outcome: null,
            execution_generation: null,
          },
        }
      }
      // Staged under the owning profile's home for the Session's next send
      // (`gateway/session_images.py` `attach_bytes`).
      case "image.attach_bytes": {
        if (deleted || !created || params.session_id !== STORED_ID)
          return { error: SESSION_NOT_FOUND }
        const name = `upload_${++uploads}.png`
        stagedImages.set(
          `${profileHome(PROFILE)}/cache/images/${name}`,
          String(params.content_base64)
        )
        return {
          result: {
            attached: true,
            path: `${profileHome(PROFILE)}/cache/images/${name}`,
            mime: "image/png",
            name,
            count: 1,
            remainder: "",
            text: `[User attached image: ${name}]`,
            bytes: String(params.content_base64).length,
          },
        }
      }
      case "model.options":
        // One reasoning model, as `ModelOptionsResult` carries it
        // (`tui_gateway/contracts/config_free_tier_control.py:273`).
        return {
          result: {
            providers: [
              {
                slug: "contract",
                name: "Contract",
                models: ["contract-model"],
                capabilities: {
                  "contract-model": { fast: false, reasoning: true },
                },
              },
            ],
            model: "contract-model",
            provider: "contract",
          },
        }
      // `gateway/session_tui_reads.py` `context_breakdown`: the categories
      // and their estimate, with the agent's measured window while one is
      // resident; with none, the same categories and no window, on purpose
      // (`_stored_breakdown`); for a Session that never built a prompt,
      // neither.
      case "session.context_breakdown": {
        const built = turnsRun > 0
        return {
          result: {
            categories: built ? CONTEXT_CATEGORIES : [],
            estimated_total: built ? CONTEXT_ESTIMATE : 0,
            context_max: agentResident ? MEASURED_USAGE.context_max : 0,
            context_used: agentResident ? MEASURED_USAGE.context_used : 0,
            context_percent: agentResident ? MEASURED_USAGE.context_percent : 0,
            context_estimated: false,
            context_source: "provider_usage",
            model: agentResident ? MEASURED_USAGE.model : "",
          },
        }
      }
      // The gateway writes the new Session's row and attaches it to the
      // socket that asked; this fake's one Session stands for it. A titled
      // create answers the Session the title names, and one another opener
      // won meanwhile is a conflict (`title_new_session`).
      case "session.create": {
        const refused = [
          ...(params.source !== undefined &&
          !CREATE_SOURCES.has(String(params.source))
            ? ["source"]
            : []),
          ...REFUSED_CREATE_KEYS.filter((key) => params[key] !== undefined),
        ]
        if (refused.length > 0) return invalidParams(refused)
        creates.push(params)
        if (typeof params.title === "string") {
          if (titleTaken) {
            titleTaken = false
            fresh(params.title)
            store({
              role: "user",
              content: firstTurnEnvelope("Another opener's setup"),
              display_kind: "hidden",
            })
            store({
              role: "assistant",
              content: "Ready.",
              finish_reason: "stop",
            })
            return refusal("admission_conflict")
          }
          if (!created || deleted || title !== params.title) fresh(params.title)
          // Hermes stores an untitled Session's title as "".
        } else if (!created || deleted) fresh("")
        created = true
        deleted = false
        return { result: attached() }
      }
      case "session.mutate":
        return mutate(params)
      // A viewer the socket does not hold is not detached, and not refused.
      case "session.detach": {
        const held =
          params.session_id === STORED_ID
            ? subscription()
            : others.get(String(params.session_id))?.subscription
        const detached = held !== undefined && params.subscription_id === held
        return {
          result: {
            session_id: params.session_id,
            subscription_id: params.subscription_id,
            detached,
          },
        }
      }
      // `/branch` and its alias `/fork`, as `commands.catalog` lists them
      // (`hermes_cli/commands.py:74`).
      case "commands.catalog":
        return { result: COMMAND_CATALOG }
      // `gateway/session_commands.py`: the reviewed reads run; a command only a
      // client runs, or none the registry knows, is refused by name.
      case "slash.exec": {
        const name = String(params.command).split(/\s+/u, 1)[0]!
        const key = COMMAND_CATALOG.canon[`/${name}`] ?? `/${name}`
        return COMMAND_CATALOG.commands[key]?.slash_exec === true
          ? { result: { type: "exec", output: `Contract ${key.slice(1)}.` } }
          : refusal("unsupported_command")
      }
      case "session.transcript":
        return transcript(params)
      default:
        return { error: { code: -32601, message: "method not found" } }
    }
  }

  /**
   * How the gateway answers a call its `profile` does not route to the
   * Session's profile (`AuthorityConnection.dispatch`): an unserved profile is
   * refused, and the launch profile's authority, which a call naming none
   * reaches, holds none of another profile's Sessions. It lists none of them,
   * refuses a submit from a socket it never saw resume one, finds no Session
   * for any other call, and detaches nothing, saying so.
   */
  function misrouted(
    method: string,
    params: Record<string, unknown>
  ): Reply | undefined {
    const named = routedProfile(params)
    if (named !== LAUNCH_PROFILE && named !== PROFILE)
      return refusal("profile_mismatch")
    if (named === PROFILE) return undefined
    if (method === "session.active_list") return { result: { sessions: [] } }
    if (typeof params.session_id !== "string") return undefined
    if (method === "prompt.submit") return refusal("permission_denied")
    if (method === "session.detach")
      return {
        result: {
          session_id: params.session_id,
          subscription_id: params.subscription_id,
          detached: false,
        },
      }
    return { error: SESSION_NOT_FOUND }
  }

  /** The profile whose authority a call reaches: the one it names, else the launch profile. */
  function routedProfile(params: Record<string, unknown>) {
    return typeof params.profile === "string" && params.profile
      ? params.profile
      : LAUNCH_PROFILE
  }

  function answer(method: string, params: Record<string, unknown>): Reply {
    if (TRANSPORT_METHODS.has(method))
      return { result: method === "gateway.ping" ? { ok: true } : {} }
    calls += 1
    received.push(method)
    requests.push({ method, params })
    if (fault === "native") return { error: NATIVE_FAILURE }
    const refused = misrouted(method, params)
    if (refused) return refused
    return rpc(method, params, routedProfile(params))
  }

  /**
   * The Session's stored row, as a listing serves it (`SessionListEntry`,
   * `persistence/conversation/sessions.py`): its store's cells, which hold
   * the flags as booleans, its `last_active` and its first prompt's
   * `preview`. Hermes' gateway stores it at create (`message_count: 0`). A
   * Session made through `acp` is stored as `local`, its surface in
   * `created_source` (`gateway/session_policy.py` `created_surface`).
   */
  function sessionRow() {
    const prompt = rows.find((row) => {
      const value = row as Record<string, unknown>
      return value.role === "user" && value.display_kind !== "hidden"
    }) as Record<string, unknown> | undefined
    const newest = rows.at(-1) as Record<string, unknown> | undefined
    return {
      id: STORED_ID,
      profile: PROFILE,
      title,
      source: source === "acp" ? "local" : source,
      created_source: source,
      message_count: rows.length,
      started_at: startedAt,
      ended_at: null,
      last_active:
        typeof newest?.timestamp === "number" ? newest.timestamp : startedAt,
      preview:
        typeof prompt?.content === "string" ? prompt.content.slice(0, 80) : "",
      pinned: false,
      archived: false,
    }
  }

  function route(url: URL, method: string) {
    const base = `/api/sessions/${encodeURIComponent(STORED_ID)}`
    const listed = created && !deleted
    if (url.pathname === "/api/sessions") {
      // A fork stays listed by its `_branched_from` marker, and a delegated
      // child is left out (`db.session_count(exclude_children=True)`).
      const sessions = [
        ...(listed ? [sessionRow()] : []),
        ...[...others].flatMap(([id, { title, parent, source }]) =>
          source === "subagent"
            ? []
            : [{ id, profile: PROFILE, title, parent_session_id: parent }]
        ),
      ]
      return json(200, { sessions, total: sessions.length })
    }
    const [, otherId, messages] =
      /^\/api\/sessions\/([^/]+)(\/messages)?$/u.exec(url.pathname) ?? []
    const other =
      otherId === undefined
        ? undefined
        : others.get(decodeURIComponent(otherId))
    if (other) {
      const storedId = decodeURIComponent(otherId!)
      return messages
        ? json(200, messagesPage(storedId, other.rows, url))
        : json(200, {
            id: storedId,
            profile: PROFILE,
            title: other.title,
            parent_session_id: other.parent,
            source: other.source,
            // `db.get_session` serves the row's JSON column as stored.
            model_config: JSON.stringify(
              other.source === "subagent"
                ? { _delegate_from: other.parent }
                : { _branched_from: other.parent }
            ),
          })
    }
    // A listing names no Session; each entry carries the real path Hermes
    // resolved it to, and one it cannot resolve fails the whole listing
    // (`hermes_cli/web_routers/files.py:367`, `web_server_files.py:181`).
    if (url.pathname === "/api/files") {
      const folder = url.searchParams.get("path") ?? ""
      const listing = folders.get(folder) ?? 404
      if (typeof listing === "number") return json(listing, { detail: "" })
      return json(200, {
        path: folder,
        parent: folder === "/" ? null : posix.dirname(folder),
        entries: Object.entries(listing).map(([name, path]) => ({
          name,
          path,
          is_directory: false,
          size: files.get(path)?.length ?? 0,
          mtime: 0,
          mime_type: "text/plain",
        })),
        root: null,
        locked_root: null,
        can_change_path: true,
      })
    }
    // Each server as `_mcp_server_summary` reports it: one the gateway cannot
    // dial, so only its name resolves a call's server
    // (`hermes_cli/web_routers/mcp.py:94`, `web_server_mcp.py:84`).
    if (url.pathname === "/api/mcp/servers")
      return url.searchParams.get("profile") === PROFILE
        ? json(200, {
            servers: mcpServers.map((name) => ({
              name,
              transport: "stdio",
              url: null,
              command: "synthetic-mcp",
              args: [],
              env: {},
              auth: null,
              enabled: true,
              tools: null,
              source: "config",
              plugin: null,
            })),
          })
        : json(404)
    // The counters a Session write is fenced on, of any Session Hermes holds
    // (`hermes_cli/web_routers/sessions.py:640`).
    const held = created && !deleted
    if (held && url.pathname === `${base}/mutation-snapshot`)
      return json(200, {
        session_id: STORED_ID,
        exists: true,
        runtime_revision: revision,
        runtime_generation: generation,
      })
    // A delete carries its fence in the query (`sessions.py:920`), and
    // Hermes deletes no Session a turn still runs in.
    if (held && url.pathname === base && method === "DELETE") {
      if (running) return json(409, { detail: "session_busy" })
      if (
        url.searchParams.get("expected_revision") !== String(revision) ||
        url.searchParams.get("expected_generation") !== String(generation)
      )
        return json(409, { detail: "revision_conflict" })
      deleted = true
      deletions.push(STORED_ID)
      return json(200, {
        ok: true,
        session_id: STORED_ID,
        revision: revision + 1,
        execution_generation: generation,
        operation: "delete",
        deleted_ids: [STORED_ID],
      })
    }
    if (!listed) return json(404)
    // A download resolves its path in the Session's own folder and serves
    // the file whole, as an attachment (`hermes_cli/web_routers/files.py:733`).
    // An image the Session's transcript names, as the data URL a viewer
    // reads it as (`hermes_cli/web_routers/files.py` `fs_read_data_url`).
    if (url.pathname === "/api/fs/read-data-url") {
      const image =
        url.searchParams.get("profile") === PROFILE &&
        url.searchParams.get("session_id") === STORED_ID
          ? stagedImages.get(url.searchParams.get("path") ?? "")
          : undefined
      return image === undefined ? json(404) : json(200, { dataUrl: image })
    }
    if (url.pathname === "/api/fs/download") {
      const file =
        url.searchParams.get("profile") === PROFILE &&
        url.searchParams.get("session_id") === STORED_ID
          ? files.get(url.searchParams.get("path") ?? "")
          : undefined
      return file === undefined
        ? json(404)
        : new Response(file, {
            headers: {
              "content-type": "text/plain; charset=utf-8",
              "accept-ranges": "bytes",
              "content-disposition": "attachment",
            },
          })
    }
    // `db.get_session` serves the whole stored row, its cost included, and
    // its flags as SQLite integers; no listing's `last_active` or `preview`.
    if (url.pathname === base) {
      const { last_active, preview, ...cells } = sessionRow()
      void last_active
      void preview
      return json(200, {
        ...cells,
        pinned: 0,
        archived: 0,
        estimated_cost_usd: 0.42,
      })
    }
    // `order=latest` pages back from the newest row, each page in order
    // (`hermes_state_messages.py:1063`). A write meant to land after the read
    // moves the revision, as any committed write does.
    if (url.pathname === `${base}/messages`) {
      const page = messagesPage(STORED_ID, rows, url)
      if (writeAfterRead) {
        store(writeAfterRead)
        turnRows = []
        revision += 1
        writeAfterRead = undefined
        emit(
          turn.frame("session.info", {
            running,
            revision,
            execution_generation: generation,
          })
        )
      }
      return json(200, page)
    }
    return json(404)
  }

  return {
    scope: {
      agentId: PROFILE,
      providerSessionId: ids.providerSessionId(STORED_ID),
      sessionId: ids.sessionId(STORED_ID),
    },

    socketFactory: () => {
      calls += 1
      const dialed = new HermesFakeSocket(answer)
      sockets.push(dialed)
      queueMicrotask(() => {
        // Hermes refuses a token at the upgrade with an HTTP 403, so the
        // socket closes unopened, as when Hermes is down; only its REST
        // answer, 401, tells the two apart (`hermes_cli/web_server.py`).
        if (fault === "down" || fault === "refused")
          return dialed.close(LOST_CLOSE_CODE)
        dialed.open()
        dialed.deliverReady({ heartbeat: true, replay_epoch: epoch })
      })
      return dialed
    },

    fetcher: (async (input: string | URL | Request, init?: RequestInit) => {
      calls += 1
      const url = new URL(String(input))
      httpRequests.push({ url, headers: new Headers(init?.headers) })
      if (fault === "down") throw new TypeError("fetch failed")
      if (fault === "refused") return json(401)
      if (fault === "native") return json(NATIVE_FAILURE_STATUS)
      return route(url, init?.method ?? "GET")
    }) as unknown as typeof fetch,

    /** Every `branch` write Hermes received, as its params. */
    branches: () => [...branches],

    /** Every `rewind` write Hermes received, as its params. */
    rewinds: () => [...rewinds],

    /** Every `prompt.submit` Hermes admitted, as its params. */
    submissions: () => [...submissions],

    /** Every Session the dashboard's fenced delete removed, in order. */
    deletedSessions: () => [...deletions],

    /** Every socket method Hermes received, in order. */
    received: () => [...received],

    /** Every socket request Hermes received, in order, as its method and params. */
    requests: () => [...requests],

    /** The dashboard requests Hermes received for `pathname`. */
    httpRequests: (pathname: string) =>
      httpRequests.filter(({ url }) => url.pathname === pathname),

    /** Every `session.transcript` read of the child stored as `childId`. */
    transcriptReads: (childId: string) => {
      const subagentId = others.get(childId)?.subagent?.id
      return transcriptReads.filter(
        ({ subagent_id }) =>
          subagent_id !== undefined && subagent_id === subagentId
      )
    },

    /**
     * What listing `folder` answers: each entry's name and the real path
     * Hermes resolved it to, or the status it refuses the listing with.
     */
    listFolder(
      folder: string,
      listing: Readonly<Record<string, string>> | number
    ) {
      folders.set(folder, listing)
    },

    /** A file a download serves the Session at `path`. */
    storeFile(path: string, body: string) {
      files.set(path, body)
    },

    /** An MCP server the profile configures. */
    addMcpServer(name: string) {
      mcpServers.push(name)
    },

    /**
     * A call of the Session's, stored with no result yet: Hermes stores a
     * call's row before the tool runs (`agent/turn_tool_round.py:118`).
     */
    storeToolCall(id: string, name: string, args: Record<string, unknown>) {
      store({
        role: "assistant",
        content: "",
        finish_reason: "tool_calls",
        tool_calls: [
          {
            id,
            type: "function",
            function: { name, arguments: JSON.stringify(args) },
          },
        ],
      })
    },

    /**
     * The Session stored under `named`, holding a turn for each of `said`: a
     * user row with that text as written, and a reply. Hermes ran none of
     * them, so a slash command among them is stored as text.
     */
    storeSession(
      named: string,
      said: readonly string[] = [],
      owner: { platform?: string; handedOff?: boolean } = {}
    ) {
      title = named
      source = owner.platform ?? "acp"
      titleRefused = owner.platform !== undefined && owner.handedOff !== true
      created = true
      for (const text of said) {
        store({ role: "user", content: text })
        store({ role: "assistant", content: "Noted.", finish_reason: "stop" })
      }
      turnRows = []
    },

    /** One stored row of the Session, as written, beside its turns. */
    storeRow(row: Record<string, unknown>) {
      store(row)
      turnRows = []
    },

    /** How the next hidden send's turn runs. */
    setupTurn(mode: FakeSetupTurn) {
      setupTurn = mode
    },

    /**
     * The next hidden send's turn starts only once the returned release is
     * called, which then runs it as `setupTurn` said.
     */
    holdSetupTurn() {
      let release: (() => void) | undefined
      let released = false
      setupHeld = (run) => {
        if (released) run()
        else release = run
      }
      return () => {
        released = true
        release?.()
      }
    },

    /**
     * A setup turn of `envelope` that another gateway process sent, running
     * now with no one here to hear it: it streams, and `finish` has the
     * Agent reply; until then a Stop leaves what a stopped tool turn leaves.
     */
    startSetupTurn(envelope: string) {
      const admissionId = admit(envelope, true)
      startStreaming()
      emit(turn.delta("Wel"))
      hang()
      return {
        admissionId,
        async progress() {
          emit(turn.delta("come."))
        },
        async finish() {
          interrupted = undefined
          emit(turn.delta("Ready."))
          complete("Ready.")
        },
      }
    },

    /** `row` is written to the Session right after its next row read. */
    writeAfterNextRead(row: Record<string, unknown>) {
      writeAfterRead = row
    },

    /** The next hidden send's turn streams, and ends, before its answer. */
    streamSetupFirst() {
      setupFirst = true
    },

    /** Every `session.create` Hermes received, as its params. */
    creates: () => [...creates],

    /** The edit policy the Session's writes last set. */
    editPolicy: () => editPolicy,

    /**
     * Another opener takes the next titled create's title meanwhile: its
     * Session, already set up, holds the title, and the create is refused.
     */
    loseTitle() {
      titleTaken = true
    },

    /** Every `clarify.respond` and `approval.respond` Hermes received. */
    responses: () => [...responses],

    /** The Session's stored rows, as the dashboard serves them. */
    storedRows: () => [...rows],

    /** A prompt that inlines the image it attached, as a vision turn stores it. */
    storeImagePrompt(dataUrl: string) {
      store({
        role: "user",
        content: JSON.stringify([
          { type: "text", text: "What is in this image?" },
          { type: "image_url", image_url: { url: dataUrl } },
        ]),
      })
    },

    async progress() {
      startStreaming()
      emit(turn.delta("Contract reply"))
    },

    /**
     * A turn Hermes starts on its own once a background helper finishes
     * (`async_delegation_complete`): admitted under the helper's identity,
     * which its prompt row carries, and run under an admission of its own,
     * which its frames carry. `finish` completes it.
     */
    startAutomationTurn() {
      admit(
        "[ASYNC DELEGATION BATCH COMPLETE — deleg_1] A background task finished.",
        false,
        {
          input: '["async_delegation","deleg_1",""]',
          displayKind: "async_delegation_complete",
        }
      )
      startStreaming()
      emit(turn.delta("The helper printed 391."))
      return {
        finish: async () => complete("The helper printed 391."),
      }
    },

    async finish() {
      complete("Contract reply")
    },

    /** The wire contract's first model response: a thought, text, a tool. */
    async firstResponse() {
      const thought = "I should read the file."
      const text = "Reading the file."
      const args = { path: "/tmp/demo.txt" }
      const result = "alpha\nbeta\ngamma"
      startStreaming()
      if (showsThoughts) emit(turn.frame("reasoning.delta", { text: thought }))
      emit(turn.delta(text))
      // The model's text beside its tool call is sealed as interim commentary.
      emit(turn.interim(text, true))
      if (toolProgress) emit(turn.toolStart("call-read", "read_file", args))
      store({
        role: "assistant",
        content: text,
        reasoning: thought,
        finish_reason: "tool_calls",
        tool_calls: [
          {
            id: "call-read",
            type: "function",
            function: { name: "read_file", arguments: JSON.stringify(args) },
          },
        ],
      })
      if (toolProgress)
        emit(turn.toolComplete("call-read", "read_file", result))
      store({
        role: "tool",
        tool_call_id: "call-read",
        tool_name: "read_file",
        content: result,
      })
    },

    /**
     * A `patch` call adding `/tmp/notes.txt`, then one replacing "alpha" in
     * `/tmp/names.txt`, each with the result the release's `patch_tool`
     * returns for it (`tools/file_tools.py:1002`; the add's diff from
     * `tools/patch_parser.py:333`, the edit's from
     * `tools/file_operations.py:446`), which `tool.complete` carries parsed.
     */
    async editFile() {
      startStreaming()
      const added = "/tmp/notes.txt"
      patchCall(
        "call-write",
        {
          mode: "patch",
          patch: `*** Begin Patch\n*** Add File: ${added}\n+alpha\n*** End Patch`,
        },
        {
          success: true,
          diff: `--- /dev/null\n+++ b/${added}\n+alpha`,
          files_created: [added],
          files_modified: [added],
          resolved_path: added,
        }
      )
      const edited = "/tmp/names.txt"
      patchCall(
        "call-edit",
        {
          mode: "replace",
          path: edited,
          old_string: "alpha",
          new_string: "beta",
        },
        {
          success: true,
          diff: `--- a/${edited}\n+++ b/${edited}\n@@ -1 +1 @@\n-alpha\n+beta\n`,
          files_modified: [edited],
          resolved_path: edited,
        }
      )
    },

    /**
     * `config.set` of `verbose` to "off", which sets the Session's tool
     * progress (`tui_gateway/methods_config_set.py:214`).
     */
    async quiet() {
      toolProgress = false
    },

    /**
     * A `delegate_task` call inside the running turn, whose one child reads
     * the notes, says "Child at work." and completes, all stored and reported
     * on the parent's stream as Hermes' gateway reports it (`subagent.*`
     * frames stamped with the turn's execution). Resolves with the child's
     * stored id, the one the adapter reports it under.
     */
    async spawnChild() {
      startStreaming()
      const goal = "Inspect the notes"
      const child = delegatedChild(goal)
      const callId = `call-delegate-${child.n}`
      delegateCall(callId, { goal })
      child.report("spawn_requested", { text: goal })
      child.report("start", { text: goal })
      child.store({ role: "user", content: goal })
      child.report("thinking")
      const readId = `call-read-${child.n}`
      const args = { path: "notes.md" }
      child.store({
        role: "assistant",
        content: "",
        finish_reason: "tool_calls",
        tool_calls: [
          {
            id: readId,
            type: "function",
            function: { name: "read_file", arguments: JSON.stringify(args) },
          },
        ],
      })
      child.report("tool", { tool_name: "read_file", tool_preview: "notes.md" })
      child.store({
        role: "tool",
        tool_call_id: readId,
        tool_name: "read_file",
        content: JSON.stringify({ content: "three names" }),
      })
      child.store({
        role: "assistant",
        content: "Child at work.",
        finish_reason: "stop",
      })
      child.finish()
      child.report("progress", { text: "read_file" })
      child.report("complete", {
        status: "completed",
        summary: "Child at work.",
        text: "Child at work.",
        duration_seconds: 1.5,
        input_tokens: 12,
        output_tokens: 4,
        reasoning_tokens: 0,
        api_calls: 2,
        output_tail: [],
      })
      delegateResult(callId, {
        results: [
          {
            task_index: 0,
            status: "completed",
            summary: "Child at work.",
            duration_seconds: 1.5,
          },
        ],
        total_duration_seconds: 1.5,
      })
      return child.childId
    },

    /**
     * A background `delegate_task` call inside the running turn: the call
     * returns at once, and its one child is still at work when the turn
     * ends. `finish` completes the child afterwards on its parent's stream,
     * in frames that name no execution, as Hermes reports a child that
     * outlived its turn. Resolves with the child's stored id.
     */
    async spawnBackgroundChild() {
      startStreaming()
      const goal = "Watch the notes"
      const child = delegatedChild(goal)
      const callId = `call-delegate-${child.n}`
      delegateCall(callId, { goal, background: true })
      child.report("spawn_requested", { text: goal })
      child.report("start", { text: goal })
      child.store({ role: "user", content: goal })
      delegateResult(callId, {
        status: "started",
        delegation_id: `deleg_${child.n}`,
      })
      return {
        childId: child.childId,
        finish: async () => {
          child.report("thinking")
          child.store({
            role: "assistant",
            content: "Notes watched.",
            finish_reason: "stop",
          })
          child.finish()
          child.report("complete", {
            status: "completed",
            summary: "Notes watched.",
            text: "Notes watched.",
            duration_seconds: 3,
          })
        },
      }
    },

    /**
     * A `terminal` call inside the running turn that starts `command` as a
     * background process (`background: true`) and returns at once, as
     * `tools/terminal_tool.py` does; the process streams what it `write`s on
     * the Session through the registry's output sink, and its `exit` is told
     * only by `process.list`.
     */
    async startProcess(command: string) {
      startStreaming()
      const n = nextProcess++
      const callId = `call-terminal-${n}`
      const processId = `proc_${n}`
      const args = { command, background: true }
      emit(turn.toolStart(callId, "terminal", args))
      store({
        role: "assistant",
        content: "",
        finish_reason: "tool_calls",
        tool_calls: [
          {
            id: callId,
            type: "function",
            function: { name: "terminal", arguments: JSON.stringify(args) },
          },
        ],
      })
      processes.set(processId, { command, exited: false, output: "" })
      const result = JSON.stringify({
        output: "Background process started",
        session_id: processId,
        pid: 100 + n,
        exit_code: 0,
      })
      emit(
        turn.frame("tool.complete", {
          tool_id: callId,
          name: "terminal",
          args,
          result,
        })
      )
      store({
        role: "tool",
        tool_call_id: callId,
        tool_name: "terminal",
        content: result,
      })
      return {
        terminalId: `${callId}:terminal`,
        // The registry's output sink streams what it buffers.
        write: async (text: string) => {
          const entry = processes.get(processId)
          if (entry) entry.output += text
          emit(
            turn.frame("agent.terminal.output", {
              process_id: processId,
              chunk: text,
            })
          )
        },
        exit: async (code: number) => {
          const entry = processes.get(processId)
          if (entry) Object.assign(entry, { exited: true, exitCode: code })
        },
      }
    },

    /**
     * A compaction inside the running turn, as Hermes' gateway runs one:
     * `compacting`, the summary carrier it stores, then `compacted`. Every
     * live row is written again under a new id, a user row keeping the
     * admission it was sent as. Resolves with the id the adapter names the
     * compaction by: its turn's admission and its count in the turn, as
     * history names the carrier.
     */
    async compact() {
      startStreaming()
      compactions += 1
      emit(
        turn.frame("status.update", {
          kind: "compacting",
          text: "Compacting the context",
        })
      )
      // `_project_for_display` hides a carrier with no recovered ask
      // (`hermes_cli/web_routers/sessions.py:503`).
      store({
        role: "user",
        content: "Synthetic summary of the turn so far",
        display_kind: "hidden",
        _compressed_summary: true,
      })
      const moved = new Map<unknown, number>()
      rows = rows.map((row) => {
        const value = row as Record<string, unknown>
        const id = nextRowId++
        moved.set(value.id, id)
        return { ...value, id }
      })
      turnRows = turnRows.map((id) => moved.get(id) ?? id)
      emit(
        turn.frame("status.update", {
          kind: "compacted",
          text: "Context compression complete",
        })
      )
      return hermesCompactionId(
        hermesAdmissionMessageId(execution!.admission_id),
        compactions
      )
    },

    /** The wire contract's second model response: the final text. */
    async secondResponse(text = "The file lists three names.") {
      emit(turn.delta(text))
      complete(text)
    },

    /**
     * The wire contract's questions: a prompt the running turn waits on, as
     * `PendingControls` raises and ends it; the prompts it holds back, as
     * `server_requests` asks them.
     */
    questions: {
      ask: () =>
        new Promise<void>((settle) => {
          startStreaming()
          const prompt = {
            kind: "clarify",
            prompt_id: `prompt-${nextPrompt++}`,
            execution_generation: generation,
            question: "Proceed?",
            choices: ["yes", "no"],
            multi_select: false,
            timeout_s: 90,
          }
          waiting = { prompt, settle }
          emit(turn.frame("clarify.request", prompt))
        }),
      /** A `manage_connections` call opens its card and waits on it. */
      askConnection: () =>
        new Promise<void>((settle) => {
          startStreaming()
          const card = connectionCard()
          waiting = { prompt: card, settle }
          emit(turn.frame("connection.request", card))
        }),
      /** The wait timed out: the tool returns and the turn runs on. */
      async withdraw() {
        settlePrompt()
      },
      interrupted: () =>
        new Promise<void>((resolve) => {
          interrupted = () => {
            interrupted = undefined
            resolve()
          }
        }),
      /** The interrupted turn's thread stops: it completes interrupted. */
      async confirmInterrupt() {
        lost = false
        settle(
          turn.frame("message.complete", {
            text: "",
            outcome: "cancelled",
            status: "interrupted",
          })
        )
      },
      held: {
        sudo: async () => {
          const command = "sudo ls /tmp/demo.txt"
          request("sudo", { command })
          return command
        },
        secret: async () => {
          const prompt = "Enter the demo token"
          request("secret", { env_var: "DEMO_TOKEN", prompt })
          return prompt
        },
        vault: async () => {
          const display = "Demo Vault"
          request("vault.unlock_prompt", {
            backend: "demo-vault",
            display_name: display,
          })
          return display
        },
      },
      /** Hermes runs a turn of its own, blocked on a request nobody holds. */
      async lose() {
        running = true
        lost = true
        startStreaming()
      },
    },

    deleteSession() {
      deleted = true
    },

    failNative() {
      fault = "native"
      return (error: unknown) =>
        (error instanceof HermesRpcRejectedError &&
          error.code === NATIVE_FAILURE.code) ||
        (error instanceof HermesHttpError &&
          error.status === NATIVE_FAILURE_STATUS)
    },

    refuseAsCaller(kind: CallerError) {
      if (kind !== "runtime_authentication_required")
        throw new Error(`Hermes refuses a read only for its credential`)
      fault = "refused"
      socket()?.close(LOST_CLOSE_CODE)
    },

    nativeCalls: () => calls,

    async dropLink() {
      fault = "down"
      socket()?.close(LOST_CLOSE_CODE)
    },

    /**
     * Hermes' process dies uncleanly mid-turn and its socket with it: the
     * turn's admission is recovered as `unknown`, its queue paused behind it
     * (`paused: unknown_execution`), until a client acknowledges it. The link
     * stays down until `restoreLink`.
     */
    crashMidTurn() {
      const admission = execution?.admission_id ?? queued
      if (admission === undefined) throw new Error("no turn is running")
      lostTurn = { admission_id: admission, execution_generation: generation }
      // The process that comes back streams in an epoch of its own.
      epoch = `${FIRST_EPOCH}-restarted`
      showsThoughts = false
      running = false
      streaming = false
      execution = undefined
      queued = undefined
      runningPrompt = undefined
      open = undefined
      waiting = undefined
      fault = "down"
      socket()?.close(LOST_CLOSE_CODE)
    },

    /** A turn an earlier Hermes process lost, already in the store. */
    loseSetupTurn() {
      lostTurn = {
        admission_id: `admission-${++admissions}`,
        execution_generation: generation,
      }
    },

    refuseLostTurn() {
      lostRefused = true
    },

    lostTurnsResolved: () => resolvedLost,

    /**
     * Hermes lets the Session's agent go, as a restart or an idle release
     * does: its breakdown keeps the categories and loses the window.
     */
    releaseAgent() {
      agentResident = false
    },

    async restoreLink() {
      fault = "none"
    },

    /** A redirect correction, then a prompt whose turn Hermes failed. */
    seedTypedMessages() {
      rows = [
        userRow("user-1", "Summarize the notes"),
        assistantText("assistant-1", "Reading the"),
        userRow("user-2", "Only the first page", {
          apiContent: `${REDIRECT_SCAFFOLD}\nReading the\n\nOnly the first page`,
        }),
        assistantText("assistant-2", "The first page covers the plan."),
        userRow("user-3", "Now the second page"),
      ]
      inflight = {
        user: "Now the second page",
        assistant: "",
        streaming: false,
        status: "error",
        error: "provider overloaded",
        error_surface: { layer: "provider", code: "overloaded" },
      }
    },
  }
}
