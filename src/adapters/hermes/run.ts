/**
 * The Hermes run engine.
 *
 * This shell owns the public run surface (start, recover, discover, the handle
 * it returns) and the projection of native frames into turn events. Everything
 * a frame may then decide lives beside it: `run-attach` binds a run to a live
 * Session and keeps its frames contiguous, `run-settlement` decides when and how
 * a run ends, `run-failures` holds every public failure, `run-frames` reads
 * native frames and `event-queue` bounds what the run publishes.
 */
import { z } from "zod"

import { defaultClock, type Clock, type Logger } from "../../../lifecycle"
import { createLink, retryBudget, type LinkOptions } from "../../core/link"
import { RETRY_BUDGET } from "../../core/limits"
import {
  CompactionStatus,
  isChildTurnEvent,
  isRepliesTurn,
  PendingRequestKind,
  StopReason,
  TurnEventKind,
  TurnInputSchema,
  type PendingRequest,
  type RequestReply,
  type TerminalTurnEvent,
  type TurnEvent,
} from "../../core/events"
import {
  ServerTurnConflictError,
  type RecoveryRequest,
  type ServerAttachmentStage,
  type ServerTurnHandle,
  type ServerTurnListener,
} from "../../core/runtime"
import { stagedHermesImages } from "./content"
import { isBlankText } from "../../core/member"
import { storageReceipt } from "../../core/storage-receipt"
import {
  HermesSessionGoneError,
  type AttachmentSignal,
} from "./attachment-registry"
import { projectTodos, TODO_STATUS_ALIASES, type Todo } from "../todos"
import type { McpToolNames } from "../../mcp-apps/tool-names"
import {
  hermesToolDiffs,
  hermesToolKind,
  hermesToolLocations,
  projectHermesToolCall,
  projectHermesToolOutcome,
} from "./tool-data"
import {
  hermesAdmissionMessageId,
  hermesCompactionId,
  isInterruptNotice,
} from "./history"
import type { HermesPublishedArtifacts } from "./published-artifacts"
import type { HermesChildSessions } from "./child-sessions"
import {
  abandonChildren,
  acceptSubagent,
  childrenAtWork,
  completedChild,
  concludeChildren,
  followsChildren,
  releaseChildren,
  restateChildren,
  spawned,
  stopChild,
  SUBAGENT_EVENTS,
} from "./run-children"
import type { HermesMediaOptions } from "./media-artifacts"
import { boundedNativeBytes, publicReason, sessionKey } from "./native"
import { startedTurnQueue } from "./event-queue"
import { adoptAdmission, attachTurn, scheduleCatchUp } from "./run-attach"
import {
  assertTurnSize,
  HermesTurnRewindConflictError,
  nativeFailure,
  providerUnavailable,
  REFUSAL_FAILURES,
  TURN_FAILED_LOG,
  TURN_FAILURES,
  withDetail,
  type DetachedTurnFailure,
  type TurnFailure,
} from "./run-failures"
import {
  backgroundProcessId,
  boundedText,
  bufferNativeEvent,
  durationMs,
  nativeEvent,
  nativeEventSessionId,
  payloadOf,
  stableNativeId,
  statusNotice,
  terminalText,
  tokenUsage,
  usageCost,
  type HermesNativeEvent,
} from "./run-frames"
import {
  observeSettling,
  reconcileNativeError,
  settleFrom,
  settleStale,
  steerTurn,
  stopTurn,
  turnOutcome,
  watchSettling,
} from "./run-settlement"
import {
  createActiveTurn,
  failReset,
  generationState,
  readStatus,
  safelyUnsubscribe,
  type ActiveTurn,
  type HermesTurnScope,
  type ProcessTerminal,
  type TurnEnding,
  type TurnEngineHost,
  type SettlingWatcher,
} from "./run-state"
import { sessionModelChoice } from "./session-model"
import { HermesUnavailableError, type HermesLog } from "./gateway"
import { interactionReason } from "./interactions"
import type { HermesPromptQueue } from "./prompt-queue"
import type {
  HermesCorrectionLocator,
  HermesProcess,
  HermesTurnNative,
  HermesSubmitPrompt,
} from "./run-native"

export {
  HermesTurnPublicError,
  HermesTurnRewindConflictError,
} from "./run-failures"
export type { HermesNativeEvent, HermesRecovery } from "./run-frames"
export type { HermesTurnScope } from "./run-state"

export type HermesTurnHandle = ServerTurnHandle

export type HermesReconnectRequest = RecoveryRequest

/**
 * How long a discovered turn Hermes reports `waiting` has for its open request
 * to be re-delivered before the gateway reports the question lost.
 */
const LOST_INTERACTION_GRACE_MS = 2_000
const MAX_NATIVE_EVENT_BYTES = 4_194_304
const MAX_REWIND_SOURCE_LENGTH = 256
/** The steered corrections a rewind can still find, oldest forgotten first. */
const MAX_REMEMBERED_CORRECTIONS = 256

/**
 * The processes one Session's turns left running the gateway follows; past
 * it the oldest is followed no more, and its terminal ends with no known
 * status.
 */
const MAX_FOLLOWED_PROCESSES = 64

/**
 * How often the processes a Session's terminals run are read while someone
 * holds it: Hermes streams a process's output but sends nothing as it exits,
 * so `process.list` is the only word of an exit. Hermes' own desktop reads
 * it this often for its background process list (`BACKGROUND_POLL_MS`,
 * `apps/desktop/src/app/chat/composer/status-stack/index.tsx`).
 */
export const PROCESS_POLL_MS = 5_000

/**
 * How often a child's transcript is read while it works: Hermes streams no
 * child's messages, and a reader polls its stored transcript instead
 * (`session.transcript`, `tui_gateway/contracts/canonical_stored_reads.py`).
 */
export const CHILD_TRANSCRIPT_READ_MS = 1_500

/** A terminal whose process outlived the turn that started it. */
type OutlivedTerminal = ProcessTerminal & { turnId: string }

/**
 * How a process Hermes lists has ended, or `undefined` while it runs: its
 * exit code where Hermes knows it, and an exit with no known status for one
 * Hermes lists no longer, which it prunes once it ended.
 */
function endOf(
  processes: ReadonlyMap<string, HermesProcess>,
  processId: string
) {
  const listed = processes.get(processId)
  if (!listed) return {}
  if (!listed.exited) return undefined
  return listed.exitCode === undefined ? {} : { exitCode: listed.exitCode }
}

/** One step of the terminal a process runs as, as the gateway carries it. */
function terminalStep(
  { terminalId, toolCallId, command }: ProcessTerminal,
  step: Pick<TerminalTurnEvent, "data" | "output" | "exit"> & {
    restates?: boolean
  }
): TerminalTurnEvent {
  return {
    kind: TurnEventKind.TerminalOutput,
    terminalId,
    toolCallId,
    ...(step.restates && command ? { command } : {}),
    ...(step.data === undefined ? {} : { data: step.data }),
    ...(step.output === undefined ? {} : { output: step.output }),
    ...(step.exit === undefined ? {} : { exit: step.exit }),
  }
}

/** Where a recovery continues a Hermes stream: its epoch and last frame seen. */
const HermesPositionSchema = z.object({
  epoch: z.string(),
  lastSeen: z.number(),
})
type HermesPosition = z.infer<typeof HermesPositionSchema>

/** The opaque token a handle names its position by; only this adapter reads it. */
export const hermesRecoveryToken = {
  mint: (position: HermesPosition) => JSON.stringify(position),
  read: (token: string | undefined) =>
    token === undefined
      ? undefined
      : HermesPositionSchema.parse(JSON.parse(token)),
}

/** How a turn watch sorts its failures, what it rides on, and its log. */
type HermesWatchOptions = Pick<
  LinkOptions,
  "publicError" | "upstream" | "logger"
>

/** The log of a watch built without one. */
const UNLOGGED: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child: () => UNLOGGED,
}

export class HermesTurnEngine {
  /** Hermes' own queue; absent, a prompt sent during a turn is refused. */
  readonly queue?: HermesPromptQueue
  readonly #native: HermesTurnNative
  readonly #log: HermesLog
  readonly #watch: HermesWatchOptions
  /** Bounds the watches that redial at once when their upstream is up again. */
  readonly #watchBudget = retryBudget(RETRY_BUDGET, defaultClock)
  readonly #active = new Map<string, ActiveTurn>()
  /** Each Session's turn listeners, which background children report to. */
  readonly #turnListeners = new Map<string, Set<ServerTurnListener>>()
  /** Each Session's ended turns whose children still work in the background. */
  readonly #backgroundTurns = new Map<string, Set<ActiveTurn>>()
  /**
   * Each Session's terminals whose process outlived the turn that started
   * it, by Hermes' process id, until the process is seen to end. They are
   * kept while nobody holds the Session too, so a later resume reads how
   * each stands.
   */
  readonly #terminals = new Map<string, Map<string, OutlivedTerminal>>()
  /** Each Session's next read of the processes its terminals run. */
  readonly #processPolls = new Map<string, unknown>()
  readonly #processPollMs: number
  readonly #maxFollowedProcesses: number
  readonly #clock: Clock
  /**
   * Each Session's children that outlived their turns and are over since, by
   * `subagent_id`, while someone watches it: Hermes may still report one, to
   * every observer of the Session, and no later turn may take it for its own.
   */
  readonly #pastChildren = new Map<string, Set<string>>()
  readonly #admissions = new Set<string>()
  /**
   * Each correction steered into a turn, by its steer's request id, with the
   * Session it was steered in: Hermes stores the row without naming it, so an
   * Edit or Retry naming the request id finds it through its turn's prompt.
   */
  readonly #corrections = new Map<
    string,
    HermesCorrectionLocator & { readonly key: string }
  >()
  readonly #settling = new Map<string, SettlingWatcher>()
  readonly #host: TurnEngineHost
  readonly #lostInteractionGraceMs: number
  readonly #mcpToolNames?: McpToolNames
  readonly #publishedArtifacts?: HermesPublishedArtifacts
  readonly #childSessions?: HermesChildSessions
  readonly #media: HermesMediaOptions
  readonly #conceals: (scope: HermesTurnScope) => boolean

  constructor(
    native: HermesTurnNative,
    options: {
      log?: HermesLog
      lostInteractionGraceMs?: number
      /** Keyed by profile; a turn reads the names its profile last loaded. */
      mcpToolNames?: McpToolNames
      /** Grants each MEDIA-line artifact before its assistant row persists. */
      publishedArtifacts?: HermesPublishedArtifacts
      /** Keeps each child a turn announced, for a reload to announce again. */
      childSessions?: HermesChildSessions
      /** Whether the media a turn delivers becomes Artifacts; on by default. */
      media?: HermesMediaOptions
      /** Without it, a watch retries every failure and logs nothing. */
      watch?: Partial<HermesWatchOptions>
      /** How often a held Session's processes are read; `PROCESS_POLL_MS`. */
      processPollMs?: number
      /** How many of a Session's processes it follows; `MAX_FOLLOWED_PROCESSES`. */
      maxFollowedProcesses?: number
      /** How often a working child's transcript is read; `CHILD_TRANSCRIPT_READ_MS`. */
      childReadMs?: number
      /** The clock those reads are timed on. */
      clock?: Clock
      /**
       * Whether the turn running on a Session is one no listener may see: an
       * invited Session's setup. None is, by default.
       */
      conceals?: (scope: HermesTurnScope) => boolean
      queue?: HermesPromptQueue
    } = {}
  ) {
    this.#native = native
    if (options.queue) this.queue = options.queue
    this.#conceals = options.conceals ?? (() => false)
    this.#processPollMs = options.processPollMs ?? PROCESS_POLL_MS
    this.#maxFollowedProcesses =
      options.maxFollowedProcesses ?? MAX_FOLLOWED_PROCESSES
    this.#clock = options.clock ?? defaultClock
    this.#mcpToolNames = options.mcpToolNames
    this.#publishedArtifacts = options.publishedArtifacts
    this.#childSessions = options.childSessions
    this.#media = options.media ?? {}
    this.#log = options.log ?? { warn: () => undefined }
    this.#watch = {
      publicError: () => undefined,
      logger: UNLOGGED,
      ...options.watch,
    }
    this.#lostInteractionGraceMs =
      options.lostInteractionGraceMs ?? LOST_INTERACTION_GRACE_MS
    this.#host = {
      native: this.#native,
      log: this.#log,
      clock: this.#clock,
      childReadMs: options.childReadMs ?? CHILD_TRANSCRIPT_READ_MS,
      turns: this.#active,
      settling: this.#settling,
      accept: (active, value, replayed) =>
        this.#accept(active, value, replayed),
      sealGeneration: (active) => this.#sealGeneration(active),
      finish: (active, ending, confirmedIdle) =>
        this.#finish(active, ending, confirmedIdle),
      requireAction: (active, requests) =>
        this.#requireAction(active, requests),
      awaitStop: (active) => this.#awaitStop(active),
      fail: (active, failure) => this.#fail(active, failure),
      detach: (active, failure) => this.#detach(active, failure),
      settle: (active) => this.#settle(active),
      emit: (active, event) => this.#emit(active, event),
      recordChild: (active, report, parent) =>
        this.#childSessions?.record(active.scope, report, parent),
      childEnded: (active) => {
        if (!followsChildren(active)) this.#endBackground(active)
      },
    }
  }

  /**
   * Admits a turn. `signal` is the admission's: once it aborts, a prompt not
   * yet written to Hermes never is, and the start rejects; a prompt already
   * written stands uncertain.
   */
  async start(
    scope: HermesTurnScope,
    candidate: unknown,
    attachments?: ServerAttachmentStage,
    signal?: AbortSignal
  ): Promise<HermesTurnHandle> {
    const input = TurnInputSchema.parse(candidate)
    const replies = isRepliesTurn(input) ? input.replies : undefined
    const prompt = isRepliesTurn(input) ? undefined : input
    // Staged files arrive appended to the prompt as text; staged images ride
    // on the send itself, so a turn of images alone has no text.
    const rewindSourceId = prompt?.rewindSourceId
    // A rewind with no text of its own, however padded, is a Retry.
    const text =
      rewindSourceId !== undefined && isBlankText(prompt?.prompt)
        ? ""
        : prompt?.prompt.trim()
    if (
      rewindSourceId !== undefined &&
      (rewindSourceId.length === 0 ||
        rewindSourceId.length > MAX_REWIND_SOURCE_LENGTH)
    )
      throw new Error("AOS received an invalid rewind source")
    assertTurnSize(text)

    // Warm the profile's MCP tool names while the turn is admitted, so its
    // first tool call already reads under its canonical name.
    this.#mcpToolNames
      ?.load(scope.agentId)
      .catch((err: unknown) =>
        this.#log.warn({ err }, "hermes.run.mcp_tool_names_load_failed")
      )
    const key = sessionKey(scope)
    const stale = this.#active.get(key)
    // Hermes holds its turn open on its own question, so the answer continues
    // the run that asked it.
    if (replies && stale?.waitingOn) {
      stale.turnId = input.turnId
      stale.waitingOn = undefined
      await this.#respond(stale, replies)
      return this.#handle(stale)
    }
    if (this.#admissions.has(key) || (stale && !stale.uncertain))
      throw new ServerTurnConflictError()
    this.#admissions.add(key)

    let active: ActiveTurn
    try {
      // An uncertain run holds the Session until Hermes says its turn is over.
      if (stale) await settleStale(this.#host, stale)
      // The Session stays busy for the gateway while Hermes finishes the previous turn,
      // and only the barrier makes it this run's: a turn Hermes starts by
      // itself meanwhile is not.
      await this.#settling.get(key)?.done
      active = createActiveTurn(scope, input.turnId, this.#media)
      if (prompt) active.promptMessageId = prompt.messageId
      // An answer resumes a turn this engine no longer runs: the one Hermes
      // holds for its admission.
      else active.adoptsAdmission = true
      await attachTurn(this.#host, active, { kind: "barrier" })
    } finally {
      this.#admissions.delete(key)
    }
    if (active.terminal) return this.#handle(active)
    if (replies) {
      // The answer resumes a native turn whose completion frame already passed,
      // so settlement may end this run on Hermes' own idle edge.
      active.resumedInteraction = true
      await this.#respond(active, replies)
      return this.#handle(active)
    }
    const status = await readStatus(this.#host, scope)
    if (!this.#isSubmitEligible(active)) return this.#handle(active)
    if (status === undefined) {
      this.#settle(active)
      throw providerUnavailable()
    }
    // Only a Session running a turn is authoritatively busy; one that is still
    // building its Agent, or that Hermes does not list, accepts the turn.
    // Hermes would queue or steer a busy prompt rather than refuse it, so this
    // run refuses it before it is sent.
    if (status === "working" || status === "waiting") {
      this.#settle(active)
      throw new ServerTurnConflictError()
    }
    this.queue?.opens(input.turnId)
    await this.#submit(
      active,
      {
        scope,
        text: text!,
        turnId: input.turnId,
        ...(rewindSourceId === undefined
          ? {}
          : { rewindSourceId, ...this.#correctionNamed(key, rewindSourceId) }),
        ...(attachments?.public.length
          ? { images: stagedHermesImages(attachments) }
          : {}),
      },
      false,
      signal
    )
    return this.#handle(active)
  }

  async recover(
    scope: HermesTurnScope,
    request: HermesReconnectRequest
  ): Promise<HermesTurnHandle> {
    const recovered = await this.#recover(scope, request, false)
    // Only an adopted turn can have ended before it was joined.
    if (!recovered) throw providerUnavailable()
    return recovered.handle
  }

  /**
   * `fromStart`: the handle's frames begin at the native turn's first one.
   * `undefined`: the adopted turn had already ended.
   */
  async #recover(
    scope: HermesTurnScope,
    request: HermesReconnectRequest,
    adopt: boolean
  ): Promise<{ handle: HermesTurnHandle; fromStart: boolean } | undefined> {
    if (request.sessionId !== scope.sessionId)
      throw new Error(
        "The reconnect position is not authorized for this Session"
      )
    const key = sessionKey(scope)
    const position = hermesRecoveryToken.read(request.position)
    const existing = this.#active.get(key)
    if (existing) {
      if (
        existing.turnId !== request.turnId ||
        (!existing.uncertain && !existing.detached)
      )
        throw new ServerTurnConflictError()
      const handle = await this.#reattach(
        existing,
        position ?? { epoch: existing.epoch, lastSeen: existing.lastSeen }
      )
      return { handle, fromStart: false }
    }
    if (this.#admissions.has(key)) throw new ServerTurnConflictError()
    this.#admissions.add(key)

    const active = createActiveTurn(scope, request.turnId, this.#media)
    active.adoptsAdmission = true
    let fromStart: boolean | undefined
    try {
      fromStart = await attachTurn(
        this.#host,
        active,
        position
          ? {
              kind: "position",
              epoch: position.epoch,
              after: position.lastSeen,
            }
          : // Nothing published a cursor for this run: only Hermes' own open
            // turn identifies it.
            { kind: adopt ? "adopt" : "discover" }
      )
    } finally {
      this.#admissions.delete(key)
    }
    if (fromStart === undefined) return undefined
    // Joined midway, the turn's start is no frame this run was given.
    this.#showInserted(active)
    return { handle: this.#handle(active), fromStart }
  }

  async discover(scope: HermesTurnScope, turnId: string) {
    // A concealed turn is nobody's to adopt, and its prompts nobody's to see.
    if (this.#conceals(scope)) return undefined
    const snapshot = await this.#native.inspectExecution({ ...scope, turnId })
    // Read after the snapshot: a turn Hermes started once this engine's own
    // one ended has settled that turn by now, and is discoverable; one the
    // snapshot's resume lists as a setup is concealed by now.
    if (this.#ownsTurn(sessionKey(scope)) || this.#conceals(scope))
      return undefined
    const requests = snapshot.requests
    if (snapshot.status === "waiting-for-input" && requests?.length) {
      const events: TurnEvent[] = [
        { kind: TurnEventKind.TurnStarted },
        { kind: TurnEventKind.TurnRequiresAction, requests },
      ]
      return {
        state: "waiting-for-input" as const,
        requests,
        handle: {
          events: (async function* () {
            yield* events
          })(),
          settled: Promise.resolve(),
          stop: async () => "idle" as const,
          // A restored wait was never streamed, so it holds no native position
          // a later recovery could continue from.
          recoveryPosition: () => undefined,
        },
      }
    }
    if (snapshot.status !== "running") return undefined
    // Hermes reports a turn it just finished as running for a moment.
    const recovered = await this.#recover(
      scope,
      { sessionId: scope.sessionId, turnId },
      true
    )
    if (!recovered) return undefined
    this.#watchLostInteraction(scope)
    return { state: "running" as const, ...recovered }
  }

  /**
   * Announces the turns Hermes runs on this Session without this engine: the
   * edge opens on a turn's `message.start`, or on a subscription that finds one
   * running, and closes on that turn's end. The watch is one core link: a lost
   * stream is re-resumed on its backoff, because a binding a restarted Hermes
   * dropped is only renewed that way, and a Session gone or a token refused
   * is not dialed again until the link it rides on is up again.
   */
  subscribeTurns(
    scope: HermesTurnScope,
    listener: ServerTurnListener
  ): () => void {
    const key = sessionKey(scope)
    const listeners = this.#turnListeners.get(key) ?? new Set()
    this.#turnListeners.set(key, listeners.add(listener))
    const bindings = {
      link: "turn-subscription",
      agentId: scope.agentId,
      sessionId: scope.sessionId,
    }
    let open = false
    const announce = (own: boolean) => {
      if (open || this.#conceals(scope)) return
      open = true
      if (!own) listener.onTurn()
    }
    /** Announces a turn Hermes runs now, unless its subscription is gone. */
    const recheck = (current: () => boolean) => {
      const own = this.#ownsTurn(key)
      void readStatus(this.#host, scope)
        .then((status) => {
          if (current() && (status === "working" || status === "waiting"))
            announce(own)
        })
        .catch((cause: unknown) =>
          this.#watch.logger.warn(
            { ...bindings, reason: publicReason(cause) },
            "hermes.turn_watch.recheck_failed"
          )
        )
    }
    const dial = async (
      signal: AbortSignal,
      lost: (cause: unknown) => void
    ) => {
      await this.#native.resume(scope)
      let released = false
      const current = () => !released && !signal.aborted
      const observer = (attachment: AttachmentSignal) => {
        if (released) return
        if (attachment.kind === "reattached") {
          // Hermes kept the Session, but the socket may have missed the
          // turn's start or end.
          open = false
          recheck(current)
          return
        }
        if (attachment.kind === "lost") {
          lost(new HermesUnavailableError())
          return
        }
        const event = nativeEvent(attachment.event)
        if (!event || event.session_id !== scope.providerSessionId) return
        if (event.type === "status.update") {
          const notice = statusNotice(payloadOf(event))
          if (notice) listener.onNotice?.(notice)
        } else if (SUBAGENT_EVENTS.has(event.type))
          // A child that outlived its turn reports on the parent's Session,
          // in frames that name no admission.
          this.#acceptSubagent(scope, undefined, event.type, payloadOf(event))
        // So does a process that outlived its turn, which this watch's own
        // listener hears.
        else if (event.type === "agent.terminal.output")
          this.#acceptOutlivedOutput(key, listener, payloadOf(event))
        else if (event.type === "message.start") announce(this.#active.has(key))
        else if (
          event.type === "message.complete" ||
          (event.type === "session.info" && payloadOf(event).running === false)
        )
          open = false
      }
      open = false
      const stop = await this.#native.subscribe(scope, observer)
      recheck(current)
      return () => {
        released = true
        safelyUnsubscribe(stop)
      }
    }
    const link = createLink({
      dial,
      publicError: this.#watch.publicError,
      onError: (cause) => listener.onError(cause),
      upstream: this.#watch.upstream,
      budget: this.#watchBudget,
      logger: this.#watch.logger,
      clock: defaultClock,
      bindings,
    })
    this.#pollProcesses(scope)
    return () => {
      link.dispose()
      listeners.delete(listener)
      if (listeners.size > 0) return
      this.#turnListeners.delete(key)
      // Nobody holds the Session: its processes are read again on a resume.
      this.#clock.clearTimeout(this.#processPolls.get(key))
      this.#processPolls.delete(key)
      // Nobody watches the Session any longer, so nothing follows its
      // children past their turns.
      for (const turn of this.#backgroundTurns.get(key) ?? []) {
        abandonChildren(this.#host, turn)
        this.#endBackground(turn)
      }
      this.#pastChildren.delete(key)
    }
  }

  /** Whether this engine runs, or still settles, the Session's current turn. */
  #ownsTurn(key: string) {
    return this.#active.has(key) || this.#settling.get(key)?.settled === false
  }

  /**
   * A discovered turn Hermes holds `waiting` is blocked on a prompt. Hermes
   * lists every open prompt and re-delivers every held request on resume, so
   * one that has not arrived within the grace, while the Session did nothing
   * else, is one the gateway can no longer answer: only Stop ends that turn,
   * and the failure says so.
   */
  #watchLostInteraction(scope: HermesTurnScope) {
    const active = this.#active.get(sessionKey(scope))
    if (!active || active.terminal) return
    const { lastSeen } = active
    const unchanged = () =>
      this.#active.get(sessionKey(scope)) === active &&
      !active.terminal &&
      !active.stopping &&
      !active.uncertain &&
      !active.detached &&
      active.lastSeen === lastSeen
    const checkLost = async () => {
      if (!unchanged()) return
      const status = await readStatus(this.#host, scope)
      if (status !== "waiting" || !unchanged()) return
      // Hermes waits for an answer of this gateway's own that is still on its
      // way, not for one no one here can give.
      if (this.#native.answering(scope)) arm()
      else this.#awaitStop(active)
    }
    const arm = () => {
      const timer = setTimeout(() => {
        checkLost().catch((err: unknown) =>
          this.#log.warn({ err }, "hermes.run.interaction_lost_check_failed")
        )
      }, this.#lostInteractionGraceMs)
      // Detection is reconciliation, never a reason to keep the process alive.
      if (typeof timer !== "number") timer.unref()
    }
    arm()
  }

  /** The turn waits on a prompt no client here can answer: only Stop ends it. */
  #awaitStop(active: ActiveTurn) {
    if (active.terminal) return
    active.awaitingStop = true
    const { code, message } = TURN_FAILURES.interactionLost
    this.#log.warn({ publicCode: code }, TURN_FAILED_LOG)
    this.#emit(active, {
      kind: TurnEventKind.TurnFailed,
      message,
      code,
      awaitingStop: true,
    })
  }

  /**
   * Sends the answers the run's turn waits on. An answer Hermes cannot take yet
   * is held and sent again by the interactions, so the run waits for Hermes as
   * it does through any slow turn; only an answer Hermes can never be given, or
   * no longer waits for, ends it.
   */
  async #respond(active: ActiveTurn, replies: readonly RequestReply[]) {
    let results: readonly { status: string }[]
    try {
      results = await this.#native.respondInteractions(
        { ...active.scope, turnId: active.turnId },
        replies
      )
    } catch (error) {
      const failure = TURN_FAILURES.interactionFailed
      this.#log.warn(
        { publicCode: failure.code, failureReason: interactionReason(error) },
        TURN_FAILED_LOG
      )
      this.#fail(active, failure)
      return
    }
    if (active.terminal) return
    if (results.some(({ status }) => status === "expired"))
      this.#fail(active, TURN_FAILURES.interactionExpired)
  }

  /** The same run continues on a new stream from the browser's own cursor. */
  async #reattach(
    active: ActiveTurn,
    position: HermesPosition
  ): Promise<HermesTurnHandle> {
    active.queue = startedTurnQueue()
    active.uncertain = false
    active.detached = false
    await attachTurn(this.#host, active, {
      kind: "position",
      epoch: position.epoch,
      after: position.lastSeen,
    })
    return this.#handle(active)
  }

  /**
   * Submit the authorized user turn. `retried` records the single re-send a
   * "that binding no longer holds" rejection allows: it rejected the write, so
   * nothing ran and rebinding the durable Session repeats no mutation. The
   * re-send carries the refused write itself, so a command whose expansion
   * was the part Hermes refused is never executed twice, nor an Edit's rewind.
   */
  async #submit(
    active: ActiveTurn,
    prompt: HermesSubmitPrompt,
    retried: boolean,
    signal: AbortSignal | undefined
  ) {
    if (!this.#isSubmitEligible(active)) return
    let outcome: Awaited<ReturnType<HermesTurnNative["submit"]>>
    try {
      outcome = await this.#native.submit(prompt, signal)
    } catch (error) {
      if (error instanceof HermesTurnRewindConflictError) {
        this.#refuse(active, TURN_FAILURES.rewindConflict)
        return
      }
      // Nothing was written, so this run never began: it settles silently and
      // the caller learns Hermes is unavailable.
      this.#settle(active)
      throw providerUnavailable(error)
    }
    if (active.terminal) return
    if (outcome.acknowledgement === "uncertain") {
      if (!active.messageId) this.#detach(active, TURN_FAILURES.sendUncertain)
      return
    }
    if (outcome.acknowledgement === "accepted") {
      if (outcome.resent) active.resent = outcome.resent
      // Hermes queues every prompt as an admission and runs it as an
      // execution whose frames carry the admission's id: the turn is the one
      // whose `message.start` names it, which may have streamed already.
      if (outcome.admissionId !== undefined) {
        active.admissionId = outcome.admissionId
        active.followed.add(outcome.admissionId)
        active.awaitingStart = active.startedAdmission !== outcome.admissionId
        // The prompt is known by its admission, live and in history, and the
        // turn's model responses number from it, as history numbers them.
        if (active.responses === 0)
          active.messageBase = hermesAdmissionMessageId(outcome.admissionId)
      }
      // A prompt is answered once Hermes proves it stored: its gateway's
      // admission is durable, so the answer naming one is that proof.
      if (active.promptMessageId && !outcome.completion) {
        active.stored = storageReceipt()
        if (outcome.admissionId !== undefined)
          active.stored.resolve(hermesAdmissionMessageId(outcome.admissionId))
      }
      if (!outcome.completion) return
      if (outcome.completion.output) {
        active.messageId = `aos-command:${prompt.turnId}`
        active.textStarted = true
        this.#emit(active, {
          kind: TurnEventKind.MessageChunk,
          messageId: active.messageId,
          text: outcome.completion.output,
        })
      }
      const { composerPrefill } = outcome.completion
      this.#finish(
        active,
        composerPrefill === undefined ? undefined : { composerPrefill }
      )
      return
    }
    if (outcome.reason === "busy") {
      this.#settle(active)
      throw new ServerTurnConflictError()
    }
    if (outcome.reason === "command-with-attachments")
      return this.#refuse(active, TURN_FAILURES.commandWithAttachments)
    if (outcome.reason !== "session-gone")
      return this.#refuse(
        active,
        withDetail(REFUSAL_FAILURES[outcome.reason], outcome.detail)
      )
    if (retried) return failReset(this.#host, active, "session-gone-on-retry")
    const refused = outcome.refused
    try {
      await attachTurn(this.#host, active, { kind: "barrier" })
    } catch (error) {
      this.#settle(active)
      throw error
    }
    if (active.terminal) return
    // A refusal of the `prompt.submit` itself repeats only that write; a
    // refusal from the command execution ran nothing at all, so the whole
    // command path may be dispatched again against the rebound Session.
    await this.#submit(
      active,
      refused ? { ...prompt, refused } : prompt,
      true,
      signal
    )
  }

  /** A correction Hermes took into `active`'s turn, for a rewind to find. */
  #rememberCorrection(
    active: ActiveTurn,
    { requestId, text }: Readonly<{ requestId: string; text: string }>
  ) {
    // Only the prompt Hermes admitted opens the turn history finds it in.
    const anchor = active.messageBase
    if (anchor === undefined) return
    const key = sessionKey(active.scope)
    const shown = text.trim()
    let occurrence = 0
    for (const earlier of this.#corrections.values())
      if (
        earlier.key === key &&
        earlier.anchor === anchor &&
        earlier.text === shown
      )
        occurrence += 1
    this.#corrections.set(requestId, { key, anchor, text: shown, occurrence })
    if (this.#corrections.size > MAX_REMEMBERED_CORRECTIONS)
      this.#corrections.delete(this.#corrections.keys().next().value!)
  }

  /** The id a stored correction was shown under live, while remembered. */
  steeredId(
    scope: Parameters<typeof sessionKey>[0],
    { anchor, text, occurrence }: HermesCorrectionLocator
  ) {
    const key = sessionKey(scope)
    for (const [requestId, shown] of this.#corrections)
      if (
        shown.key === key &&
        shown.anchor === anchor &&
        shown.text === text &&
        shown.occurrence === occurrence
      )
        return requestId
    return undefined
  }

  /** The correction a rewind in Session `key` names by its steer's request id. */
  #correctionNamed(key: string, rewindSourceId: string) {
    const remembered = this.#corrections.get(rewindSourceId)
    if (remembered?.key !== key) return {}
    const { anchor, text, occurrence } = remembered
    return { rewindCorrection: { anchor, text, occurrence } }
  }

  #handle(active: ActiveTurn): HermesTurnHandle {
    return {
      events: active.queue,
      settled: active.settled,
      stop: () => stopTurn(this.#host, active),
      stopChild: (childSessionId) =>
        stopChild(this.#host, active, childSessionId),
      // Gap: Hermes answers `session.redirect` with `{status, ...}` alone and
      // no push names the correction's row, so history and a rewind find the
      // row a live steer's `requestId` stands for by its turn and its text.
      steer: async (request) => {
        const status = await steerTurn(this.#host, active, request.text)
        if (status === "steered") this.#rememberCorrection(active, request)
        return status
      },
      recoveryPosition: () =>
        hermesRecoveryToken.mint({
          epoch: active.epoch,
          lastSeen: active.lastSeen,
        }),
      ...(active.stored ? { stored: active.stored.promise } : {}),
      ...(active.resent ? { resentAttachments: active.resent } : {}),
      wait: {
        continue: (turnId) => {
          active.turnId = turnId
          active.waitingOn = undefined
          active.resumed = undefined
        },
        onResumed: (listener) => {
          // Hermes may have ended the wait before anyone listened for it.
          if (active.waitingOn) active.resumed = listener
          else listener()
        },
      },
    }
  }

  /**
   * `replayed` marks a frame from a replayed page or a buffer drained behind
   * one: only there is a frame at or before the watermark a plain duplicate.
   */
  #accept(active: ActiveTurn, value: unknown, replayed = false) {
    if (active.terminal) {
      observeSettling(this.#host, active, value)
      return
    }
    const sessionId = active.scope.providerSessionId
    if (nativeEventSessionId(value) !== sessionId) return
    if (boundedNativeBytes(value, MAX_NATIVE_EVENT_BYTES) === undefined) {
      this.#overflow(active)
      return
    }
    const event = nativeEvent(value)
    if (!event || event.session_id !== sessionId) return
    if (
      event.seq !== undefined &&
      !this.#advance(active, event.seq, value, replayed)
    )
      return
    // A turn this engine did not send is the admission its first stamped
    // frame names: its messages take that admission's ids, as history gives
    // them, and the turn's own frames are the ones it follows.
    if (active.adoptsAdmission && event.admission_id !== undefined)
      adoptAdmission(active, event.admission_id)
    // Another prompt's execution, such as the one this turn queued behind:
    // nothing of it is this run's, though its end seals what streamed before
    // the run knew its own admission.
    if (this.#foreign(active, event)) {
      if (event.type === "message.complete") this.#sealGeneration(active)
      return
    }
    if (event.execution_generation !== undefined)
      active.executionGeneration = event.execution_generation
    this.#dispatch(active, event, payloadOf(event))
    if (event.type === "message.start" || event.type === "session.info")
      this.#showInserted(active)
  }

  /**
   * Shows each waiting prompt Hermes put into this turn, where it did: one it
   * opened the turn with or joined to that as a prompt, and one it steered
   * with as the correction history will show.
   */
  #showInserted(active: ActiveTurn) {
    const { scope, executionGeneration, inserted } = active
    if (
      active.terminal ||
      active.awaitingStart ||
      // Until Hermes names its admission, the turn running may be another's.
      (active.promptMessageId !== undefined && active.admissionId === undefined)
    )
      return
    for (const prompt of this.queue?.insertedIn(scope, executionGeneration) ??
      []) {
      const { id: promptId, messageId, text, steered } = prompt
      if (inserted.has(promptId)) continue
      inserted.add(promptId)
      if (steered) {
        const correction = { requestId: messageId, text }
        this.#rememberCorrection(active, correction)
        this.#emit(active, {
          kind: TurnEventKind.SteerAccepted,
          ...correction,
          delivery: "steered",
        })
        active.steered = true
      } else
        this.#emit(active, {
          kind: TurnEventKind.PromptInserted,
          promptId,
          messageId,
          text,
        })
    }
  }

  /**
   * The frame belongs to an admission this run never followed. A frame or a
   * run naming none, as before Hermes answered the submit, is the run's.
   */
  #foreign(active: ActiveTurn, event: HermesNativeEvent) {
    return (
      active.admissionId !== undefined &&
      event.admission_id !== undefined &&
      !active.followed.has(event.admission_id)
    )
  }

  /** Whether this sequence is the frame the run must deliver next. */
  #advance(active: ActiveTurn, seq: number, value: unknown, replayed: boolean) {
    if (seq === active.lastSeen) return false
    if (seq < active.lastSeen) {
      // Hermes restarted this Session's counter inside the same epoch, so its
      // ring can no longer address the rest of the turn.
      if (!replayed) failReset(this.#host, active, "sequence-restarted")
      return false
    }
    if (active.catchUp) {
      bufferNativeEvent(active.catchUp, value)
      return false
    }
    // A frame is missing: hold this one and read the ring once. Hermes stamps
    // `seq` per Session before routing, so the successor is always the next.
    if (seq !== active.lastSeen + 1) {
      scheduleCatchUp(this.#host, active, value)
      return false
    }
    active.lastSeen = seq
    return true
  }

  /** One branch per native frame type; an unknown frame is ignored. */
  #dispatch(
    active: ActiveTurn,
    event: HermesNativeEvent,
    payload: Record<string, unknown>
  ) {
    switch (event.type) {
      case "session.info":
      case "session.usage":
        this.#acceptUsage(active, payload.usage)
        if (event.type !== "session.info") return
        this.#observeModel(active, payload)
        if (payload.running === false) settleFrom(this.#host, active, "idle")
        return
      case "message.start": {
        active.startedAdmission = event.admission_id
        // A turn this run followed before (the one a queued correction waits
        // behind) runs on; only the admission it follows now starts it.
        if (
          active.awaitingStart &&
          event.admission_id !== undefined &&
          event.admission_id !== active.admissionId
        )
          return
        // A native turn is running again, so no earlier outcome describes this
        // run any more, including an error the superseded turn left behind.
        active.awaitingStart = false
        active.turn = "open"
        active.failure = undefined
        active.errorObserved = false
        return
      }
      case "message.delta": {
        const delta = boundedText(payload.text)
        if (delta) this.#appendText(active, delta)
        return
      }
      case "message.interim": {
        const delta = boundedText(payload.text)
        if (!delta) return
        this.#responseId(active)
        if (
          !this.#appendSuffix(active, delta) &&
          payload.already_streamed !== true
        )
          this.#appendText(active, delta)
        // Interim commentary ends the response's prose: its tool calls follow
        // in the same message, text after it is the next response even when
        // no call of this one streamed, and only message.complete settles.
        this.#closeGeneration(active, { media: true })
        Object.assign(active, generationState(this.#media), { toolsDone: true })
        return
      }
      // Hermes uses thinking.delta for transient spinner/status copy. It is not
      // model reasoning and must not be persisted into the reasoning message.
      case "thinking.delta":
        return
      case "reasoning.delta":
      case "reasoning.available": {
        // Reasoning is model thought, so it belongs only ahead of a response's
        // text, and an available frame only where nothing streamed already.
        const delta = boundedText(payload.text)
        if (delta === undefined) return
        const messageId = this.#responseId(active)
        if (
          active.textStarted ||
          (event.type === "reasoning.available" &&
            active.streamedReasoning.length > 0)
        )
          return
        this.#appendReasoning(active, messageId, delta)
        return
      }
      // The model starts writing a call. Calls alone never open a response,
      // save after a steer: history splits the reply there, so live does too.
      case "tool.generating": {
        const next = !active.callsOpen && active.toolsDone
        active.callsOpen = true
        if (next && active.steered) this.#responseId(active)
        return
      }
      case "tool.start":
      case "tool.progress":
        this.#startTool(active, payload)
        return
      case "tool.complete":
        return this.#acceptToolComplete(active, payload)
      case "agent.terminal.output":
        return this.#acceptTerminal(active, payload)
      // `terminal.close` closes a desktop terminal tab and leaves its process
      // running (`request_close_terminal`, `tools/process_registry.py`), so
      // the terminal runs on until Hermes lists its process as ended.
      case "status.update":
        return this.#acceptStatus(active, payload)
      case "subagent.start":
      case "subagent.thinking":
      case "subagent.tool":
      case "subagent.progress":
      case "subagent.complete":
        return this.#acceptSubagent(active.scope, active, event.type, payload)
      case "error": {
        // Hermes also uses `error` for advisory failures (a rejected pending
        // model switch): reconcile liveness before any terminal turn event.
        active.errorObserved = true
        const failure = nativeFailure(payload)
        active.failure ??= failure
        reconcileNativeError(this.#host, active, failure).catch(
          (err: unknown) =>
            this.#log.warn({ err }, "hermes.run.reconcile_error_failed")
        )
        return
      }
      case "message.complete":
        return this.#acceptComplete(active, event, payload)
      // A held request timed out or was interrupted: the turn runs on
      // without it.
      case "request.cancel":
        return this.#withdrawn(active, stableNativeId(payload.id))
      // A prompt ended, answered by another viewer, timed out or interrupted;
      // one this run answered is no longer waited on.
      case "clarify.settled":
      case "approval.settled":
        return this.#withdrawn(active, stableNativeId(payload.prompt_id))
      case "connection.update":
        if (payload.settled !== true) return
        return this.#withdrawn(active, stableNativeId(payload.op_id))
    }
  }

  #acceptToolComplete(active: ActiveTurn, payload: Record<string, unknown>) {
    const tool = this.#startTool(active, payload)
    if (!tool || tool.ended) return
    tool.ended = true
    active.toolsDone = true
    active.callsOpen = false
    const toolCallId = stableNativeId(payload.tool_id)
    if (!toolCallId) return
    const outcome = projectHermesToolOutcome(
      tool.name,
      payload.result,
      payload.is_error === true
    )
    if (tool.name === "terminal" && !outcome.isError)
      this.#announceTerminal(active, toolCallId, payload)
    const diffs = outcome.isError
      ? undefined
      : hermesToolDiffs(tool.name, payload.result)
    const duration = durationMs(payload.duration_s)
    this.#emit(active, {
      kind: TurnEventKind.ToolCallFinished,
      toolCallId,
      output: JSON.stringify(outcome.result),
      failed: outcome.isError,
      ...(diffs ? { diffs } : {}),
      ...(duration === undefined ? {} : { durationMs: duration }),
    })
    if (tool.name === "todo") {
      const todos = projectTodos(payload.result, TODO_STATUS_ALIASES)
      if (todos !== undefined) this.#emitPlan(active, todos)
    }
  }

  /**
   * A background process the terminal tool started streams its output apart
   * from the call. Hermes' process id is its own, so the terminal is named
   * after the call that owns it.
   */
  #announceTerminal(
    active: ActiveTurn,
    toolCallId: string,
    payload: Record<string, unknown>
  ) {
    const processId = backgroundProcessId(payload.result)
    if (!processId) return
    const terminalId = `${toolCallId}:terminal`
    const command = projectHermesToolCall("terminal", payload.args).args.command
    const terminal = {
      toolCallId,
      terminalId,
      ...(typeof command === "string" && command ? { command } : {}),
    }
    active.terminals.set(processId, terminal)
    this.#emit(active, terminalStep(terminal, { restates: true }))
    // Hermes sends nothing as the process exits: its list says.
    this.#pollProcesses(active.scope)
  }

  #acceptTerminal(active: ActiveTurn, payload: Record<string, unknown>) {
    const processId = stableNativeId(payload.process_id)
    const terminal = processId && active.terminals.get(processId)
    if (!terminal) return
    const chunk = boundedText(payload.chunk)
    const data = chunk && terminalText(chunk)
    if (data) this.#emit(active, terminalStep(terminal, { data }))
  }

  /** Output of a process that outlived its turn, for `listener` to hear. */
  #acceptOutlivedOutput(
    key: string,
    listener: ServerTurnListener,
    payload: Record<string, unknown>
  ) {
    const processId = stableNativeId(payload.process_id)
    const terminal = processId && this.#terminals.get(key)?.get(processId)
    if (!terminal) return
    const chunk = boundedText(payload.chunk)
    const data = chunk && terminalText(chunk)
    if (data)
      listener.onTerminal?.(terminal.turnId, terminalStep(terminal, { data }))
  }

  /**
   * The run's terminals whose process still runs go on as the Session's,
   * each reported first with its command to whoever listens. With nobody
   * listening they are kept, for a later resume to read.
   */
  #outliveTerminals(active: ActiveTurn) {
    if (active.terminals.size === 0) return
    const key = sessionKey(active.scope)
    const kept = this.#terminals.get(key) ?? new Map<string, OutlivedTerminal>()
    this.#terminals.set(key, kept)
    for (const [processId, terminal] of active.terminals) {
      kept.set(processId, { ...terminal, turnId: active.turnId })
      this.#reportTerminal(
        active.scope,
        active.turnId,
        terminalStep(terminal, { restates: true })
      )
    }
    active.terminals.clear()
    for (const [processId, oldest] of kept) {
      if (kept.size <= this.#maxFollowedProcesses) break
      kept.delete(processId)
      this.#reportTerminal(
        active.scope,
        oldest.turnId,
        terminalStep(oldest, { exit: {} })
      )
    }
    this.#pollProcesses(active.scope)
  }

  /**
   * Forgets the processes a Session's turns left running, and stops reading
   * them: the Session was deleted, or Hermes holds it no more.
   */
  forgetSession(scope: { agentId: string; providerSessionId: string }) {
    const key = sessionKey(scope)
    this.#terminals.delete(key)
    this.#clock.clearTimeout(this.#processPolls.get(key))
    this.#processPolls.delete(key)
  }

  /** Tells each of the Session's listeners one step of an outlived terminal. */
  #reportTerminal(
    scope: HermesTurnScope,
    turnId: string,
    step: TerminalTurnEvent
  ) {
    for (const listener of this.#listenersOf(scope))
      listener.onTerminal?.(turnId, step)
  }

  /**
   * Reads the processes the Session's terminals run once `PROCESS_POLL_MS`
   * passed, and again after each read, while someone holds the Session and a
   * terminal still runs; one read is pending at a time.
   */
  #pollProcesses(scope: HermesTurnScope) {
    const key = sessionKey(scope)
    const following =
      (this.#terminals.get(key)?.size ?? 0) > 0 ||
      (this.#active.get(key)?.terminals.size ?? 0) > 0
    if (
      !following ||
      this.#processPolls.has(key) ||
      this.#listenersOf(scope).size === 0
    )
      return
    const timer = this.#clock.setTimeout(() => {
      this.#readProcesses(scope)
        .then((ended) => ended())
        .catch((err: unknown) => {
          // A Session Hermes holds no more runs no process to read.
          if (err instanceof HermesSessionGoneError) this.forgetSession(scope)
          else this.#log.warn({ err }, "hermes.run.process_poll_failed")
        })
        .finally(() => {
          if (this.#processPolls.get(key) !== timer) return
          this.#processPolls.delete(key)
          this.#pollProcesses(scope)
        })
    }, this.#processPollMs)
    this.#processPolls.set(key, timer)
  }

  /**
   * Reads the processes Hermes holds for the Session, and resolves with what
   * ends each terminal whose process it lists as exited, or no longer: the
   * live run's in its stream, an outlived one to the Session's listeners. A
   * terminal that started after the read is left to the next.
   */
  async #readProcesses(scope: HermesTurnScope) {
    const key = sessionKey(scope)
    const judged = new Set([
      ...(this.#terminals.get(key)?.keys() ?? []),
      ...(this.#active.get(key)?.terminals.keys() ?? []),
    ])
    await this.#native.resume(scope)
    const listed = new Map(
      (await this.#native.processes(scope)).map(
        (process) => [process.processId, process] as const
      )
    )
    return (restate = false) => {
      const active = this.#active.get(key)
      // A run paused on a request streams nothing until it continues.
      if (active && !active.terminal && !active.waitingOn)
        for (const [processId, terminal] of active.terminals) {
          const exit = judged.has(processId) && endOf(listed, processId)
          if (!exit) continue
          active.terminals.delete(processId)
          this.#emit(active, terminalStep(terminal, { exit }))
        }
      const kept = this.#terminals.get(key)
      for (const [processId, terminal] of kept ?? []) {
        if (!judged.has(processId)) continue
        const exit = endOf(listed, processId)
        if (exit) kept?.delete(processId)
        // A restatement carries the latest output Hermes holds, whole.
        const tail = restate ? listed.get(processId)?.output : undefined
        if (exit || restate)
          this.#reportTerminal(
            scope,
            terminal.turnId,
            terminalStep(terminal, {
              restates: restate,
              exit,
              ...(tail === undefined ? {} : { output: terminalText(tail) }),
            })
          )
      }
      if (kept?.size === 0) this.#terminals.delete(key)
    }
  }

  /**
   * Reads how each terminal the Session's turns left running stands, and
   * restates each to its listeners: one still running with its command and
   * the latest output Hermes holds, one that ended with its exit too. One
   * Hermes cannot be asked about now is restated as last known, and the poll
   * that follows ends it.
   */
  async readTerminals(scope: HermesTurnScope) {
    const kept = this.#terminals.get(sessionKey(scope))
    if (!kept?.size) return
    try {
      const ended = await this.#readProcesses(scope)
      ended(true)
    } catch (err) {
      if (err instanceof HermesSessionGoneError)
        return this.forgetSession(scope)
      this.#log.warn({ err }, "hermes.run.process_read_failed")
      for (const terminal of kept.values())
        this.#reportTerminal(
          scope,
          terminal.turnId,
          terminalStep(terminal, { restates: true })
        )
    }
    this.#pollProcesses(scope)
  }

  /**
   * Stops the process a terminal of the Session runs, during its turn or
   * after it, through `process.kill`; the next read of the Session's
   * processes reports its exit.
   */
  async stopTerminal(scope: HermesTurnScope, terminalId: string) {
    const key = sessionKey(scope)
    const held = [
      ...(this.#terminals.get(key) ?? []),
      ...(this.#active.get(key)?.terminals ?? []),
    ].find(([, terminal]) => terminal.terminalId === terminalId)
    if (!held) return
    await this.#native.resume(scope)
    await this.#native.killProcess(scope, held[0])
  }

  /**
   * Hermes restates `compacting` while a compaction runs and ends it with one
   * `compacted`; it reports no failure of its own, and only status text. Its
   * gateway also tags any lifecycle notice that mentions compaction as
   * `compacting` (a threshold notice on a Session's first turn), and Hermes'
   * own client clears that indicator when the turn ends. Hermes names no
   * compaction, so one is named as history names the carrier it stores: by
   * the prompt's admission, where the run has one, and its count in the turn.
   */
  #acceptStatus(active: ActiveTurn, payload: Record<string, unknown>) {
    const { compaction } = active
    if (payload.kind === "compacting" && !compaction.open) {
      compaction.count += 1
      compaction.open = hermesCompactionId(
        active.messageBase ?? active.turnId,
        compaction.count
      )
      this.#emit(active, {
        kind: TurnEventKind.CompactionUpdated,
        compactionId: compaction.open,
        status: CompactionStatus.Started,
      })
    } else if (payload.kind === "compacted" && compaction.open) {
      this.#emit(active, {
        kind: TurnEventKind.CompactionUpdated,
        compactionId: compaction.open,
        status: CompactionStatus.Completed,
      })
      compaction.open = undefined
    }
  }

  /** A compaction Hermes never confirmed by the turn's end did not happen. */
  #settleCompaction(active: ActiveTurn) {
    const { compaction } = active
    if (!compaction.open) return
    this.#emit(active, {
      kind: TurnEventKind.CompactionUpdated,
      compactionId: compaction.open,
      status: CompactionStatus.Cancelled,
    })
    compaction.open = undefined
  }

  #acceptUsage(active: ActiveTurn, value: unknown) {
    const usage = tokenUsage(value)
    if (usage) active.usage = usage
    const cost = usageCost(value)
    if (cost) active.cost = cost
  }

  /** Every `session.info` names the Session's model; a new one is a change. */
  #observeModel(active: ActiveTurn, info: Record<string, unknown>) {
    const model = sessionModelChoice(info)
    if (!model) return
    const previous = active.model
    active.model = model
    if (previous && previous.id !== model.id)
      // Named as the catalog names a current model it does not list.
      this.#emit(active, {
        kind: TurnEventKind.ModelChanged,
        modelId: model.id,
        label: model.model,
        group: model.provider,
      })
  }

  /**
   * Hermes ends the turn a queued prompt waits behind before it reports idle, so
   * a completion of another admission, or one arriving before this run's turn
   * started, describes the superseded turn: neither its text, its usage nor
   * its outcome is this run's.
   */
  #acceptComplete(
    active: ActiveTurn,
    event: HermesNativeEvent,
    payload: Record<string, unknown>
  ) {
    // A completion naming the admission the run follows is its turn's own,
    // even one Hermes retired before it ever started.
    const own =
      event.admission_id !== undefined &&
      event.admission_id === active.admissionId
    if (active.awaitingStart && !own) return this.#sealGeneration(active)
    active.awaitingStart = false
    this.#acceptUsage(active, payload.usage)
    // Hermes ended the turn; how it ended decides what settlement does.
    active.turn = turnOutcome(payload)
    if (active.turn === "failed") active.failure = nativeFailure(payload)
    const redirecting = active.redirect.chain || active.redirect.pending
    // An acknowledged correction sealed the message the run was streaming, so
    // a completion before the corrected turn streams belongs to the turn it
    // superseded, not to this run, unless it names this run's admission.
    if (
      redirecting &&
      active.messageId === undefined &&
      (active.admissionId === undefined ||
        event.admission_id !== active.admissionId)
    )
      return
    const finalText = boundedText(payload.text)
    // A failed turn's `text` is the model's own prose only while `partial` marks
    // it as such. Without that flag Hermes composed the copy explaining the
    // failure, which the gateway publishes as a failure and never as an assistant
    // message. A stopped turn's interrupt notice is Hermes' too, hidden live as
    // history hides it.
    const hermesOwn =
      active.turn === "failed"
        ? payload.partial !== true
        : active.turn === "interrupted" &&
          finalText !== undefined &&
          isInterruptNotice(finalText)
    if (finalText && !hermesOwn) {
      this.#responseId(active)
      this.#appendSuffix(active, finalText)
    }
    // A failed turn is not settled from its own frame: seal the assistant
    // message and wait for Hermes' idle edge, still accepting later frames in
    // source order. A correction keeps the run open for the turn it lands in.
    if (active.turn === "failed" || redirecting) this.#sealGeneration(active)
    else if (active.turn === "interrupted")
      this.#finish(active, { stopped: true })
    else this.#finish(active)
  }

  /** Stream a text delta: recorded for suffix matching, then media-filtered. */
  #appendText(active: ActiveTurn, delta: string) {
    this.#responseId(active)
    this.#appendStreamedText(active, delta)
    this.#emitMediaFilteredText(active, active.mediaFilter.write(delta))
  }

  /**
   * Stream only the part of a full-text frame this run has not streamed yet;
   * false when the frame does not continue the streamed text at all.
   */
  #appendSuffix(active: ActiveTurn, text: string) {
    const streamed = active.streamedText
    if (streamed === undefined || !text.startsWith(streamed)) return false
    const remaining = text.slice(streamed.length)
    if (remaining) this.#appendText(active, remaining)
    return true
  }

  #appendStreamedText(active: ActiveTurn, delta: string) {
    if (active.streamedText === undefined) return
    active.streamedText = boundedText(active.streamedText + delta)
  }

  /** Publish filtered prose, then the artifacts its MEDIA lines delivered. */
  #emitMediaFilteredText(active: ActiveTurn, delta: string) {
    if (delta) {
      const messageId = this.#responseId(active)
      active.textStarted = true
      this.#emit(active, {
        kind: TurnEventKind.MessageChunk,
        messageId,
        text: delta,
      })
    }
    for (const artifact of active.mediaFilter.takeArtifacts()) {
      this.#publishedArtifacts?.record(active.scope, artifact)
      this.#emit(active, {
        kind: TurnEventKind.ArtifactPublished,
        artifact: artifact.descriptor,
      })
    }
  }

  /**
   * Close whatever the current generation left open, in publication order.
   * `tools` is what a call Hermes never finished reports; without it its input
   * is only ended.
   */
  #closeGeneration(
    active: ActiveTurn,
    options: {
      media?: boolean
      tools?: "completed" | "stopped" | "unresolved"
    } = {}
  ) {
    if (options.media)
      this.#emitMediaFilteredText(active, active.mediaFilter.finish())
    if (options.tools)
      this.#settleOpenTools(
        active,
        options.tools === "unresolved" ? undefined : options.tools
      )
  }

  /** Publish the Session's whole Todo list whenever it changed. */
  #emitPlan(active: ActiveTurn, todos: Todo[]) {
    const previous = active.plan
    if (previous && JSON.stringify(previous) === JSON.stringify(todos)) return
    if (this.#emit(active, { kind: TurnEventKind.PlanUpdated, todos }))
      active.plan = structuredClone(todos)
  }

  /**
   * The message prose or thought streams into. Hermes names no message on its
   * frames, so a model response is known by what it streams: prose or thought
   * after one of its calls finished is the next response. Each is born as the
   * prompt's `-<n>`, the id history gives the n-th response; a run whose
   * prompt Hermes admitted no admission for numbers from its turn instead.
   */
  #responseId(active: ActiveTurn) {
    if (active.messageId !== undefined && !active.toolsDone)
      return active.messageId
    active.toolsDone = false
    active.steered = false
    if (active.messageId !== undefined) {
      // What the finished response held back lands in it before the next,
      // which still trusts the media its calls returned.
      this.#closeGeneration(active, { media: true })
      const { mediaFilter } = active
      Object.assign(active, generationState(this.#media), { mediaFilter })
    }
    active.responses += 1
    active.messageId = `${active.messageBase ?? `${active.turnId}:assistant`}-${active.responses}`
    return active.messageId
  }

  #startTool(active: ActiveTurn, payload: Record<string, unknown>) {
    const toolCallId = stableNativeId(payload.tool_id)
    if (!toolCallId) return undefined
    const existing = active.tools.get(toolCallId)
    if (existing) return existing
    // A call belongs to the response that made it, which may be all calls.
    const messageId = active.messageId ?? this.#responseId(active)
    const nativeName = stableNativeId(payload.name)
    if (!nativeName) return undefined
    const projected = projectHermesToolCall(
      nativeName,
      payload.args,
      this.#mcpToolNames?.resolver(active.scope.agentId)
    )
    const tool = { name: projected.toolName, ended: false }
    active.tools.set(toolCallId, tool)
    const locations = hermesToolLocations(tool.name, projected.args)
    this.#emit(active, {
      kind: TurnEventKind.ToolCallStarted,
      toolCallId,
      title: tool.name,
      name: tool.name,
      toolKind: hermesToolKind(tool.name),
      ...(locations ? { locations } : {}),
      parentMessageId: messageId,
    })
    this.#emit(active, {
      kind: TurnEventKind.ToolCallInputChunk,
      toolCallId,
      delta: JSON.stringify(projected.args),
    })
    // Hermes' tool.start carries the call's full arguments and nothing later
    // adds to them, so they are final while the call still runs.
    this.#emit(active, { kind: TurnEventKind.ToolCallInputEnded, toolCallId })
    return tool
  }

  /** A thought is its own message, named after the response it leads to. */
  #appendReasoning(active: ActiveTurn, messageId: string, delta: string) {
    if (delta.length === 0) return
    if (
      this.#emit(active, {
        kind: TurnEventKind.ThoughtChunk,
        messageId: `${messageId}-thought`,
        text: delta,
      })
    )
      active.streamedReasoning += delta
  }

  #settleOpenTools(active: ActiveTurn, status?: "completed" | "stopped") {
    for (const [toolCallId, tool] of active.tools) {
      if (tool.ended) continue
      tool.ended = true
      if (status)
        this.#emit(active, {
          kind: TurnEventKind.ToolCallFinished,
          toolCallId,
          output: JSON.stringify({ status }),
          failed: false,
        })
    }
  }

  #sealGeneration(active: ActiveTurn) {
    this.#closeGeneration(active, { media: true })
    active.messageId = undefined
    active.toolsDone = false
    active.callsOpen = false
    active.generation += 1
    Object.assign(active, generationState(this.#media))
  }

  /**
   * `confirmedIdle` records that Hermes already reported the Session settled, so
   * the next Send needs no settling watcher.
   */
  #finish(active: ActiveTurn, ending: TurnEnding = {}, confirmedIdle = false) {
    if (active.terminal) return
    this.#closeGeneration(active, {
      media: true,
      tools: ending.stopped ? "stopped" : "completed",
    })
    this.#settleCompaction(active)
    this.#endChildren(active)
    // Hermes reports only a completed or an interrupted turn; a turn that
    // settled without saying how goes unsaid.
    const stopReason =
      ending.stopped || active.turn === "interrupted"
        ? StopReason.Cancelled
        : active.turn === "complete"
          ? StopReason.EndTurn
          : undefined
    const ended: TurnEvent = {
      kind: TurnEventKind.TurnEnded,
      ...(stopReason ? { stopReason } : {}),
      ...(active.usage ? { usage: active.usage } : {}),
      ...(active.cost ? { cost: active.cost } : {}),
      ...(ending.composerPrefill === undefined
        ? {}
        : { composerPrefill: ending.composerPrefill }),
    }
    this.#emit(active, ended)
    if (!confirmedIdle) watchSettling(this.#host, active)
    this.#settle(active, ended)
  }

  #requireAction(active: ActiveTurn, requests: PendingRequest[]) {
    if (active.terminal) return
    // Hermes names no tool call on an approval; the one call still running is
    // the one waiting on it, and with none or several the approval stays
    // unlinked.
    const running = [...active.tools].filter(([, tool]) => !tool.ended)
    const toolCallId = running.length === 1 ? running[0]![0] : undefined
    const linked = requests.map((request) =>
      toolCallId &&
      request.kind === PendingRequestKind.Permission &&
      !request.toolCallId
        ? { ...request, toolCallId }
        : request
    )
    // Hermes blocks its turn on the request inside the turn, so the run keeps
    // its calls, stream and observer: the stream pauses here and, read on once
    // the wait ends, starts the turn's next segment.
    active.waitingOn = new Set([
      ...(active.waitingOn ?? []),
      ...linked.map(({ requestId }) => requestId),
    ])
    this.#emit(active, {
      kind: TurnEventKind.TurnRequiresAction,
      requests: linked,
    })
    this.#emit(active, { kind: TurnEventKind.TurnStarted })
  }

  /** Hermes ended one request the turn waited on, answered by no one here. */
  #withdrawn(active: ActiveTurn, requestId: string | undefined) {
    if (!requestId) return
    const waiting = active.waitingOn
    if (waiting?.delete(requestId)) {
      if (waiting.size > 0) return
      active.waitingOn = undefined
      active.resumed?.()
      return
    }
    // A prompt the gateway holds or lost ended too, unless a Stop withdrew it.
    if (!active.awaitingStop || active.stopping) return
    active.awaitingStop = false
    this.#emit(active, { kind: TurnEventKind.TurnStarted })
  }

  /**
   * `written.unstored`: the run ends knowing Hermes stored nothing of its
   * prompt, so its receipt says so.
   */
  #fail(
    active: ActiveTurn,
    failure: TurnFailure,
    written: { unstored?: boolean } = {}
  ) {
    if (active.terminal) return
    this.#closeGeneration(active)
    this.#settleCompaction(active)
    this.#endChildren(active)
    const failed = this.#failed(active, failure)
    this.#emit(active, failed)
    this.#settle(active, failed, written)
  }

  /**
   * The prompt was refused before Hermes stored any of it: by Hermes, which
   * refuses a submit before it writes its row, or by this run before sending
   * it. The run fails, and its receipt says nothing was stored, so the prompt
   * is answered with an error rather than as accepted.
   */
  #refuse(active: ActiveTurn, failure: TurnFailure) {
    if (active.promptMessageId) active.stored ??= storageReceipt()
    this.#fail(active, failure, { unstored: true })
  }

  /**
   * Stop consuming without settling: the run may still be alive in Hermes, so
   * the browser reconciles. Releasing the native observer freezes the watermark
   * at the last delivered frame, so a reconnect replays from there.
   */
  #detach(active: ActiveTurn, failure: DetachedTurnFailure) {
    if (active.terminal || active.detached) return
    const failed = this.#failed(active, failure)
    this.#emit(active, failed)
    active.stored?.end(failed)
    active.uncertain = true
    active.detached = true
    active.catchUp = undefined
    active.queue.close()
    this.#endWait(active)
    safelyUnsubscribe(active.unsubscribe)
    releaseChildren(this.#host, active)
  }

  /**
   * A run that ends while its turn waits on a request ends that wait too:
   * its reader, paused on the wait, reads on to how the run ended, and the
   * requests it showed close with the turn. A Hermes restart or a lost link
   * ends a turn that way, and its reset is then read at once.
   */
  #endWait(active: ActiveTurn) {
    if (!active.waitingOn) return
    const resumed = active.resumed
    active.waitingOn = undefined
    active.resumed = undefined
    resumed?.()
  }

  /** A public failure, on the model the Session last reported. */
  #failed(active: ActiveTurn, failure: TurnFailure): TurnEvent {
    return {
      kind: TurnEventKind.TurnFailed,
      message: failure.message,
      code: failure.code,
      ...(active.model
        ? { provider: active.model.provider, model: active.model.model }
        : {}),
    }
  }

  #emit(active: ActiveTurn, event: TurnEvent) {
    // A child that outlived its turn reports to the Session's listeners.
    if (active.background) {
      if (isChildTurnEvent(event))
        for (const listener of this.#listenersOf(active.scope))
          listener.onChild?.(active.turnId, event)
      return true
    }
    if (active.terminal) return false
    // An uncertain run's stream is no longer authoritative: publishing fills a
    // queue nobody reads, and an overflow there would settle it unreconciled.
    if (active.uncertain) return true
    if (active.queue.push(event)) return true
    this.#overflow(active)
    return false
  }

  #overflow(active: ActiveTurn) {
    if (active.terminal) return
    const failed = this.#failed(active, TURN_FAILURES.streamOverflow)
    active.queue.terminal(failed)
    this.#settle(active, failed)
  }

  #isSubmitEligible(active: ActiveTurn) {
    return (
      this.#active.get(sessionKey(active.scope)) === active &&
      !active.terminal &&
      !active.uncertain &&
      !active.detached &&
      !active.stopping
    )
  }

  /** `ending` is the event that ended the run, when one did. */
  #settle(
    active: ActiveTurn,
    ending?: TurnEvent,
    written: { unstored?: boolean } = {}
  ) {
    if (active.terminal) return
    active.terminal = true
    active.stored?.end(ending, written)
    // A settling watcher keeps the native observation until Hermes reports the
    // Session idle; without one nothing observes this Session any more.
    if (this.#settling.get(sessionKey(active.scope))?.active !== active)
      safelyUnsubscribe(active.unsubscribe)
    if (!active.outlives) releaseChildren(this.#host, active)
    this.#outliveTerminals(active)
    active.queue.close()
    this.#endWait(active)
    active.resolveSettled()
    const key = sessionKey(active.scope)
    if (this.#active.get(key) === active) this.#active.delete(key)
    if (active.outlives) this.#beginBackground(active)
  }

  #listenersOf(scope: HermesTurnScope) {
    return this.#turnListeners.get(sessionKey(scope)) ?? new Set()
  }

  /**
   * Ends the turn's children with it, unless they outlive it: while someone
   * watches the Session, a child still at work goes on as its background
   * activity, as ACP's idle state allows.
   */
  #endChildren(active: ActiveTurn) {
    if (childrenAtWork(active) && this.#listenersOf(active.scope).size > 0) {
      concludeChildren(this.#host, active)
      active.outlives = true
    } else abandonChildren(this.#host, active)
  }

  #beginBackground(active: ActiveTurn) {
    active.outlives = undefined
    active.background = true
    const key = sessionKey(active.scope)
    const turns = this.#backgroundTurns.get(key) ?? new Set<ActiveTurn>()
    this.#backgroundTurns.set(key, turns.add(active))
    restateChildren(this.#host, active)
  }

  /** A background turn with no child at work follows none any longer. */
  #endBackground(active: ActiveTurn) {
    if (!active.background) return
    active.background = undefined
    const key = sessionKey(active.scope)
    const turns = this.#backgroundTurns.get(key)
    turns?.delete(active)
    if (turns?.size === 0) this.#backgroundTurns.delete(key)
    releaseChildren(this.#host, active)
    const past = this.#pastChildren.get(key) ?? new Set<string>()
    for (const subagentId of active.children.keys()) past.add(subagentId)
    this.#pastChildren.set(key, past)
  }

  /** The background turn that spawned the child a `subagent.*` frame names. */
  #backgroundTurnFor(key: string, payload: Record<string, unknown>) {
    for (const turn of this.#backgroundTurns.get(key) ?? [])
      if (spawned(turn, payload)) return turn
    return undefined
  }

  /**
   * A `subagent.*` frame, for the turn that spawned its child: the live one,
   * or one whose child outlived it. With neither, nothing follows the child
   * any more, as once the watch that followed it past its turn left; how
   * Hermes completed one it announced is still the final state a reload
   * replays.
   */
  #acceptSubagent(
    scope: HermesTurnScope,
    active: ActiveTurn | undefined,
    type: string,
    payload: Record<string, unknown>
  ) {
    const key = sessionKey(scope)
    const outlived = this.#backgroundTurnFor(key, payload)
    if (outlived) {
      acceptSubagent(this.#host, outlived, type, payload)
      return
    }
    const past = this.#pastChildren.get(key)
    const reported = [payload.subagent_id, payload.parent_id]
    if (reported.some((id) => past?.has(stableNativeId(id) ?? "") === true))
      return
    if (active) {
      acceptSubagent(this.#host, active, type, payload)
      return
    }
    const completed =
      type === "subagent.complete" ? completedChild(payload) : undefined
    if (
      completed &&
      this.#childSessions?.knows(scope, completed.childSessionId) === true
    )
      this.#childSessions.record(scope, completed)
  }

  /** Stops a child an ended turn delegated to, through `subagent.interrupt`. */
  async stopChild(scope: HermesTurnScope, childSessionId: string) {
    for (const turn of this.#backgroundTurns.get(sessionKey(scope)) ?? [])
      await stopChild(this.#host, turn, childSessionId)
  }
}
