/**
 * The typed native run boundary of the Hermes adapter.
 *
 * Every native mutation answers with one of three authoritative classes and
 * never with a collapsed "something failed": Hermes accepted the write, Hermes
 * rejected it with a code this module maps to a public reason, or the
 * acknowledgement was lost. A lost acknowledgement is never retried here.
 *
 * Read-only pre-checks (the command catalog, the rewind history read) are not
 * part of that vocabulary: when one fails Hermes never saw the user's text, so
 * the failure is an outage and the caller must not present it as a refusal.
 *
 * Hermes' gateway addresses a Session by its stored id, and fences each write
 * on the numbers the Session's binding holds: a `session.mutate` presents its
 * revision and execution generation, Stop and steer the running execution's
 * generation. Every receipt and every fence refusal moves those numbers.
 */
import { randomUUID } from "node:crypto"

import { outputTail } from "../../core/terminal-output"
import type { PendingRequest, RequestReply } from "../../core/events"

import {
  HermesRpcRejectedError,
  HermesRpcUncertainError,
  HermesUnavailableError,
  throwUnavailable,
  type HermesLog,
  type HermesRpcTransport,
} from "./gateway"
import {
  bindingRefused,
  isFenceRefusal,
  isSessionGone,
  isUnattached,
  type AttachmentObserver,
  type HermesAttachmentScope,
  type HermesSessionNumbers,
} from "./attachment-registry"
import { isRecord, nativeId, sessionParams, trimmedText } from "./native"
import type { HermesQueueNative, HermesReceipt } from "./prompt-queue"
import type { SessionMessage } from "../../../protocol"
import { hermesAdmissionMessageId, projectHermesHistory } from "./history"
import {
  hermesAttachedImageArtifact,
  publishedArtifact,
} from "./media-artifacts"
import {
  executeSlashCommand,
  nativeSlashInvocation,
  type HermesSlashExecution,
} from "./slash-commands"
import { HermesTurnRewindConflictError, publicDetail } from "./run-failures"
import {
  branchSession,
  HermesForkConflictError,
  HermesForkRefusedError,
  HermesForkUncertainError,
  type HermesBranch,
} from "./fork"
import {
  DEFAULT_RETRY_SCHEDULE,
  isTransientRejection,
  retryTransient,
  type HermesRetrySchedule,
} from "./transient-rejections"
import { stableNativeId, type HermesRecovery } from "./run-frames"
import type { HermesTurnScope } from "./run-state"
import type { HermesImageAttachment, HermesRestagedImage } from "./content"
import {
  ServerTurnSteerUnavailableError,
  ServerTurnSteerUncertainError,
  type ServerResentAttachment,
} from "../../core/runtime"

/** Hermes' own five native turn states; `absent` means Hermes does not list it. */
export type HermesNativeStatus =
  | "starting"
  | "working"
  | "waiting"
  | "idle"
  | "absent"

/**
 * Where history keeps a correction steered into a turn: the `occurrence`-th
 * correction reading `text` in the turn the `anchor` prompt opened. Hermes
 * never names the row it stores a steer under, so its request id is all the
 * browser knows it by until a reload.
 */
export type HermesCorrectionLocator = {
  readonly anchor: string
  readonly text: string
  readonly occurrence: number
}

export type HermesSubmitPrompt = {
  scope: HermesTurnScope
  text: string
  turnId: string
  rewindSourceId?: string
  /** The steered correction `rewindSourceId` names, when it is a steer's id. */
  rewindCorrection?: HermesCorrectionLocator
  /**
   * The turn carries a stage: the images staged for the Session ride on the
   * send, and command routing takes plain text only.
   */
  hasAttachments?: boolean
  /**
   * The message is model-facing only (`display_kind: "hidden"`): an
   * invitation's setup envelope, which no client shows as a message.
   */
  hidden?: true
  /** The `submission_id` the send goes out under; a fresh one by default. */
  submissionId?: string
  /**
   * The prompt waits behind the running turn. A built-in command does not
   * wait: Hermes runs it at once and answers in band, with no turn of its own
   * to show the answer in, so it is refused as busy.
   */
  waits?: true
  /**
   * Re-send exactly the write Hermes refused, as that refusal reported it. Only
   * the single "that binding is refused" retry sets it, and it repeats the
   * `prompt.submit` alone: a native command or a rewind is never run twice.
   */
  refused?: HermesRefusedPrompt
}

/**
 * The `prompt.submit` params Hermes refused. The run keeps it opaque: it
 * carries the already expanded prompt text, its attachments and its
 * submission id, the only part of a rejected write that may be repeated.
 */
export type HermesRefusedPrompt = {
  readonly params: Readonly<Record<string, unknown>>
}

export type HermesSubmitCompletion = {
  output: string
  composerPrefill?: string
}

export type HermesSubmitRejection =
  | "command-with-attachments"
  | "command-unsupported"
  | "session-gone"
  | "busy"
  | "in-use"
  | "session-limit"
  | "storage"
  | "invalid"
  | "rewind-conflict"
  | "unknown"

/**
 * What Hermes said about a dispatched prompt. `accepted` carries the admission
 * Hermes queued the prompt as, whose frames the turn is matched by, or the
 * completion a command answered in band; `rejected` is an authoritative
 * refusal with a public reason; `uncertain` means the prompt was written
 * without a known result, either because the acknowledgement was lost in
 * transport or because the reply named no admission the gateway understands.
 * An uncertain write is never re-sent.
 */
export type HermesSubmitOutcome =
  | {
      acknowledgement: "accepted"
      /** Hermes' id of the admission the prompt runs as. */
      admissionId?: string
      completion?: HermesSubmitCompletion
      /** What a rewind re-sent from the message it replaces, as history shows it. */
      resent?: readonly ServerResentAttachment[]
    }
  | {
      acknowledgement: "rejected"
      reason: HermesSubmitRejection
      /** Hermes' own words for the refusal, already redaction-checked. */
      detail?: string
      /** Set when a `prompt.submit` was refused, so nothing it carried ran. */
      refused?: HermesRefusedPrompt
    }
  | { acknowledgement: "uncertain" }

/**
 * How Hermes answered a correction (`gateway/session_busy_controls.py`
 * `correct`): taken into the running execution (`redirected`), latched for
 * the agent the execution is building (`queued`), or refused. `undelivered`:
 * Hermes said nothing reached the turn, because it names another execution
 * now (`stale_generation`) or has no agent to take it (`delivered: false`).
 * `rejected`: a live agent refused it, which Hermes says may follow delivery.
 */
export type HermesRedirect = {
  status: "redirected" | "queued" | "undelivered" | "rejected"
}

/**
 * How a Stop went: Hermes interrupted the execution, holds no such Session,
 * or runs another execution than the one the Stop named (`stale_generation`),
 * so the Stop changed nothing.
 */
export type HermesInterrupt = "interrupted" | "gone" | "stale"

export type HermesInteractionSnapshot = {
  running: boolean
  status: "waiting-for-input" | "running" | "idle" | "unknown"
  requests?: PendingRequest[]
}

/**
 * One background process Hermes holds for a Session (`process.list`),
 * running or ended; `exitCode` is known once it exited, where Hermes knows it.
 */
export type HermesProcess = {
  processId: string
  exited: boolean
  exitCode?: number
  /** The latest of its output Hermes holds, as `process.list` gives it. */
  output?: string
}

/** Hermes' answer for a process the Session does not hold. */
const PROCESS_NOT_FOUND = 4044

/**
 * The most of a process's output `process.list` gives: the last 4,000
 * characters of its buffer (`_session_processes`, `tui_gateway/server.py`).
 */
const PROCESS_OUTPUT_TAIL = 4_000

/**
 * One page of a child's transcript (`session.transcript` with its
 * `subagent_id`): whole stored rows, oldest first, and where the next read
 * goes on from. A page that starts the transcript again (`reset`) holds rows
 * a reader has seen, so a reader tells rows apart by what names them.
 */
export type HermesChildTranscriptPage = {
  rows: readonly Record<string, unknown>[]
  cursor?: string
}

/** How long a transcript cursor may be (`_CURSOR_MAX_CHARS`). */
const MAX_TRANSCRIPT_CURSOR_LENGTH = 1_024

/**
 * A transcript page holds at most 2 MiB of rows (`PAGE_BYTES`,
 * `gateway/session_stored_reads.py`), so its reply needs room past that.
 */
const MAX_TRANSCRIPT_RESPONSE_BYTES = 3 * 1_048_576

/** A bound Session, with the latest `session.info` the server retains for it. */
export type HermesResumed = {
  running: boolean
  info?: unknown
  /** The admission the resume lists as running (`pending[]`, `started`). */
  admission?: string
  /**
   * The identity that admission's prompt row carries where it is not the
   * admission's own id: the input Hermes started the turn for itself under.
   */
  identity?: string
}

export interface HermesTurnNative {
  resume(scope: HermesTurnScope): Promise<HermesResumed>
  /** Observes the bound Session's frames and connection signals. */
  subscribe(
    scope: HermesTurnScope,
    observer: AttachmentObserver
  ): Promise<() => void>
  cursor(scope: HermesTurnScope): Promise<{ epoch: string; latestSeq: number }>
  /**
   * How many responses history holds finished of the turn whose prompt row
   * carries `identity` (its admission, or the input Hermes started it under):
   * where a run joining that turn midway goes on numbering them.
   */
  storedResponses(scope: HermesTurnScope, identity: string): Promise<number>
  /**
   * The frames Hermes retains past `after` in `epoch`, the Session's current
   * one by default; another epoch is answered truncated.
   */
  replay(
    scope: HermesTurnScope,
    after: number,
    epoch?: string
  ): Promise<HermesRecovery>
  /** `signal` stops the native writes that have not gone out yet. */
  submit(
    prompt: HermesSubmitPrompt,
    signal?: AbortSignal
  ): Promise<HermesSubmitOutcome>
  /**
   * Stops the execution numbered `executionGeneration`, the Session's latest
   * known one by default.
   */
  interrupt(
    scope: HermesTurnScope,
    executionGeneration?: number
  ): Promise<HermesInterrupt>
  /**
   * Stops the admission `admissionId` whatever its state: retired while it
   * waits its turn, interrupted under its own generation once it started.
   */
  cancel(scope: HermesTurnScope, admissionId: string): Promise<HermesInterrupt>
  /**
   * One page of the transcript of a child the Session delegated to, from
   * `cursor`, or from its first row without one. Hermes reads a child only
   * through the Session that spawned it, which is always `scope`'s.
   */
  childTranscript(
    scope: HermesTurnScope,
    subagentId: string,
    cursor?: string
  ): Promise<HermesChildTranscriptPage>
  /**
   * Stops one child's work, its own children's included, on the parent's
   * Session; the parent's turn runs on.
   */
  interruptChild(scope: HermesTurnScope, subagentId: string): Promise<void>
  /** Steers the execution numbered `executionGeneration`, as `interrupt` names it. */
  redirect(
    scope: HermesTurnScope,
    text: string,
    executionGeneration?: number
  ): Promise<HermesRedirect>
  status(scope: HermesTurnScope): Promise<HermesNativeStatus>
  /**
   * The background processes Hermes holds for the Session, running and
   * recently ended (`process.list`); one it pruned, or never held, is absent.
   */
  processes(scope: HermesTurnScope): Promise<readonly HermesProcess[]>
  /**
   * Kills one background process the Session holds (`process.kill`); one
   * already ended, or not held, is left as it is.
   */
  killProcess(scope: HermesTurnScope, processId: string): Promise<void>
  retain(scope: HermesTurnScope, reason: string): Promise<() => void>
  inspectExecution(
    scope: HermesTurnScope & { turnId: string }
  ): Promise<HermesInteractionSnapshot>
  /** `held`: the turn waits on a prompt AOS holds unrendered. */
  subscribePendingRequests(
    scope: HermesTurnScope,
    listener: (request: PendingRequest) => void,
    held?: () => void
  ): () => void
  respondInteractions(
    scope: HermesTurnScope & { turnId: string },
    replies: readonly RequestReply[]
  ): Promise<readonly { status: string }[]>
  /** An answer to one of this Session's requests is still on its way to Hermes. */
  answering(scope: HermesTurnScope): boolean
}

/** The Session binding surface `run-native.ts` depends on. */
export type HermesNativeAttachments = {
  ensure(scope: HermesAttachmentScope): Promise<HermesResumed>
  retain(scope: HermesAttachmentScope, reason: string): Promise<() => void>
  subscribe(
    scope: HermesAttachmentScope,
    observer: AttachmentObserver
  ): Promise<() => void>
  /** Hermes refused the binding: the next `ensure` resumes the Session. */
  invalidate(scope: HermesAttachmentScope): void
  numbers(
    scope: HermesAttachmentScope
  ): Readonly<HermesSessionNumbers> | undefined
  updateNumbers(scope: HermesAttachmentScope, reported: unknown): void
}

/** The interaction surface `run-native.ts` depends on (`HermesInteractions`). */
export type HermesNativeInteractions = {
  subscribePendingRequests(
    scope: HermesTurnScope,
    listener: (request: PendingRequest) => void,
    held?: () => void
  ): () => void
  answer(
    scope: HermesTurnScope & { turnId: string },
    replies: readonly RequestReply[]
  ): Promise<readonly { status: string }[]>
  answering(scope: HermesTurnScope): boolean
  resume(
    scope: HermesTurnScope & { turnId: string }
  ): Promise<HermesInteractionSnapshot>
}

export type HermesNativeOptions = {
  transport: HermesRpcTransport
  attachments: HermesNativeAttachments
  interactions: HermesNativeInteractions
  /** Authoritative durable history, used only for rewind addressing. */
  history(scope: HermesTurnScope): Promise<readonly unknown[]>
  /** The images staged for a Session, which its next send carries. */
  images?: { take(scope: HermesTurnScope): readonly HermesImageAttachment[] }
  /** The Session's conversation was compacted: what was measured of it is not. */
  compacted?(scope: HermesTurnScope): void
  /**
   * Stages again the images a sent row names, for a resend: what Hermes
   * staged them as now, in order.
   */
  restage?(
    scope: HermesTurnScope,
    images: readonly HermesImageAttachment[]
  ): Promise<readonly HermesRestagedImage[]>
  log?: HermesLog
  /** When a transient `prompt.submit` refusal is tried again. */
  retry?: HermesRetrySchedule
  /**
   * What a replay shows of one frame: a frame no viewer may see keeps only
   * its place in the stream. Every frame is shown as it is without one.
   */
  conceal?: (event: unknown) => unknown
}

/** The catalog's name for the command that forks: `/branch`, alias `/fork`. */
const BRANCH_COMMAND = "branch"
/** The catalog's name for the command that compacts: `/compress`, alias `/compact`. */
const COMPRESS_COMMAND = "compress"
/** The catalog's name for the command that reloads: `/reload mcp|skills`. */
const RELOAD_COMMAND = "reload"
/**
 * The words after `/reload mcp` that confirm it, as Hermes' own client reads
 * them (`ui-tui/src/app/slash/commands/ops.ts` `reloadMcp`).
 */
const RELOAD_MCP_CONFIRMATIONS: ReadonlySet<string> = new Set([
  "always",
  "approve",
  "now",
  "once",
  "yes",
])
/** How much of each line of a compaction's summary its answer keeps. */
const MAX_SUMMARY_LINE_CHARS = 4_096

/**
 * Whether a `compress` receipt rewrote the conversation: one that found
 * nothing to remove answers `status: "noop"` (`prepare_compress`), and its
 * summary says so too, as it says of one aborted or refused for growing it.
 */
function compactedBy(receipt: Readonly<Record<string, unknown>>) {
  const summary = isRecord(receipt.summary) ? receipt.summary : {}
  return (
    receipt.status !== "noop" &&
    summary.noop !== true &&
    summary.aborted !== true &&
    summary.refused_would_grow !== true
  )
}

/**
 * What a `compress` receipt says happened (`summarize_manual_compression`,
 * `gateway/session_mutation_compress.py`): its headline, then the request
 * size it moved and its note.
 */
function compressionSummary(receipt: Readonly<Record<string, unknown>>) {
  const summary = isRecord(receipt.summary) ? receipt.summary : {}
  const lines = [summary.headline, summary.token_line, summary.note].flatMap(
    (line) =>
      typeof line === "string" && line.trim()
        ? [line.trim().slice(0, MAX_SUMMARY_LINE_CHARS)]
        : []
  )
  return lines.length > 0 ? lines.join("\n") : "Compressed this Session."
}

/** A replayed ring page may legitimately be large; a single reply is bounded. */
const MAX_REPLAY_RESPONSE_BYTES = 6 * 1_048_576

/**
 * Hermes' gateway refuses every Session call with one code and names the
 * cause in `data.reason`; past the refusals saying the binding no longer
 * holds, these have a public reason of their own.
 */
const REJECTION_BY_REASON = new Map<string, HermesSubmitRejection>([
  ["session_busy", "busy"],
  ["invalid_params", "invalid"],
  // `slash.exec` refuses a command only a client-local handler runs
  // (`gateway/session_commands.py` `command_verdict`).
  ["unsupported_command", "command-unsupported"],
])

/**
 * Hermes' documented rejection codes for a session-scoped mutation outside
 * the gateway's refusal code. Anything else is `unknown`: authoritative, but
 * without a public reason of its own.
 */
const REJECTION_BY_CODE = new Map<number, HermesSubmitRejection>([
  [4009, "busy"],
  [4091, "busy"],
  [5070, "storage"],
  [5071, "storage"],
  [-32600, "invalid"],
])

/**
 * A 4090 names why Hermes refused the Session slot in `error.data.reason`
 * (`hermes_cli.active_sessions`). An unknown reason keeps Hermes' words behind
 * a generic refusal rather than claiming an owner nobody reported.
 */
const REJECTION_BY_SLOT_REASON = new Map<string, HermesSubmitRejection>([
  ["SESSION_NOT_OWNED", "in-use"],
  ["MAX_CONCURRENT_SESSIONS", "session-limit"],
])

const GATEWAY_REFUSAL = 4001

function rejectionReason(error: HermesRpcRejectedError): HermesSubmitRejection {
  if (bindingRefused(error)) return "session-gone"
  const reason =
    error.code === GATEWAY_REFUSAL
      ? REJECTION_BY_REASON.get(error.reason ?? "")
      : error.code === 4090
        ? REJECTION_BY_SLOT_REASON.get(error.reason ?? "")
        : error.code === undefined
          ? undefined
          : REJECTION_BY_CODE.get(error.code)
  return reason ?? "unknown"
}

/**
 * Classify the reply to a write Hermes already accepted. A reply naming no
 * admission says nothing about the turn: Hermes may well be running it, so the
 * acknowledgement is lost rather than an outage the caller may report as one.
 */
function submittedOutcome(result: unknown): HermesSubmitOutcome {
  const admissionId = isRecord(result)
    ? stableNativeId(result.admission_id)
    : undefined
  const status = isRecord(result) ? result.status : undefined
  if (admissionId && (status === "queued" || status === "started"))
    return { acknowledgement: "accepted", admissionId }
  return { acknowledgement: "uncertain" }
}

function completionOutcome(
  execution: Extract<HermesSlashExecution, { kind: "completion" }>
): HermesSubmitOutcome {
  return {
    acknowledgement: "accepted",
    // A synchronous command answered in band, so no native turn was queued;
    // the caller finishes the run from `completion`.
    completion: {
      output: execution.output,
      ...(execution.composerPrefill === undefined
        ? {}
        : { composerPrefill: execution.composerPrefill }),
    },
  }
}

type HistoryEntry = ReturnType<typeof projectHermesHistory>[number]

/** The text a message shows in the transcript. */
function shownText(message: Exclude<HistoryEntry, { role: "activity" }>) {
  return message.content
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n")
}

/**
 * The index of the correction `locator` names: corrections follow their
 * turn's prompt until the next prompt opens another turn.
 */
function correctionIndex(
  history: readonly HistoryEntry[],
  { anchor, text, occurrence }: HermesCorrectionLocator
) {
  const opened = history.findIndex(
    ({ id, role }) => id === anchor && role === "user"
  )
  if (opened < 0) return -1
  let seen = 0
  for (let index = opened + 1; index < history.length; index += 1) {
    const message = history[index]!
    if (message.role !== "user") continue
    if (!message.correction) return -1
    if (shownText(message).trim() === text && seen++ === occurrence)
      return index
  }
  return -1
}

/**
 * The authoritative durable user row a rewind takes back, from it on, with
 * the images that row attached: a Retry resends the turn it replaces, and only
 * history still holds those images. A message is found by its id, which a
 * compaction does not move, and rewound at the live row it is read from now,
 * which a compaction may have rewritten. A missing message, or one no live row
 * carries, is a conflict, never a silent append.
 */
function rewindTarget(
  rows: readonly unknown[],
  rewindSourceId: string,
  correction?: HermesCorrectionLocator
): {
  rowId: number
  text: string
  images: HermesImageAttachment[]
  files: readonly string[]
  /** The files as the replaced message's history entry names them. */
  shownFiles: readonly { name: string; contentType?: string }[]
} {
  const rowIds = new Map<string, number>()
  const fileReferences = new Map<string, readonly string[]>()
  const history = projectHermesHistory(
    rows,
    undefined,
    {},
    { rowIds, fileReferences }
  )
  const named = history.findIndex(
    ({ id, role }) => id === rewindSourceId && role === "user"
  )
  const targetIndex =
    named < 0 && correction ? correctionIndex(history, correction) : named
  const target = targetIndex < 0 ? undefined : history[targetIndex]
  if (target?.role !== "user") throw new HermesTurnRewindConflictError()

  const rowId = rowIds.get(target.id)
  if (rowId === undefined) throw new HermesTurnRewindConflictError()

  const images = target.content.flatMap((part) => {
    const id =
      part.type === "data" && isRecord(part.data) ? part.data.id : undefined
    const image =
      typeof id === "string" ? publishedArtifact(rows, id) : undefined
    const mime =
      image && hermesAttachedImageArtifact(image.reference)?.descriptor.mimeType
    return image && mime ? [{ path: image.reference, mime }] : []
  })

  // A Retry hands back the turn it replaces, as Hermes' own client does: the
  // text the transcript shows, which Hermes re-expands where a skill made it.
  return {
    rowId,
    text: shownText(target),
    images,
    files: fileReferences.get(target.id) ?? [],
    shownFiles: (target.attachments ?? []).map(({ name, contentType }) => ({
      name,
      ...(contentType ? { contentType } : {}),
    })),
  }
}

/**
 * What a resend re-sent from the message it replaces, in the order the new
 * message stores it, named as its history will show it: each image as the
 * Artifact its committed copy replays as (the staged one where the copy
 * cannot be known), then each file as the message's attachment.
 */
function resentAttachments(
  images: readonly HermesRestagedImage[],
  files: readonly { name: string; contentType?: string }[]
): ServerResentAttachment[] {
  return [
    ...images.flatMap(({ image, committed }): ServerResentAttachment[] => {
      const artifact = hermesAttachedImageArtifact(committed ?? image.path)
      if (!artifact) return []
      const { id, filename, mimeType } = artifact.descriptor
      return [
        {
          type: "image",
          artifactId: id,
          filename,
          ...(mimeType ? { mimeType } : {}),
        },
      ]
    }),
    ...files.map((file): ServerResentAttachment => ({ type: "file", ...file })),
  ]
}

export class HermesNativeRuntime
  implements HermesTurnNative, HermesQueueNative
{
  readonly #transport: HermesRpcTransport
  readonly #attachments: HermesNativeAttachments
  readonly #interactions: HermesNativeInteractions
  readonly #history: (scope: HermesTurnScope) => Promise<readonly unknown[]>
  readonly #images: HermesNativeOptions["images"]
  readonly #restage: HermesNativeOptions["restage"]
  readonly #compacted: HermesNativeOptions["compacted"]
  readonly #log: HermesLog | undefined
  readonly #retry: HermesRetrySchedule
  readonly #conceal: ((event: unknown) => unknown) | undefined

  constructor(options: HermesNativeOptions) {
    this.#transport = options.transport
    this.#attachments = options.attachments
    this.#interactions = options.interactions
    this.#history = options.history
    this.#images = options.images
    this.#restage = options.restage
    this.#compacted = options.compacted
    this.#log = options.log
    this.#retry = options.retry ?? DEFAULT_RETRY_SCHEDULE
    this.#conceal = options.conceal
  }

  resume(scope: HermesTurnScope) {
    return this.#attachments.ensure(scope)
  }

  /**
   * Counts the admission's responses as history numbers them. The last one
   * is still open while a call of it waits for its result, as a question's
   * does: a run joining the turn there continues it rather than the next.
   */
  async storedResponses(scope: HermesTurnScope, identity: string) {
    const base = `${hermesAdmissionMessageId(identity)}-`
    const responses = projectHermesHistory(await this.#history(scope)).filter(
      (message): message is SessionMessage =>
        message.role === "assistant" &&
        message.id.startsWith(base) &&
        /^\d+$/u.test(message.id.slice(base.length))
    )
    const open = responses
      .at(-1)
      ?.content.some(
        (part) => part.type === "tool-call" && part.result === undefined
      )
    return Math.max(0, responses.length - (open ? 1 : 0))
  }

  async subscribe(scope: HermesTurnScope, observer: AttachmentObserver) {
    try {
      // The registry owns the single native subscription and routes frames by
      // Session; a Session it cannot bind has nothing to observe.
      return await this.#attachments.subscribe(scope, observer)
    } catch (error) {
      throwUnavailable(error)
    }
  }

  async cursor(scope: HermesTurnScope) {
    // A cursor past Hermes' watermark asks only where its ring is now: Hermes
    // answers it with no retained event (and as truncated), so this reply
    // needs no enlarged bound.
    const recovery = await this.#since(
      scope,
      Number.MAX_SAFE_INTEGER,
      this.#attachments.numbers(scope)?.replayEpoch
    )
    return { epoch: recovery.epoch, latestSeq: recovery.lastSeen }
  }

  async replay(
    scope: HermesTurnScope,
    after: number,
    epoch?: string
  ): Promise<HermesRecovery> {
    // Hermes refuses `session.events.since` unless the cursor is an integer;
    // an unusable cursor is a caller fault, never a native read.
    if (!Number.isSafeInteger(after) || after < 0)
      throw new HermesUnavailableError()
    const recovery = await this.#since(
      scope,
      after,
      epoch ?? this.#attachments.numbers(scope)?.replayEpoch,
      MAX_REPLAY_RESPONSE_BYTES
    )
    const conceal = this.#conceal
    return conceal
      ? { ...recovery, events: recovery.events.map((event) => conceal(event)) }
      : recovery
  }

  async submit(
    prompt: HermesSubmitPrompt,
    signal?: AbortSignal
  ): Promise<HermesSubmitOutcome> {
    const { scope } = prompt
    // A re-send repeats the refused write and nothing else: the command that
    // produced this text, if any, already ran, and so did the rewind before
    // it; its params are re-sent unchanged rather than derived again.
    if (prompt.refused)
      return this.#submitPrompt(scope, prompt.refused.params, signal)
    const submission =
      prompt.submissionId === undefined
        ? {}
        : { submission_id: prompt.submissionId }
    let invocation: Awaited<ReturnType<typeof nativeSlashInvocation>>
    if (prompt.text.startsWith("/")) {
      try {
        invocation = await nativeSlashInvocation(
          this.#transport,
          sessionParams(scope),
          prompt.text
        )
      } catch (error) {
        // A read-only catalog lookup: Hermes never saw the user's text.
        throwUnavailable(error)
      }
      if (invocation && prompt.hasAttachments)
        return {
          acknowledgement: "rejected",
          reason: "command-with-attachments",
        }
    }

    if (prompt.waits && invocation?.builtIn)
      return { acknowledgement: "rejected", reason: "busy" }

    // Hermes' own `/branch` (alias `/fork`) runs in the slash worker, whose
    // handler ends this Session and switches only the worker to the branch;
    // the fork runs here instead, as the fork action runs it. Only an alias
    // the catalog resolves is caught, not a user's own quick command.
    if (invocation?.name.toLowerCase() === BRANCH_COMMAND)
      return this.#branch(scope, invocation.args)
    // `slash.exec` refuses `/compress` (alias `/compact`): Hermes' own clients
    // compact through the fenced write, its argument as the focus.
    if (invocation?.name.toLowerCase() === COMPRESS_COMMAND)
      return this.#compress(scope, invocation.args)
    // `slash.exec` refuses `/reload` too: Hermes' own clients reload through
    // the Session's `skills.reload` and `reload.mcp`.
    if (invocation?.name.toLowerCase() === RELOAD_COMMAND)
      return this.#reload(scope, invocation.args)

    // A command whose surface Hermes puts elsewhere, such as the terminal,
    // never runs from here.
    if (invocation?.disposition === "dropped")
      return { acknowledgement: "rejected", reason: "command-unsupported" }

    if (invocation) {
      let execution: HermesSlashExecution
      try {
        execution = await executeSlashCommand(
          this.#transport,
          scope,
          invocation.name,
          invocation.args,
          signal
        )
      } catch (error) {
        // One label for the command itself: `slash.exec` and its
        // `command.dispatch` fallback. Its expansion is an ordinary submit.
        return this.#writeOutcome("slash.command", scope, error)
      }
      return execution.kind === "expanded"
        ? this.#submitPrompt(
            scope,
            { ...submission, text: execution.text },
            signal
          )
        : completionOutcome(execution)
    }

    let text = prompt.text
    let images = prompt.hasAttachments ? (this.#images?.take(scope) ?? []) : []
    let resent: readonly ServerResentAttachment[] = []
    if (prompt.rewindSourceId !== undefined) {
      let target: ReturnType<typeof rewindTarget>
      try {
        target = rewindTarget(
          await this.#history(scope),
          prompt.rewindSourceId,
          prompt.rewindCorrection
        )
      } catch (error) {
        if (error instanceof HermesTurnRewindConflictError) throw error
        throwUnavailable(error)
      }
      // A Retry names no text of its own and sends again the turn it
      // replaces, with its images and files, unless it stages its own.
      text ||= target.text
      if (!prompt.hasAttachments) {
        // Everything the resend carries is ready before the rewind takes the
        // turn back, so a resend that cannot carry it destroys nothing.
        // Hermes takes a prompt's images only from its image cache, while
        // the row names the copy it committed at admission
        // (`gateway/session_ingress_media.py` `admit_attachments`): each is
        // staged again. A file's `@file:` line is Hermes' own reference to
        // the copy `file.attach` keeps, appended as a first send appends it.
        const restaged = await this.#restaged(scope, target.images)
        images = restaged.map(({ image }) => image)
        text = [text.trim(), ...target.files].filter(Boolean).join("\n")
        resent = resentAttachments(restaged, target.shownFiles)
      }
      const refused = await this.#rewind(scope, prompt.rewindSourceId, target)
      if (refused) return refused
    }
    const outcome = await this.#submitPrompt(
      scope,
      {
        ...submission,
        text,
        ...(images.length > 0 ? { attachments: images } : {}),
        ...(prompt.hidden ? { display_kind: "hidden" } : {}),
      },
      signal
    )
    return outcome.acknowledgement === "accepted" && resent.length > 0
      ? { ...outcome, resent }
      : outcome
  }

  /** `images` staged again for a resend, or nothing written at all. */
  async #restaged(
    scope: HermesTurnScope,
    images: readonly HermesImageAttachment[]
  ): Promise<readonly HermesRestagedImage[]> {
    if (images.length === 0) return []
    if (!this.#restage) throw new HermesUnavailableError()
    try {
      return await this.#restage(scope, images)
    } catch (error) {
      throwUnavailable(error)
    }
  }

  /**
   * Takes the Session back to before `target`, fenced on its numbers: the
   * first of an Edit's or a Retry's two writes. Answers the outcome that ends
   * the submit when Hermes did not take it, sending nothing after it; a row
   * Hermes no longer holds where history placed it, or a Session that moved
   * since, is the rewind conflict.
   */
  async #rewind(
    scope: HermesTurnScope,
    rewindSourceId: string,
    target: { rowId: number }
  ): Promise<HermesSubmitOutcome | undefined> {
    // A rewind is the one write that destroys durable rows, so the row it
    // takes back from is reported exactly as Hermes receives it. The prompt
    // replacing those rows is never logged.
    this.#log?.warn(
      {
        sessionId: scope.providerSessionId,
        rewindSourceId,
        target_message_id: target.rowId,
      },
      "hermes.rewind"
    )
    try {
      await this.mutate(scope, "rewind", { target_message_id: target.rowId })
      return undefined
    } catch (error) {
      if (
        error instanceof HermesRpcRejectedError &&
        (isFenceRefusal(error) ||
          (error.code === GATEWAY_REFUSAL && error.reason === "invalid_params"))
      ) {
        this.#logRejection("session.mutate", error)
        const detail = publicDetail(error.nativeMessage)
        return {
          acknowledgement: "rejected",
          reason: "rewind-conflict",
          ...(detail === undefined ? {} : { detail }),
        }
      }
      // A refused rewind ran nothing, so it carries no `refused` write: a
      // rebound Session runs the whole Edit again.
      return this.#writeOutcome("session.mutate", scope, error)
    }
  }

  /**
   * One fenced `session.mutate` of the Session, presenting the revision and
   * execution generation its binding holds, which Hermes' receipt or refusal
   * then moves. `retry` sends a write Hermes refused for a stale fence once
   * more, on the numbers the refusal carried; only a write whose repeat
   * re-applies the same value may set it. A binding Hermes refused is dropped,
   * so the caller's next call resumes the Session first.
   */
  async mutate(
    scope: HermesAttachmentScope,
    operation: string,
    payload: Readonly<Record<string, unknown>>,
    options: { retry?: boolean } = {}
  ): Promise<Readonly<Record<string, unknown>>> {
    for (let attempt = 0; ; attempt += 1) {
      await this.#attachments.ensure(scope)
      const numbers = this.#attachments.numbers(scope)
      // Nothing to fence on, so nothing is written.
      if (!numbers) throw new HermesUnavailableError()
      let receipt: unknown
      try {
        receipt = await this.#transport.request("session.mutate", {
          request_id: randomUUID(),
          expected_revision: numbers.revision,
          expected_generation: numbers.executionGeneration,
          operation,
          payload,
          ...sessionParams(scope),
        })
      } catch (error) {
        if (error instanceof HermesRpcRejectedError && isFenceRefusal(error)) {
          this.#attachments.updateNumbers(scope, error.data)
          if (options.retry && attempt === 0) continue
        }
        // A turn Hermes lost pauses the Session's writes until it is
        // acknowledged, which the fresh resume this asks for does; nothing
        // was written, so the write goes once more.
        if (
          error instanceof HermesRpcRejectedError &&
          error.reason === "unknown_execution"
        ) {
          this.#attachments.invalidate(scope)
          if (attempt === 0) continue
        }
        if (bindingRefused(error)) this.#attachments.invalidate(scope)
        throw error
      }
      // Hermes answered for a write it took: an answer it could not have
      // meant leaves the write's result unknown.
      if (!isRecord(receipt)) throw new HermesRpcUncertainError()
      this.#attachments.updateNumbers(scope, receipt)
      return receipt
    }
  }

  /**
   * A typed `/compress`: the Session's conversation compacted by its fenced
   * write, answered in band with what the receipt says it did. A stale fence
   * applied nothing, so the write is sent once more on the numbers Hermes
   * named; the compaction's rows come with the next history read.
   */
  async #compress(
    scope: HermesTurnScope,
    focus: string
  ): Promise<HermesSubmitOutcome> {
    let receipt: Readonly<Record<string, unknown>>
    try {
      receipt = await this.mutate(scope, "compress", focus ? { focus } : {}, {
        retry: true,
      })
    } catch (error) {
      return this.#writeOutcome("session.mutate", scope, error)
    }
    if (compactedBy(receipt)) this.#compacted?.(scope)
    return {
      acknowledgement: "accepted",
      completion: { output: compressionSummary(receipt) },
    }
  }

  /**
   * A typed `/reload skills` or `/reload mcp`, answered in band with Hermes'
   * own words. `/reload mcp` reconciles every chat of the profile, so Hermes
   * runs it only once confirmed; the answer to an unconfirmed one says how.
   * A bare `/reload` re-reads the terminal's `.env`, which is not run here.
   */
  async #reload(
    scope: HermesTurnScope,
    args: string
  ): Promise<HermesSubmitOutcome> {
    const [target, confirmation] = args.toLowerCase().split(/\s+/u)
    if (target !== "skills" && target !== "mcp")
      return {
        acknowledgement: "rejected",
        reason: "command-unsupported",
        detail: "Use /reload skills or /reload mcp.",
      }
    const method = target === "skills" ? "skills.reload" : "reload.mcp"
    let result: unknown
    try {
      result = await this.#transport.request(method, {
        ...(target === "mcp" && RELOAD_MCP_CONFIRMATIONS.has(confirmation ?? "")
          ? { confirm: true }
          : {}),
        ...sessionParams(scope),
      })
    } catch (error) {
      return this.#writeOutcome(method, scope, error)
    }
    const answer = isRecord(result) ? result : {}
    const said = [answer.output, answer.message].find(
      (text): text is string => typeof text === "string" && !!text.trim()
    )
    const output =
      answer.status === "confirm_required"
        ? `${said ?? "Reloading MCP servers needs confirmation."}\nSend /reload mcp now to confirm.`
        : (said ??
          (target === "skills" ? "Reloaded skills." : "Reloaded MCP servers."))
    return { acknowledgement: "accepted", completion: { output } }
  }

  /**
   * A typed `/branch`: the Session forked, answered in band like any command
   * that completes, naming the new Session. A fork Hermes may have stored
   * without saying so is uncertain, a binding it refused makes the run rebind
   * and send it once more, and a fork it refused for a stale fence is not
   * sent again.
   */
  async #branch(
    scope: HermesTurnScope,
    name: string
  ): Promise<HermesSubmitOutcome> {
    let branch: HermesBranch
    try {
      branch = await branchSession(
        this.#transport,
        (operation, payload) => this.mutate(scope, operation, payload),
        scope.agentId,
        {
          ...(name ? { name } : {}),
          ...(this.#log ? { log: this.#log } : {}),
        }
      )
    } catch (error) {
      if (error instanceof HermesForkUncertainError)
        return { acknowledgement: "uncertain" }
      if (error instanceof HermesForkConflictError)
        return { acknowledgement: "rejected", reason: "unknown" }
      if (error instanceof HermesForkRefusedError)
        return {
          acknowledgement: "rejected",
          reason: "invalid",
          ...(error.detail === undefined ? {} : { detail: error.detail }),
        }
      if (bindingRefused(error))
        return { acknowledgement: "rejected", reason: "session-gone" }
      throwUnavailable(error)
    }
    const named = branch.title
      ? `"${branch.title}" (${branch.storedSessionId})`
      : branch.storedSessionId
    return {
      acknowledgement: "accepted",
      completion: { output: `Forked this Session into ${named}.` },
    }
  }

  /**
   * The one `prompt.submit` write, under a fresh submission id. A transient
   * refusal changed nothing, so the same write is repeated until Hermes
   * settles. A refusal reports the params it carried, its submission id
   * included, so the single re-send after a refused binding repeats that
   * write against the rebound Session instead of running the command path or
   * the rewind a second time.
   */
  async #submitPrompt(
    scope: HermesTurnScope,
    params: Readonly<Record<string, unknown>>,
    signal?: AbortSignal
  ): Promise<HermesSubmitOutcome> {
    const write = { submission_id: randomUUID(), ...params }
    let result: unknown
    try {
      result = await retryTransient(
        () =>
          this.#transport.request(
            "prompt.submit",
            { ...write, ...sessionParams(scope) },
            { signal }
          ),
        this.#retry
      )
    } catch (error) {
      const outcome = this.#writeOutcome("prompt.submit", scope, error)
      if (outcome.acknowledgement !== "rejected") return outcome
      return { ...outcome, refused: { params: write } }
    }
    this.#attachments.updateNumbers(scope, result)
    return submittedOutcome(result)
  }

  /**
   * The Session's execution generation a Stop or a steer presents: the one
   * the run saw its turn run in, else the latest its binding knows. Nothing
   * is written without one.
   */
  #generation(scope: HermesTurnScope, executionGeneration?: number) {
    const generation =
      executionGeneration ??
      this.#attachments.numbers(scope)?.executionGeneration
    if (generation === undefined) throw new HermesUnavailableError()
    return generation
  }

  async interrupt(
    scope: HermesTurnScope,
    executionGeneration?: number
  ): Promise<HermesInterrupt> {
    const generation = this.#generation(scope, executionGeneration)
    try {
      const receipt = await this.#transport.request("session.interrupt", {
        execution_generation: generation,
        ...sessionParams(scope),
      })
      this.#attachments.updateNumbers(scope, receipt)
    } catch (error) {
      if (error instanceof HermesRpcRejectedError) {
        this.#logRejection("session.interrupt", error)
        // Hermes stating it holds no such Session is an authoritative answer
        // that nothing remains to stop, not an uncertain mutation.
        if (isSessionGone(error)) {
          this.#attachments.invalidate(scope)
          return "gone"
        }
        // Hermes runs another execution than the one named: this Stop
        // changed nothing, and the caller reads how the Session stands.
        if (isFenceRefusal(error)) {
          this.#attachments.updateNumbers(scope, error.data)
          return "stale"
        }
        if (isUnattached(error)) this.#attachments.invalidate(scope)
        throw new HermesUnavailableError()
      }
      if (error instanceof HermesRpcUncertainError) throw error
      throwUnavailable(error)
    }
    return "interrupted"
  }

  /**
   * Hermes' own Stop of one prompt (`prompt.cancel`,
   * `gateway/session_controls.py` `cancel`): a queued admission is retired,
   * and its completion published as `cancelled`; one the drain claimed, or
   * one running, is interrupted in the same call under the generation it runs
   * in, so a Stop sent before the turn's first frame never names an older
   * execution. An admission already over answers its own outcome: a Stop
   * that changed nothing is stale.
   */
  async cancel(
    scope: HermesTurnScope,
    admissionId: string
  ): Promise<HermesInterrupt> {
    let receipt: unknown
    try {
      receipt = await this.#transport.request("prompt.cancel", {
        admission_id: admissionId,
        ...sessionParams(scope),
      })
    } catch (error) {
      if (error instanceof HermesRpcRejectedError) {
        this.#logRejection("prompt.cancel", error)
        if (isSessionGone(error)) {
          this.#attachments.invalidate(scope)
          return "gone"
        }
        if (isFenceRefusal(error)) return "stale"
        if (isUnattached(error)) this.#attachments.invalidate(scope)
        throw new HermesUnavailableError()
      }
      if (error instanceof HermesRpcUncertainError) throw error
      throwUnavailable(error)
    }
    const status = isRecord(receipt) ? receipt.status : undefined
    const outcome = isRecord(receipt) ? receipt.outcome : undefined
    return status === "terminal" &&
      outcome !== "cancelled" &&
      outcome !== "interrupted"
      ? "stale"
      : "interrupted"
  }

  async withdraw(scope: HermesTurnScope, admissionIds: readonly string[]) {
    await this.#queueWrite("prompt.cancel", scope, {
      admission_ids: admissionIds,
    })
  }

  async steerQueued(scope: HermesTurnScope, admissionId: string) {
    try {
      await this.#queueWrite("prompt.steer_queued", scope, {
        admission_id: admissionId,
      })
    } catch (error) {
      // Hermes refuses one that began, and one the running turn cannot take:
      // either way the prompt stays as it was.
      if (error instanceof HermesRpcRejectedError)
        throw new ServerTurnSteerUnavailableError()
      throw error
    }
  }

  async receipt(
    scope: HermesTurnScope,
    admissionId: string
  ): Promise<HermesReceipt | undefined> {
    let receipt: unknown
    try {
      receipt = await this.#queueWrite("prompt.receipt", scope, {
        admission_id: admissionId,
      })
    } catch (error) {
      if (
        error instanceof HermesRpcRejectedError &&
        (isSessionGone(error) || error.reason === "not_found")
      )
        return undefined
      throw error
    }
    if (!isRecord(receipt) || typeof receipt.status !== "string")
      throw new HermesUnavailableError()
    return {
      status: receipt.status,
      ...(typeof receipt.outcome === "string"
        ? { outcome: receipt.outcome }
        : {}),
    }
  }

  /** One call about the Session's queued admissions; a refusal is rethrown. */
  async #queueWrite(
    method: string,
    scope: HermesTurnScope,
    params: Readonly<Record<string, unknown>>
  ) {
    try {
      await this.#attachments.ensure(scope)
      return await this.#transport.request(method, {
        ...params,
        ...sessionParams(scope),
      })
    } catch (error) {
      if (error instanceof HermesRpcRejectedError) {
        this.#logRejection(method, error)
        throw error
      }
      throwUnavailable(error)
    }
  }

  async childTranscript(
    scope: HermesTurnScope,
    subagentId: string,
    cursor?: string
  ): Promise<HermesChildTranscriptPage> {
    let payload: unknown
    try {
      // Hermes reads a child through its parent, which this socket must hold.
      await this.#attachments.ensure(scope)
      payload = await this.#transport.request(
        "session.transcript",
        {
          subagent_id: subagentId,
          ...(cursor === undefined ? {} : { cursor }),
          ...sessionParams(scope),
        },
        { maxResponseBytes: MAX_TRANSCRIPT_RESPONSE_BYTES }
      )
    } catch (error) {
      throwUnavailable(error)
    }
    if (!isRecord(payload) || !Array.isArray(payload.rows))
      throw new HermesUnavailableError()
    // A child Hermes does not find answers no rows and no cursor.
    const next = nativeId(payload.next_cursor, MAX_TRANSCRIPT_CURSOR_LENGTH)
    return {
      rows: payload.rows.filter(isRecord),
      ...(next === undefined ? {} : { cursor: next }),
    }
  }

  async interruptChild(scope: HermesTurnScope, subagentId: string) {
    try {
      // Hermes answers `found: false` for a child already gone: nothing is
      // left to stop.
      await this.#transport.request("subagent.interrupt", {
        subagent_id: subagentId,
        ...sessionParams(scope),
      })
    } catch (error) {
      if (error instanceof HermesRpcRejectedError) {
        this.#logRejection("subagent.interrupt", error)
        throw new HermesUnavailableError({ cause: error })
      }
      if (error instanceof HermesRpcUncertainError) throw error
      throwUnavailable(error)
    }
  }

  async redirect(
    scope: HermesTurnScope,
    text: string,
    executionGeneration?: number
  ): Promise<HermesRedirect> {
    const generation = this.#generation(scope, executionGeneration)
    let payload: unknown
    try {
      payload = await this.#transport.request("session.redirect", {
        execution_generation: generation,
        text,
        ...sessionParams(scope),
      })
    } catch (error) {
      if (error instanceof HermesRpcUncertainError)
        throw new ServerTurnSteerUncertainError()
      if (error instanceof HermesRpcRejectedError) {
        this.#logRejection("session.redirect", error)
        if (bindingRefused(error)) this.#attachments.invalidate(scope)
        if (isFenceRefusal(error)) {
          this.#attachments.updateNumbers(scope, error.data)
          return { status: "undelivered" }
        }
        throw new HermesUnavailableError()
      }
      throwUnavailable(error)
    }
    this.#attachments.updateNumbers(scope, payload)
    const status = isRecord(payload) ? payload.status : undefined
    if (status === "rejected")
      return {
        status:
          isRecord(payload) && payload.delivered === false
            ? "undelivered"
            : "rejected",
      }
    if (status !== "redirected" && status !== "queued")
      throw new HermesUnavailableError()
    return { status }
  }

  async status(scope: HermesTurnScope): Promise<HermesNativeStatus> {
    let payload: unknown
    try {
      // Hermes lists the Sessions of the profile a call names.
      payload = await this.#transport.request("session.active_list", {
        profile: scope.agentId,
      })
    } catch (error) {
      throwUnavailable(error)
    }
    if (!isRecord(payload) || !Array.isArray(payload.sessions))
      throw new HermesUnavailableError()
    const session = payload.sessions.find(
      (value) =>
        isRecord(value) && trimmedText(value.id) === scope.providerSessionId
    )
    // Hermes lists every Session it runs. An absent row is its own state: it
    // is never evidence that the Session is idle and submit-ready.
    if (!isRecord(session)) return "absent"
    const status = session.status
    if (
      status === "starting" ||
      status === "working" ||
      status === "waiting" ||
      status === "idle"
    )
      return status
    throw new HermesUnavailableError()
  }

  async processes(scope: HermesTurnScope): Promise<readonly HermesProcess[]> {
    let payload: unknown
    try {
      payload = await this.#transport.request(
        "process.list",
        sessionParams(scope)
      )
    } catch (error) {
      throwUnavailable(error)
    }
    if (!isRecord(payload) || !Array.isArray(payload.processes))
      throw new HermesUnavailableError()
    return payload.processes.flatMap((row): HermesProcess[] => {
      const processId = isRecord(row)
        ? nativeId(row.session_id, 256)
        : undefined
      if (!isRecord(row) || !processId) return []
      const exitCode = row.exit_code
      // A tail as long as Hermes gives may begin inside a line its cut
      // split, which is dropped, and one with no line break is none.
      const tail =
        typeof row.output_tail === "string"
          ? outputTail(row.output_tail, PROCESS_OUTPUT_TAIL - 1)
          : undefined
      return [
        {
          processId,
          exited: row.status === "exited",
          ...(Number.isSafeInteger(exitCode)
            ? { exitCode: exitCode as number }
            : {}),
          ...(tail === undefined ? {} : { output: tail }),
        },
      ]
    })
  }

  async killProcess(scope: HermesTurnScope, processId: string) {
    let payload: unknown
    try {
      payload = await this.#transport.request("process.kill", {
        process_id: processId,
        ...sessionParams(scope),
      })
    } catch (error) {
      // A process the Session no longer holds has nothing left to stop.
      if (
        error instanceof HermesRpcRejectedError &&
        error.code === PROCESS_NOT_FOUND
      )
        return
      if (error instanceof HermesRpcRejectedError) {
        this.#logRejection("process.kill", error)
        throw new HermesUnavailableError({ cause: error })
      }
      if (error instanceof HermesRpcUncertainError) throw error
      throwUnavailable(error)
    }
    // Hermes answers a kill it could not make with `status: "error"`.
    if (isRecord(payload) && payload.status === "error")
      throw new HermesUnavailableError()
  }

  retain(scope: HermesTurnScope, reason: string) {
    return this.#attachments.retain(scope, reason)
  }

  inspectExecution(scope: HermesTurnScope & { turnId: string }) {
    return this.#interactions.resume(scope)
  }

  /**
   * Interactions own the native prompts and the retainer that keeps a
   * Session with a pending prompt addressable, so a run only asks to be told
   * when one is raised on its Session.
   */
  subscribePendingRequests(
    scope: HermesTurnScope,
    listener: (request: PendingRequest) => void,
    held?: () => void
  ) {
    return this.#interactions.subscribePendingRequests(scope, listener, held)
  }

  respondInteractions(
    scope: HermesTurnScope & { turnId: string },
    replies: readonly RequestReply[]
  ) {
    return this.#interactions.answer(scope, replies)
  }

  answering(scope: HermesTurnScope) {
    return this.#interactions.answering(scope)
  }

  /**
   * Classify a failure of a dispatched write. A JSON-RPC error frame is an
   * authoritative rejection with a public reason and Hermes' own words; a
   * transient refusal that outlasted its retries ran nothing, so it is an
   * outage; a lost acknowledgement is uncertain, exactly like a reply that
   * names no admission (`submittedOutcome`); anything else means nothing
   * usable came back.
   */
  #writeOutcome(
    method: string,
    scope: HermesTurnScope,
    error: unknown
  ): HermesSubmitOutcome {
    if (error instanceof HermesRpcRejectedError) {
      this.#logRejection(method, error)
      if (isTransientRejection(error))
        throw new HermesUnavailableError({ cause: error })
      const reason = rejectionReason(error)
      if (reason === "session-gone") this.#attachments.invalidate(scope)
      const detail = publicDetail(error.nativeMessage)
      return {
        acknowledgement: "rejected",
        reason,
        ...(detail === undefined ? {} : { detail }),
      }
    }
    if (error instanceof HermesRpcUncertainError)
      return { acknowledgement: "uncertain" }
    throwUnavailable(error)
  }

  /**
   * The native code and reason are the diagnosable part; the native message
   * reaches only a public failure, and only redaction-checked.
   */
  #logRejection(method: string, error: HermesRpcRejectedError) {
    this.#log?.warn(
      {
        method,
        ...(error.code === undefined ? {} : { code: error.code }),
        ...(error.reason === undefined ? {} : { reason: error.reason }),
      },
      "hermes.native.rejected"
    )
  }

  /**
   * One `session.events.since` page of the Session: the frames past
   * `lastSequence` in `epoch`. Hermes answers a cursor it cannot continue, in
   * another epoch, past its watermark or behind what its ring still holds,
   * with no frame and as truncated.
   */
  async #since(
    scope: HermesAttachmentScope,
    lastSequence: number,
    epoch: string | undefined,
    maxResponseBytes?: number
  ): Promise<HermesRecovery> {
    let payload: unknown
    try {
      payload = await this.#transport.request(
        "session.events.since",
        {
          last_sequence: lastSequence,
          ...(epoch === undefined ? {} : { replay_epoch: epoch }),
          ...sessionParams(scope),
        },
        maxResponseBytes === undefined ? undefined : { maxResponseBytes }
      )
    } catch (error) {
      throwUnavailable(error)
    }
    if (!isRecord(payload) || !Array.isArray(payload.events))
      throw new HermesUnavailableError()
    const replayEpoch = trimmedText(payload.replay_epoch ?? payload.epoch)
    const latestSeq = payload.latest_seq ?? payload.last_sequence
    if (
      !replayEpoch ||
      typeof latestSeq !== "number" ||
      !Number.isSafeInteger(latestSeq) ||
      latestSeq < 0 ||
      (payload.truncated !== undefined &&
        typeof payload.truncated !== "boolean")
    )
      throw new HermesUnavailableError()
    return {
      epoch: replayEpoch,
      lastSeen: latestSeq,
      truncated: payload.truncated === true,
      events: payload.events,
    }
  }
}
