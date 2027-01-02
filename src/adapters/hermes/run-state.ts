/**
 * The state one live Hermes run carries, and the engine surface its handlers
 * act through.
 *
 * `ActiveRun` is the single mutable record every handler in this adapter reads
 * and advances; `RunEngineHost` is what a handler may ask the engine shell to
 * do (accept a frame, seal a generation, end the run), so attach, catch-up and
 * settlement stay plain functions over the run instead of engine methods.
 */
import type { Clock } from "../../../lifecycle"
import type {
  Cost,
  PendingRequest,
  TokenUsage,
  TurnEvent,
  TurnEventKind,
  TurnEventOf,
} from "../../core/events"

import type { ServerResentAttachment, SessionScope } from "../../core/runtime"
import type { storageReceipt } from "../../core/storage-receipt"
import type { Todo } from "../todos"
import type { HermesChildReport } from "./child-sessions"
import type { HermesLog } from "./gateway"
import {
  HermesMediaTextFilter,
  type HermesMediaOptions,
} from "./media-artifacts"
import { EventQueue, startedTurnQueue } from "./event-queue"
import {
  TURN_FAILURES,
  TURN_RESET_LOG,
  type DetachedTurnFailure,
  type NativeFailure,
  type TurnFailure,
} from "./run-failures"
import type { BufferedNativeEvents } from "./run-frames"
import type { HermesNativeStatus, HermesTurnNative } from "./run-native"
import type { SessionModelChoice } from "./session-model"

export type HermesTurnScope = SessionScope

/** The native turn outcome; `open` means Hermes has not ended the turn yet. */
export type TurnOutcome = "open" | "complete" | "failed" | "interrupted"

/**
 * What proved Hermes has nothing left to run: its own idle `session.info`, an
 * authoritative status read, or such a read while an admitted turn had not run.
 */
export type SettlementEdge = "idle" | "status" | "unstarted"

/**
 * Hermes keeps the Session running after the completion frame while its turn
 * thread finishes bookkeeping, so the next Send waits here, not on "busy".
 */
export type SettlingWatcher = {
  readonly active: ActiveTurn
  readonly done: Promise<void>
  settled: boolean
  settle(): void
}

/** The terminal a background process is shown as, and its command. */
export type ProcessTerminal = {
  toolCallId: string
  terminalId: string
  command?: string
}

export type ActiveTurn = {
  scope: HermesTurnScope
  turnId: string
  queue: EventQueue
  unsubscribe: () => void
  epoch: string
  lastSeen: number
  /**
   * The model response streaming now: `<base>-<n>` for the turn's n-th
   * response, the id history gives it too. Its thought is `<id>-thought`.
   */
  messageId?: string
  /**
   * The id the run's prompt is known by, live and in history, once Hermes
   * admitted it: its admission's. The turn's model responses, thoughts and
   * compactions number from it, as history numbers them.
   */
  messageBase?: string
  /**
   * The admission this run follows now: its prompt's, or a correction's
   * Hermes queued as the next prompt. Hermes stamps each frame of an
   * execution with its admission.
   */
  admissionId?: string
  /**
   * Every admission the run followed: a frame stamped with any other belongs
   * to another prompt's execution, never to this run's turn.
   */
  followed: Set<string>
  /** The admission of the last `message.start` the run saw. */
  startedAdmission?: string
  /** What the run's rewind re-sent from the message it replaces. */
  resent?: readonly ServerResentAttachment[]
  /**
   * A turn this engine recovered or discovered rather than sent: it is the
   * admission the first frame naming one names.
   */
  adoptsAdmission?: boolean
  /**
   * The execution Hermes runs the run's turn in, from its frames: what a Stop
   * or a steer presents, so neither lands on a later execution.
   */
  executionGeneration?: number
  /** How many model responses this run opened. */
  responses: number
  /**
   * The current response ended, by a finished call or its interim prose, so
   * new text is a new response.
   */
  toolsDone: boolean
  /**
   * The model is writing a response's calls, from its first one
   * (`tool.generating`) until one of them finishes.
   */
  callsOpen: boolean
  /**
   * A waiting prompt was steered in since the current response opened, so the
   * next one shows below it even where it is all calls.
   */
  steered: boolean
  /** How many times the run sealed its streaming message. */
  generation: number
  textStarted: boolean
  streamedText?: string
  mediaFilter: HermesMediaTextFilter
  streamedReasoning: string
  tools: Map<string, { name: string; ended: boolean }>
  /** How the native turn this run follows ended, as Hermes reported it. */
  turn: TurnOutcome
  /** Hermes' own client-safe classification of a terminal failure. */
  failure?: NativeFailure
  /** A bare `error` frame arrived; only a status read says whether it settled. */
  errorObserved: boolean
  /** `chain`: a correction was accepted. `pending`: one is in flight. */
  redirect: { chain: boolean; pending: boolean }
  stopping: boolean
  uncertain: boolean
  /** The queue is closed and the native observer released; nothing may emit. */
  detached: boolean
  /**
   * The turn ends with children still at work, which go on as the Session's
   * background activity while someone watches it.
   */
  outlives?: true
  /** The turn ended, and its children at work report to the Session. */
  background?: true
  terminal: boolean
  /** The waiting prompts Hermes put into this turn that the run has shown. */
  inserted: Set<string>
  /**
   * Hermes admitted this turn but has not started it yet: every prompt its
   * gateway takes is queued until its execution's `message.start`.
   */
  awaitingStart: boolean
  /**
   * This run answered a pending interaction, so it continues a native turn
   * whose completion frame already passed: Hermes idling is the only end it has.
   */
  resumedInteraction: boolean
  /**
   * The requests the native turn blocks on inside itself: the run keeps its
   * stream and observer while Hermes waits, and runs on once they end.
   */
  waitingOn?: Set<string>
  /** Called once Hermes ends every request of the wait without an answer. */
  resumed?: () => void
  /** The turn waits on a prompt AOS holds or lost, which only Stop ends here. */
  awaitingStop?: boolean
  /** Live frames waiting behind the one in-flight `session.events.since`. */
  catchUp?: BufferedNativeEvents
  /** A settlement edge a catch-up deferred; re-decided once the page drained. */
  deferredEdge?: SettlementEdge
  /**
   * The user message this run's own prompt became. Only such a run can name
   * its turn's saved rows: the client submits its prompt as a visible user row, so
   * history opens the turn with it.
   */
  promptMessageId?: string
  /**
   * The storage receipt of a prompt Hermes accepted: resolved with its
   * message id once Hermes admitted it, since its gateway's admission is
   * durable; rejected when the run ends with the prompt never admitted.
   */
  stored?: ReturnType<typeof storageReceipt>
  usage?: TokenUsage[]
  cost?: Cost
  /** The model the Session last reported; a change is published. */
  model?: SessionModelChoice
  /** The Todo list this run last published; an unchanged one is not sent again. */
  plan?: Todo[]
  /**
   * The terminal each background process the run started is shown as, by
   * Hermes' process id, until the process is seen to end: its output streams
   * apart from the call that started it.
   */
  terminals: Map<string, ProcessTerminal>
  /** Each child Session the run announced, by Hermes' subagent id. */
  children: Map<string, ChildRun>
  /** The compaction Hermes is running, and how many this run has seen. */
  compaction: { open?: string; count: number }
  settled: Promise<void>
  resolveSettled(): void
}

/** A child Session a run announced, and what it streamed of its own. */
export type ChildRun = {
  /** Hermes' stored id of the child, the id it is reported under. */
  childSessionId: string
  /** Hermes' own handle on the child, which stops it alone. */
  subagentId: string
  /** The child that spawned this one; absent for one the turn spawned. */
  parent?: string
  /** Hermes reported the child's work over. */
  done: boolean
  /** What the run last reported of the child, so a report restates no fact. */
  reported: Record<string, unknown>
  /** The child's own stream, read from its transcript: none for a child's child. */
  transcript?: ChildTranscript
}

/** What a report of a child says of how it stands. */
export type ChildFacts = Partial<
  Pick<
    TurnEventOf<typeof TurnEventKind.ChildSessionUpdated>,
    "status" | "model" | "summary" | "durationMs" | "filesRead" | "filesWritten"
  >
>

/** How Hermes completed a child: the facts its report says, and its tokens. */
export type ChildEnding = { facts: ChildFacts; usage?: TokenUsage[] }

/** The reading of one child's transcript, and the stream it is shown as. */
export type ChildTranscript = {
  /** Where the next read goes on from: the cursor of the last page read. */
  cursor?: string
  /** Each row already shown, by what still names it on a page read again. */
  shown: Set<string>
  /** The id the child's responses number from: its prompt row's, as history's. */
  base: string
  /** How many responses the stream opened since its prompt. */
  responses: number
  /** The response a call joins, and whether one of its calls finished. */
  response?: { id: string; toolSince: boolean }
  started: boolean
  /** A reply was shown, so a completion's summary is not one. */
  replied: boolean
  /** A read is out; the next waits for it. */
  reading: boolean
  /** The next read's timer. */
  timer?: unknown
  /** The last read failed, which is logged once until one succeeds. */
  failing: boolean
  /** How Hermes completed the child: its stream ends once one more read is in. */
  ending?: ChildEnding
  ended: boolean
}

/** How a cleanly finished run ended, beyond the fact that it did. */
export type TurnEnding = {
  /** The turn was stopped, so calls it left open end as stopped. */
  stopped?: true
  /** Text Hermes asks the composer to start the next prompt with. */
  composerPrefill?: string
}

/**
 * What the engine shell owns on behalf of every handler: the native boundary,
 * the runs and settling watchers it fences per Session, and the publication
 * steps only the shell may take.
 */
export type TurnEngineHost = {
  readonly native: HermesTurnNative
  readonly log: HermesLog
  /** The clock a child's transcript is read again on. */
  readonly clock: Clock
  /** How long after a read of a child's transcript the next one goes out. */
  readonly childReadMs: number
  /** The one run currently fencing each Session. */
  readonly turns: Map<string, ActiveTurn>
  readonly settling: Map<string, SettlingWatcher>
  accept(active: ActiveTurn, value: unknown, replayed?: boolean): void
  sealGeneration(active: ActiveTurn): void
  finish(active: ActiveTurn, ending?: TurnEnding, confirmedIdle?: boolean): void
  requireAction(active: ActiveTurn, requests: PendingRequest[]): void
  /** The turn waits on a prompt no client here can answer. */
  awaitStop(active: ActiveTurn): void
  fail(active: ActiveTurn, failure: TurnFailure): void
  detach(active: ActiveTurn, failure: DetachedTurnFailure): void
  settle(active: ActiveTurn): void
  /** Publishes one event of the run; false once nothing more is published. */
  emit(active: ActiveTurn, event: TurnEvent): boolean
  /** Keeps a report of a child the run announced, for a reload to replay. */
  recordChild(
    active: ActiveTurn,
    report: HermesChildReport,
    parent?: string
  ): void
  /** A child the run followed ended: a background run following none ends. */
  childEnded(active: ActiveTurn): void
}

/**
 * End a turn that must be reconciled with Hermes history. Every such path
 * publishes the same failure, so the log line names which one decided it.
 */
export function failReset(
  host: TurnEngineHost,
  active: ActiveTurn,
  reason: string
) {
  if (active.terminal) return
  host.log.warn(
    {
      sessionId: active.scope.providerSessionId,
      reason,
    },
    TURN_RESET_LOG
  )
  host.fail(active, TURN_FAILURES.resetRequired)
}

/** A promise and its resolver: the one shape for AOS' own settlement edges. */
export function deferred<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((settle) => {
    resolve = settle
  })
  return { promise, resolve }
}

function turnSettlement() {
  const { promise, resolve } = deferred()
  return { settled: promise, resolveSettled: resolve }
}

/** The streaming state of one assistant generation; a sealed one starts over. */
export function generationState(media: HermesMediaOptions) {
  return {
    textStarted: false,
    streamedText: "" as string | undefined,
    mediaFilter: new HermesMediaTextFilter(media),
    streamedReasoning: "",
  }
}

export function createActiveTurn(
  scope: HermesTurnScope,
  turnId: string,
  media: HermesMediaOptions
): ActiveTurn {
  return {
    scope,
    turnId,
    queue: startedTurnQueue(),
    unsubscribe: () => undefined,
    epoch: "",
    lastSeen: 0,
    responses: 0,
    toolsDone: false,
    callsOpen: false,
    steered: false,
    generation: 0,
    ...generationState(media),
    tools: new Map(),
    turn: "open",
    errorObserved: false,
    redirect: { chain: false, pending: false },
    inserted: new Set(),
    stopping: false,
    uncertain: false,
    detached: false,
    terminal: false,
    awaitingStart: false,
    resumedInteraction: false,
    terminals: new Map(),
    children: new Map(),
    followed: new Set(),
    compaction: { count: 0 },
    ...turnSettlement(),
  }
}

export function safelyUnsubscribe(unsubscribe: (() => void) | undefined) {
  try {
    unsubscribe?.()
  } catch {
    // Native cleanup errors are intentionally not exposed across the gateway.
  }
}

/** Hermes' status, or `undefined` when the read itself failed. */
export async function readStatus(
  host: TurnEngineHost,
  scope: HermesTurnScope
): Promise<HermesNativeStatus | undefined> {
  try {
    return await host.native.status(scope)
  } catch {
    return undefined
  }
}

/**
 * Hermes has no turn left to run: either it reports the Session idle or it no
 * longer lists it at all. An absent Session is never evidence of anything else.
 */
export function settledStatus(status: HermesNativeStatus) {
  return status === "idle" || status === "absent"
}
