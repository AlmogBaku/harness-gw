import { createHash } from "node:crypto"
import { z } from "zod"

import {
  backoffDelay,
  createOwner,
  defaultClock,
  fromAbortable,
  ownerSetup,
  type Clock,
  type Logger,
  type Owner,
} from "../../../lifecycle"
import {
  TurnEventKind,
  TurnInputSchema,
  isRepliesTurn,
  type PendingRequest,
  type PromptTurnInput,
  type RequestReply,
  type TurnEvent,
  type TurnInput,
} from "../../core/events"
import type { McpToolNames } from "../../mcp-apps/tool-names"

import {
  ServerTurnConflictError,
  ServerTurnUncertainError,
  type RecoveryRequest,
  type ServerTurnEngine,
  type ServerTurnHandle,
  type ServerTurnListener,
  type ServerAttachmentStage,
  type SessionScope,
} from "../../core/runtime"
import {
  OpenCodeClientError,
  OpenCodeMutationUncertainError,
  type OpenCodeClient,
  type OpenCodeSessionEvents,
} from "./client"
import {
  OpenCodeEventProjector,
  OpenCodeEventValidationError,
  occurredAt,
  openCodePrompt,
  validateOpenCodeHistoryEvent,
  validateOpenCodeLiveEvent,
  type OpenCodeOpening,
  type ValidatedOpenCodeEvent,
} from "./events"
import { openCodePromptFiles } from "./content"
import { OpenCodeLink, followStream } from "./link"
import { OpenCodePromptQueue } from "./prompt-queue"

const MAX_HISTORY_PAGES = 1_000
const MAX_USER_TURN_BYTES = 1024 * 1024
const DEFAULT_MAX_QUEUE_EVENTS = 2_048
const DEFAULT_MAX_BUFFERED_EVENTS = 1_024
const DEFAULT_WAIT_RETRY_MS = 250

export type OpenCodeBoundReplies = Readonly<{
  /** Reads and binds the complete authoritative pending interaction batch. */
  discover?(scope: SessionScope): Promise<readonly PendingRequest[] | undefined>
  /** Must prove every reply is still bound to a pending native interaction. */
  validate(scope: SessionScope, replies: readonly RequestReply[]): Promise<void>
  /** Performs exactly one native 204 mutation after observation is attached. */
  dispatch(scope: SessionScope, replies: readonly RequestReply[]): Promise<void>
}>

type OpenCodeTurnClient = Readonly<{
  sessions: Pick<
    OpenCodeClient["sessions"],
    "get" | "active" | "history" | "events" | "prompt" | "interrupt" | "wait"
  >
  events: OpenCodeClient["events"]
  credentialRefused: OpenCodeClient["credentialRefused"]
}>

export type OpenCodeTurnEngineOptions = Readonly<{
  logger: Logger
  clock?: Clock
  replies?: OpenCodeBoundReplies
  maxQueueEvents?: number
  maxBufferedEvents?: number
  waitRetryMs?: number
  /** Keyed by Agent; a turn reads the names its Agent last loaded. */
  mcpToolNames?: McpToolNames
}>

type ActiveTurn = {
  key: string
  scope: SessionScope
  projector: OpenCodeEventProjector
  queue: EventQueue
  controller: AbortController
  source?: OpenCodeSessionEvents
  sourceAborted: boolean
  buffer: Map<number, ValidatedOpenCodeEvent>
  ready: boolean
  segmentClosed: boolean
  nativeTerminal: boolean
  abandoned: boolean
  reconciling: boolean
  reconcileAgain: boolean
  /** The prompt that opened the turn; none for one an answer continues. */
  opening?: OpenCodeOpening
  /** The log named the opening prompt, so the turn is known to be OpenCode's. */
  openingObserved: boolean
  /** Resolves with the id OpenCode keeps the opening prompt under. */
  stored: PromiseWithResolvers<string>
  /** The last event before the turn failed; what follows is not the turn's. */
  failedAt?: number
  /**
   * The questions and permissions the native turn blocks on inside itself:
   * the run keeps its stream while OpenCode waits, and runs on once they end.
   */
  waitingOn?: Set<string>
  /** Every request the run presented, so none is presented twice. */
  presented: Set<string>
  /** Called once OpenCode ends every request of the wait without an answer. */
  resumed?: () => void
  settle(): void
  settled: Promise<void>
  nativeSettlement: ScopedNativeSettlement
}

/** The server events that ask or end a Session's question or permission. */
const REQUEST_EVENTS = new Set([
  "question.v2.asked",
  "question.v2.replied",
  "question.v2.rejected",
  "permission.v2.asked",
  "permission.v2.replied",
])

type Settlement = Readonly<{
  settled: Promise<void>
  settle(): void
  readonly done: boolean
}>

type ScopedNativeSettlement = Settlement & {
  key: string
  scope: SessionScope
  /** Polls until the native Session idles, once a Stop left it running. */
  monitor?: RetryOwner
  stopRequested: boolean
}

/** One retry loop's steps. */
type RetryLoop = Readonly<{
  /** One try; `recovered` restarts the backoff once it has made progress. */
  attempt(signal: AbortSignal, recovered: () => void): Promise<void>
  /** Runs when each backoff ends, before the next attempt; never rejects. */
  poll?(): Promise<void>
}>

/**
 * Runs `loop` until disposed, backing off after every attempt: `baseMs` once
 * it recovered, doubling with each failure since up to 16 times that, with
 * full jitter.
 */
function retryMachine(
  id: string,
  loop: RetryLoop,
  logger: Logger,
  clock: Clock,
  baseMs: number
) {
  let failures = 0
  const actors = {
    attempt: fromAbortable((signal) =>
      loop.attempt(signal, () => {
        failures = 0
      })
    ),
    poll: fromAbortable(async () => loop.poll?.()),
  }
  return ownerSetup("turn", logger, clock, actors)
    .extend({
      delays: {
        retry: () => backoffDelay(failures, { baseMs, capMs: baseMs * 16 }),
      },
    })
    .createMachine({
      id,
      context: { generation: 0 },
      initial: "attempting",
      states: {
        attempting: {
          invoke: {
            src: "attempt",
            onDone: "backing-off",
            onError: {
              target: "backing-off",
              actions: () => {
                failures += 1
              },
            },
          },
        },
        "backing-off": {
          after: {
            retry: [
              { guard: () => loop.poll !== undefined, target: "polling" },
              { target: "attempting" },
            ],
          },
        },
        polling: {
          invoke: { src: "poll", onDone: "attempting", onError: "attempting" },
        },
      },
    })
}

type RetryOwner = Owner<ReturnType<typeof retryMachine>>

class EventQueue implements AsyncIterable<TurnEvent> {
  readonly #values: TurnEvent[] = []
  readonly #waiters: Array<() => void> = []
  readonly #maximum: number
  #closed = false

  constructor(maximum: number) {
    this.#maximum = maximum
  }

  push(event: TurnEvent) {
    if (this.#closed) return true
    if (this.#values.length >= this.#maximum) return false
    this.#values.push(event)
    this.#waiters.shift()?.()
    return true
  }

  resetWith(event: TurnEvent) {
    if (this.#closed) return
    const started = this.#values.find(
      (value) => value.kind === TurnEventKind.TurnStarted
    )
    this.#values.length = 0
    if (started && this.#maximum > 1) this.#values.push(started)
    this.#values.push(event)
    this.close()
  }

  close() {
    if (this.#closed) return
    this.#closed = true
    for (const wake of this.#waiters.splice(0)) wake()
  }

  async *[Symbol.asyncIterator]() {
    while (true) {
      const value = this.#values.shift()
      if (value) {
        yield value
        continue
      }
      if (this.#closed) return
      await new Promise<void>((resolve) => this.#waiters.push(resolve))
    }
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return
  return value as Record<string, unknown>
}

function integer(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined
}

/** Where a recovery continues an OpenCode run: its epoch and last event seen. */
const OpenCodePositionSchema = z.object({
  epoch: z.string(),
  lastSeen: z.number().int().nonnegative(),
})
type OpenCodePosition = z.infer<typeof OpenCodePositionSchema>

/** The opaque token a handle names its position by; only this adapter reads it. */
export const openCodeRecoveryToken = {
  mint: (position: OpenCodePosition) => JSON.stringify(position),
  read: (token: string | undefined) =>
    token === undefined
      ? undefined
      : OpenCodePositionSchema.parse(JSON.parse(token)),
}

function positiveInteger(value: unknown, fallback: number) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : fallback
}

type PromptFiles = ReturnType<typeof openCodePromptFiles>

function stagedFiles(stage: ServerAttachmentStage | undefined): PromptFiles {
  if (!stage) return undefined
  try {
    return openCodePromptFiles(stage)
  } catch {
    throw new Error("OpenCode attachment stage is invalid")
  }
}

/** A prompt whose answer was lost may stand; any other failure is itself. */
function promptFailure(error: unknown) {
  if (!(error instanceof OpenCodeMutationUncertainError)) return error
  const uncertain = new ServerTurnUncertainError()
  uncertain.cause = error
  return uncertain
}

function validateInput(candidate: TurnInput) {
  const input = TurnInputSchema.parse(candidate)
  return isRepliesTurn(input)
    ? { input, replies: input.replies, text: undefined }
    : { input, ...validatePrompt(input) }
}

function validatePrompt(input: PromptTurnInput) {
  // OpenCode has no Edit or Retry, and a turn is one bounded prompt: anything
  // else is the caller's mistake, not an outage.
  const text = input.prompt
  if (
    input.rewindSourceId !== undefined ||
    !text ||
    new TextEncoder().encode(text).byteLength > MAX_USER_TURN_BYTES
  )
    throw new OpenCodeClientError("invalid_request")
  return { text }
}

/**
 * The id a turn's prompt is stored under. OpenCode takes only `msg_` ids and
 * orders by its own log, never by id, so it is derived from the turn: a send
 * whose answer was lost is found again without any record of it.
 */
function admissionId(scope: SessionScope, turnId: string) {
  const digest = createHash("sha256")
    .update(scope.providerSessionId)
    .update("\0")
    .update(turnId)
    .digest("hex")
  return `msg_${digest}`
}

function validateSessionOwner(value: unknown, scope: SessionScope) {
  const session = record(value)
  if (!session || typeof session.id !== "string")
    throw new OpenCodeClientError("invalid_response")
  if (session.id !== scope.providerSessionId || session.agent !== scope.agentId)
    throw new Error("Session does not belong to this Agent")
}

/** Whether OpenCode's running set, as `session.active` answers it, names it. */
export function isSessionActive(value: unknown, sessionId: string) {
  const envelope = record(value)
  const active = record(envelope?.data)
  if (!active) throw new OpenCodeClientError("invalid_response")
  if (!Object.hasOwn(active, sessionId)) return false
  const status = record(active[sessionId])
  if (!status || status.type !== "running")
    throw new OpenCodeClientError("invalid_response")
  return true
}

function validateAdmission(
  value: unknown,
  expected: Readonly<{
    id: string
    sessionId: string
    text: string
  }>
) {
  const envelope = record(value)
  const admission = record(envelope?.data)
  const prompt = record(admission?.prompt)
  if (
    !admission ||
    integer(admission.admittedSeq) === undefined ||
    admission.id !== expected.id ||
    admission.sessionID !== expected.sessionId ||
    (admission.delivery !== "queue" && admission.delivery !== "steer") ||
    typeof admission.timeCreated !== "number" ||
    !Number.isFinite(admission.timeCreated) ||
    !prompt ||
    prompt.text !== expected.text
  )
    throw new OpenCodeMutationUncertainError()
  return admission
}

function historyPage(value: unknown) {
  const page = record(value)
  if (!page || !Array.isArray(page.data) || typeof page.hasMore !== "boolean")
    throw new OpenCodeClientError("invalid_response")
  return { data: page.data, hasMore: page.hasMore }
}

function settlement(): Settlement {
  let resolve!: () => void
  let done = false
  const settled = new Promise<void>((next) => {
    resolve = next
  })
  return {
    settled,
    get done() {
      return done
    },
    settle: () => {
      if (done) return
      done = true
      resolve()
    },
  }
}

function turnKey(scope: SessionScope) {
  return `${scope.agentId}\0${scope.providerSessionId}`
}

/**
 * The index of the insertion that opened the log's latest work, after seq
 * `after`. OpenCode inserts what waited together, so the first of them did.
 */
function latestOpening(log: readonly ValidatedOpenCodeEvent[], after: number) {
  let opening = -1
  for (let index = log.length - 1; index >= 0; index -= 1) {
    const event = log[index]!
    if (event.seq <= after) break
    const prompt = openCodePrompt(event)
    if (prompt?.inserted) opening = index
    else if (!prompt && opening >= 0) break
  }
  return opening
}

/** What a Session's turn subscription and its runs tell each other. */
type TurnWatch = {
  /** The last event of the last turn that ended, which none after replays. */
  endedAt: number
}

export class OpenCodeTurnEngine implements ServerTurnEngine {
  readonly #client: OpenCodeTurnClient
  readonly #options: OpenCodeTurnEngineOptions
  readonly #turns = new Map<string, ActiveTurn>()
  readonly #nativeSettlements = new Map<string, ScopedNativeSettlement>()
  /**
   * The admission each Session's latest gateway start submits, recorded before the
   * submit so neither a turn subscription nor a discovery takes it for a
   * foreign turn.
   */
  readonly #ownAdmissions = new Map<string, string>()
  /**
   * The admission each Session's latest start may have stored, its answer
   * lost. The coordinator holds that turn uncertain and asks `recover` for
   * it, so it is no longer own: a discovery or a turn subscription adopts it
   * once nothing reconciles it, rather than leaving it orphaned.
   */
  readonly #uncertainAdmissions = new Map<string, string>()
  /** The prompt that opened each Session's latest discovered turn. */
  readonly #adoptedAdmissions = new Map<
    string,
    Readonly<{ turnId: string; opening: OpenCodeOpening }>
  >()
  /** Each Session's turn subscription, for as long as it is held. */
  readonly #watches = new Map<string, TurnWatch>()
  readonly #maxQueueEvents: number
  readonly #maxBufferedEvents: number
  readonly #waitRetryMs: number
  readonly #logger: Logger
  readonly #clock: Clock
  /** Every retry loop still running, which close disposes. */
  readonly #owners = new Set<RetryOwner>()
  #closed = false
  /** OpenCode's link, as each Session's foreign-turn watch meets it. */
  readonly link: OpenCodeLink
  readonly queue: OpenCodePromptQueue

  constructor(client: OpenCodeTurnClient, options: OpenCodeTurnEngineOptions) {
    this.#client = client
    this.#options = options
    this.#logger = options.logger
    this.#clock = options.clock ?? defaultClock
    this.link = new OpenCodeLink({
      logger: this.#logger,
      clock: this.#clock,
      credentialRefused: () => client.credentialRefused(),
    })
    this.queue = new OpenCodePromptQueue({
      client,
      link: this.link,
      readLog: (scope, signal) =>
        this.#readHistory(scope.providerSessionId, undefined, signal),
      promptId: (scope, input) => admissionId(scope, input.turnId),
      submit: async (scope, input, stage, signal) => {
        const { text } = validatePrompt(input)
        const files = stagedFiles(stage)
        await this.#verifyOwnership(scope, signal)
        const id = admissionId(scope, input.turnId)
        try {
          const admission = await this.#submit(scope, id, text, files, signal)
          return admission.promotedSeq !== undefined
        } catch (error) {
          throw promptFailure(error)
        }
      },
      opens: (scope, id) => {
        const key = turnKey(scope)
        return (
          this.#ownAdmissions.get(key) === id ||
          this.#uncertainAdmissions.get(key) === id
        )
      },
    })
    this.#maxQueueEvents = positiveInteger(
      options.maxQueueEvents,
      DEFAULT_MAX_QUEUE_EVENTS
    )
    this.#maxBufferedEvents = positiveInteger(
      options.maxBufferedEvents,
      DEFAULT_MAX_BUFFERED_EVENTS
    )
    this.#waitRetryMs = positiveInteger(
      options.waitRetryMs,
      DEFAULT_WAIT_RETRY_MS
    )
  }

  /** The per-Session records held; none once every turn has settled. */
  get retainedRecords() {
    return (
      this.#turns.size +
      this.#nativeSettlements.size +
      this.#ownAdmissions.size +
      this.#uncertainAdmissions.size +
      this.#adoptedAdmissions.size +
      this.#watches.size +
      this.queue.size
    )
  }

  /** Stops every watch and retry loop, so no timer of this engine fires again. */
  close() {
    this.#closed = true
    this.queue.close()
    this.link.close()
    for (const owner of [...this.#owners]) owner.dispose()
  }

  /** Starts one retry loop owned by this engine; none once it is closed. */
  #retry(scope: SessionScope, id: string, loop: RetryLoop) {
    if (this.#closed) return undefined
    const owner = createOwner(
      retryMachine(id, loop, this.#logger, this.#clock, this.#waitRetryMs),
      {
        logger: this.#logger,
        clock: this.#clock,
        bindings: { agentId: scope.agentId, sessionId: scope.sessionId },
      }
    )
    this.#owners.add(owner)
    owner.stack.defer(() => this.#owners.delete(owner))
    return owner
  }

  async discover(scope: SessionScope, turnId: string) {
    await this.#verifyOwnership(scope)
    return (
      (await this.#discoverWait(scope)) ??
      (await this.#discoverRun(scope, turnId))
    )
  }

  /**
   * Adopts running work this engine did not start, projected from the prompt
   * that opened it: another client's, or one that waited behind a turn that
   * ended first.
   */
  async #discoverRun(scope: SessionScope, turnId: string) {
    if (!(await this.#active(scope.providerSessionId))) return undefined
    const key = turnKey(scope)
    const own = this.#turns.get(key)
    if (own && this.#isOwn(own) && own.failedAt === undefined) return undefined
    const log = await this.#readHistory(scope.providerSessionId)
    const index = latestOpening(
      log,
      Math.max(this.#watches.get(key)?.endedAt ?? -1, own?.failedAt ?? -1)
    )
    const id = log[index]?.data.messageID as string | undefined
    if (id === undefined) return undefined
    // The turn that failed before it is over, so it owns the Session no more.
    this.#ownAdmissions.delete(key)
    // Its sender already shows a prompt this engine sent as a turn's own.
    const announced = this.#uncertainAdmissions.get(key) !== id
    if (!announced) this.#uncertainAdmissions.delete(key)
    const opening = { id, announced }
    this.#adoptedAdmissions.set(key, { turnId, opening })
    const handle = await this.#recoverRun(scope, undefined, opening)
    // An insertion keeps the time its prompt was sent, however long it waited:
    // the work began no earlier than anything before it in the log.
    const startedAt = occurredAt({
      timestamp: log
        .slice(0, index + 1)
        .reduce(
          (latest, { data }) => Math.max(latest, data.timestamp as number),
          0
        ),
    })
    return {
      handle,
      state: "running" as const,
      fromStart: true,
      ...(startedAt === undefined ? {} : { startedAt: Date.parse(startedAt) }),
    }
  }

  /**
   * Watches one Session's native log from its tail on OpenCode's link, which
   * redials it after a drop and stops once the Session is gone or OpenCode
   * refuses the password. A turn begins as OpenCode inserts its prompt; it is
   * foreign unless this engine sent that prompt to open it, or a turn already
   * followed takes it in.
   */
  subscribeTurns(scope: SessionScope, listener: ServerTurnListener) {
    const key = turnKey(scope)
    const sessionId = scope.providerSessionId
    const watch: TurnWatch = { endedAt: -1 }
    this.#watches.set(key, watch)
    // The log only grows, so the last insertion considered dedupes repeats.
    let considered = -1
    const consider = (event: ValidatedOpenCodeEvent | undefined) => {
      const prompt = event && openCodePrompt(event)
      if (!prompt?.inserted || event!.seq <= considered) return
      considered = event!.seq
      const run = this.#turns.get(key)
      if (prompt.id === this.#ownAdmissions.get(key)) return
      if (run && !run.segmentClosed) return
      listener.onTurn()
    }
    const dial = async (
      signal: AbortSignal,
      lost: (cause: unknown) => void
    ) => {
      const history = await this.#readHistory(sessionId, undefined, signal)
      const tail = history.at(-1)?.seq ?? -1
      const source = await this.#client.sessions.events(sessionId, {
        ...(tail < 0 ? {} : { after: String(tail) }),
        signal,
      })
      try {
        // A turn that started while the watch was down is announced now.
        if (await this.#active(sessionId, signal)) {
          const caughtUp = await this.#readHistory(sessionId, tail, signal)
          signal.throwIfAborted()
          const log = [...history, ...caughtUp]
          consider(log[latestOpening(log, watch.endedAt)])
        }
      } catch (error) {
        source.abort()
        throw error
      }
      return followStream(
        source,
        (value) => consider(validateOpenCodeLiveEvent(value, sessionId)),
        lost
      )
    }
    const stop = this.link.watch({
      dial,
      onError: (cause) => listener.onError(cause),
      bindings: {
        link: "turn-subscription",
        agentId: scope.agentId,
        sessionId: scope.sessionId,
      },
    })
    return () => {
      stop()
      if (this.#watches.get(key) === watch) this.#watches.delete(key)
    }
  }

  async #discoverWait(scope: SessionScope) {
    const replies = this.#options.replies
    if (!replies?.discover) return undefined
    const history = await this.#readHistory(scope.providerSessionId)
    const after = history.at(-1)?.seq ?? -1
    const controller = new AbortController()
    let source: OpenCodeSessionEvents | undefined
    let observation: Promise<void> | undefined
    let observationFailed = false
    let observationFailure: unknown
    let reading = false
    let dirty: boolean
    try {
      source = await this.#client.sessions.events(scope.providerSessionId, {
        ...(after < 0 ? {} : { after: String(after) }),
        signal: controller.signal,
      })
      observation = (async () => {
        try {
          for await (const value of source!) {
            validateOpenCodeLiveEvent(value, scope.providerSessionId)
            if (reading) dirty = true
          }
          if (!controller.signal.aborted)
            throw new OpenCodeClientError("unavailable")
        } catch (error) {
          if (controller.signal.aborted) return
          observationFailed = true
          observationFailure = error
        }
      })()
      let discovered: readonly PendingRequest[] | undefined
      do {
        dirty = false
        reading = true
        try {
          discovered = await replies.discover(scope)
        } finally {
          reading = false
        }
        if (observationFailed) throw observationFailure
      } while (dirty)
      if (!discovered?.length) return undefined
      const requests = structuredClone([...discovered])
      const events: TurnEvent[] = [
        { kind: TurnEventKind.TurnStarted },
        { kind: TurnEventKind.TurnRequiresAction, requests },
      ]
      let interrupted = false
      return {
        state: "waiting-for-input" as const,
        requests,
        handle: {
          events: (async function* () {
            yield* events
          })(),
          settled: Promise.resolve(),
          // Stop interrupts the waiting turn once, then rechecks it: the wait
          // is over only once OpenCode reports the Session idle.
          stop: async () => {
            if (!interrupted) {
              await this.#client.sessions.interrupt(scope.providerSessionId)
              interrupted = true
            }
            try {
              if (!(await this.#active(scope.providerSessionId)))
                return "idle" as const
            } catch {
              // A failed status read cannot prove the Session idle.
            }
            return "stopping" as const
          },
          // A restored wait was never streamed, so it holds no native position
          // a later recovery could continue from.
          recoveryPosition: () => undefined,
        },
      }
    } finally {
      controller.abort()
      source?.abort()
      await observation
    }
  }

  async start(
    scope: SessionScope,
    candidate: TurnInput,
    stage?: ServerAttachmentStage,
    signal?: AbortSignal
  ): Promise<ServerTurnHandle> {
    const { input, replies, text } = validateInput(candidate)
    // Warm the MCP tool names while the turn is admitted, so its first tool
    // call already reads under its canonical name.
    this.#options.mcpToolNames
      ?.load(scope.agentId)
      .catch((err: unknown) =>
        this.#logger.warn(
          { err, agentId: scope.agentId },
          "opencode.mcp-tool-names.load_failed"
        )
      )
    const files = stagedFiles(stage)
    await this.#verifyOwnership(scope, signal)

    if (replies) {
      if (!this.#options.replies)
        throw new Error("OpenCode interaction replies are unavailable")
      await this.#options.replies.validate(scope, replies)
      // OpenCode holds its turn open on its own request, so the answer
      // continues the run that asked it.
      const kept = this.#turns.get(turnKey(scope))
      if (kept?.waitingOn) return this.#answer(kept, replies)
    } else if (await this.#active(scope.providerSessionId, signal)) {
      // OpenCode works on a turn the gateway has not met, so the coordinator
      // hands the prompt to that work instead (`queue`).
      throw new ServerTurnConflictError()
    }

    const before = await this.#readHistory(
      scope.providerSessionId,
      undefined,
      signal
    )
    const baseline = before.at(-1)?.seq ?? -1
    const opening = replies
      ? undefined
      : { id: admissionId(scope, input.turnId), announced: false }
    const run = this.#createRun(scope, baseline, opening)

    try {
      await this.#attach(run, baseline)

      // Observation is already draining while this second authoritative read
      // closes the history-to-subscription window.
      const caughtUp = await this.#readHistory(
        scope.providerSessionId,
        baseline,
        signal
      )
      if (caughtUp.length) {
        if (!replies && caughtUp.some(openCodePrompt))
          throw new ServerTurnConflictError()
        const next = caughtUp.at(-1)!.seq
        run.projector = this.#projector(scope, next, opening)
        this.#discardBufferedThrough(run, next)
      }
      if (run.segmentClosed)
        throw new Error("OpenCode observation failed before turn mutation")

      if (!opening) {
        await this.#options.replies!.dispatch(scope, replies!)
      } else {
        this.#ownAdmissions.set(run.key, opening.id)
        this.#uncertainAdmissions.delete(run.key)
        try {
          const after = run.projector.recoveryPosition().lastSeen
          const { admittedSeq } = await this.#submit(
            scope,
            opening.id,
            text!,
            files,
            signal
          )
          // An older admission is an earlier send's, which nothing runs now.
          if ((admittedSeq as number) <= after)
            throw new OpenCodeMutationUncertainError()
        } catch (error) {
          throw this.#promptFailed(run, error)
        }
      }
      run.ready = true
    } catch (error) {
      this.#abandon(run)
      throw error
    }
    // OpenCode stored the prompt, or took the replies, within its answer, so
    // the start stands whatever follows: a failed read ends this segment
    // instead, which the coordinator reconciles.
    try {
      await this.#reconcile(run)
    } catch (error) {
      this.#reconciliationFailed(run, error)
    }
    if (!run.nativeTerminal) this.#watchWait(run)
    return this.#handle(run)
  }

  /**
   * Hands OpenCode one prompt under `id`, resolving with its admission once it
   * is stored. No delivery is named, so OpenCode treats it as it does by
   * default: idle, it runs it; at work, it inserts it at the next step.
   */
  async #submit(
    scope: SessionScope,
    id: string,
    text: string,
    files: PromptFiles,
    signal?: AbortSignal
  ) {
    const acknowledgement = await this.#client.sessions.prompt(
      scope.providerSessionId,
      {
        id,
        prompt: { text, ...(files ? { files: [...files] } : {}) },
        resume: true,
      },
      signal
    )
    return validateAdmission(acknowledgement, {
      id,
      sessionId: scope.providerSessionId,
      text,
    })
  }

  /** Whether this engine started the run, and nothing has ended it yet. */
  #isOwn(run: ActiveTurn) {
    return (
      run.opening !== undefined &&
      this.#ownAdmissions.get(run.key) === run.opening.id
    )
  }

  /**
   * A prompt whose answer was lost may still have been stored, so its start
   * is uncertain, which the coordinator reconciles through `recover`. Its
   * admission is no longer own until a recovery finds it.
   */
  #promptFailed(run: ActiveTurn, error: unknown) {
    if (!(error instanceof OpenCodeMutationUncertainError)) return error
    if (this.#isOwn(run)) this.#ownAdmissions.delete(run.key)
    this.#uncertainAdmissions.set(run.key, run.opening!.id)
    return promptFailure(error)
  }

  /**
   * A recovery found the admission an uncertain start submitted, so the turn
   * is the one this engine started: own again while it runs, as any other.
   */
  #confirmLanded(run: ActiveTurn) {
    if (this.#uncertainAdmissions.get(run.key) !== run.opening?.id) return
    this.#uncertainAdmissions.delete(run.key)
    if (!run.nativeTerminal) this.#ownAdmissions.set(run.key, run.opening!.id)
  }

  async recover(
    scope: SessionScope,
    request: RecoveryRequest
  ): Promise<ServerTurnHandle> {
    if (request.sessionId !== scope.sessionId)
      throw new Error(
        "The reconnect position is not authorized for this Session"
      )
    await this.#verifyOwnership(scope)
    const expectedEpoch = `opencode:${scope.providerSessionId}`
    const position = openCodeRecoveryToken.read(request.position)
    if (position && position.epoch !== expectedEpoch)
      throw new Error("The reconnect position is invalid")

    const adopted = this.#adoptedAdmissions.get(turnKey(scope))
    return this.#recoverRun(
      scope,
      position,
      adopted?.turnId === request.turnId
        ? adopted.opening
        : { id: admissionId(scope, request.turnId), announced: false }
    )
  }

  async #recoverRun(
    scope: SessionScope,
    position: OpenCodePosition | undefined,
    opening: OpenCodeOpening
  ): Promise<ServerTurnHandle> {
    const requestedAfter = position?.lastSeen ?? -1
    const run = this.#createRun(scope, requestedAfter, opening)

    try {
      // Start consuming immediately. The bounded buffer remains live while the
      // complete authoritative log is read and the requested interval located.
      await this.#attach(run, requestedAfter)
      const all = await this.#readHistory(scope.providerSessionId)
      // An adopted turn begins where its prompt entered; one this engine sent
      // begins where OpenCode took it, which nothing else ran before.
      const first = all.find((event) => {
        const prompt = openCodePrompt(event)
        return (
          prompt?.id === opening.id && (prompt.inserted || !opening.announced)
        )
      })
      if (!first)
        throw new Error("OpenCode stable prompt admission was not found")
      const start = first.seq - 1
      const reached = position?.lastSeen ?? start
      if (reached < start || reached > all.at(-1)!.seq)
        throw new Error("The reconnect position is outside this native run")

      run.projector = this.#projector(scope, start, opening)
      this.#discardBufferedThrough(run, reached)
      for (const event of all) {
        if (event.seq <= start) continue
        if (event.seq <= reached)
          this.#publish(run, run.projector.reconstructValidated(event))
        else if (!run.buffer.has(event.seq)) run.buffer.set(event.seq, event)
      }
      run.ready = true

      await this.#reconcile(run)
      if (!run.nativeTerminal) this.#watchWait(run)
      this.#confirmLanded(run)
      return this.#handle(run)
    } catch (error) {
      this.#abandon(run)
      throw error
    }
  }

  #createRun(
    scope: SessionScope,
    after: number,
    opening?: OpenCodeOpening
  ): ActiveTurn {
    const queue = new EventQueue(this.#maxQueueEvents)
    const segmentSettlement = settlement()
    const key = turnKey(scope)
    let nativeSettlement = this.#nativeSettlements.get(key)
    if (!nativeSettlement) {
      const pending = settlement()
      nativeSettlement = {
        settled: pending.settled,
        settle: pending.settle,
        get done() {
          return pending.done
        },
        key,
        scope,
        stopRequested: false,
      }
      this.#nativeSettlements.set(key, nativeSettlement)
    }
    queue.push({ kind: TurnEventKind.TurnStarted })
    const stored = Promise.withResolvers<string>()
    return {
      key,
      scope,
      projector: this.#projector(scope, after, opening),
      queue,
      controller: new AbortController(),
      sourceAborted: false,
      buffer: new Map(),
      ready: false,
      segmentClosed: false,
      nativeTerminal: false,
      abandoned: false,
      reconciling: false,
      reconcileAgain: false,
      opening,
      openingObserved: opening === undefined,
      stored,
      presented: new Set(),
      settled: segmentSettlement.settled,
      settle: () => {
        // OpenCode keeps a prompt it took under this id even when the segment
        // ends before inserting it, so the id stands either way.
        if (opening) stored.resolve(opening.id)
        segmentSettlement.settle()
      },
      nativeSettlement,
    }
  }

  #projector(scope: SessionScope, after: number, opening?: OpenCodeOpening) {
    const projector = new OpenCodeEventProjector(
      scope.providerSessionId,
      after,
      {
        opening,
        resolveMcpTool: this.#options.mcpToolNames?.resolver(scope.agentId),
      }
    )
    if (this.#nativeSettlements.get(turnKey(scope))?.stopRequested)
      projector.markStopping()
    return projector
  }

  async #attach(run: ActiveTurn, after: number) {
    const prior = this.#turns.get(run.key)
    if (prior && prior !== run) {
      prior.abandoned = true
      prior.controller.abort()
      this.#abortSource(prior)
      this.#segmentFail(
        prior,
        "HGW_CONNECTION_INTERRUPTED",
        "This OpenCode observation was replaced by a newer scoped connection."
      )
    }
    this.#turns.set(run.key, run)
    run.source = await this.#client.sessions.events(
      run.scope.providerSessionId,
      after < 0 ? {} : { after: String(after) }
    )
    this.#pump(run)
  }

  #pump(run: ActiveTurn) {
    ;(async () => {
      try {
        for await (const value of run.source!) {
          if (run.abandoned || run.nativeTerminal) return
          const event = validateOpenCodeLiveEvent(
            value,
            run.scope.providerSessionId
          )
          const existing = run.buffer.get(event.seq)
          if (existing && existing.fingerprint !== event.fingerprint)
            throw new OpenCodeEventValidationError()
          run.buffer.set(event.seq, event)
          if (run.buffer.size > this.#maxBufferedEvents)
            throw new OpenCodeEventValidationError()
          if (run.ready) this.#scheduleReconcile(run)
        }
        if (!run.sourceAborted && !run.abandoned && !run.nativeTerminal)
          this.#segmentFail(
            run,
            "HGW_CONNECTION_INTERRUPTED",
            "The OpenCode connection was interrupted; reconnect to reconcile this turn."
          )
      } catch (error) {
        if (run.sourceAborted || run.abandoned || run.nativeTerminal) return
        this.#segmentFail(
          run,
          error instanceof OpenCodeEventValidationError
            ? "HGW_RESET_REQUIRED"
            : "HGW_CONNECTION_INTERRUPTED",
          error instanceof OpenCodeEventValidationError
            ? "OpenCode history must be reconciled before this turn can continue."
            : "The OpenCode connection was interrupted; reconnect to reconcile this turn."
        )
      }
    })().catch((err: unknown) =>
      this.#logger.error(
        { err, agentId: run.scope.agentId, sessionId: run.scope.sessionId },
        "opencode.turn.pump_failed"
      )
    )
  }

  #scheduleReconcile(run: ActiveTurn) {
    if (run.reconciling) {
      run.reconcileAgain = true
      return
    }
    this.#reconcile(run).catch((error) =>
      this.#reconciliationFailed(run, error)
    )
  }

  async #reconcile(run: ActiveTurn) {
    if (run.abandoned || run.nativeTerminal || !run.ready) return
    if (run.reconciling) {
      run.reconcileAgain = true
      return
    }
    run.reconciling = true
    try {
      do {
        run.reconcileAgain = false
        let cleanIdlePasses = 0
        for (let pass = 0; pass < 3; pass += 1) {
          const before = run.projector.recoveryPosition().lastSeen
          await this.#mergeAuthoritative(run)
          if (run.nativeTerminal) return
          const active = await this.#active(
            run.scope.providerSessionId,
            run.controller.signal
          )
          await this.#mergeAuthoritative(run)
          if (run.nativeTerminal) return
          const after = run.projector.recoveryPosition().lastSeen
          const clean = after === before && run.buffer.size === 0
          cleanIdlePasses = !active && clean ? cleanIdlePasses + 1 : 0
          if (cleanIdlePasses >= 2) {
            this.#finish(run)
            return
          }
          if (active && clean) break
        }
      } while (run.reconcileAgain && !run.nativeTerminal && !run.abandoned)
    } finally {
      run.reconciling = false
    }
  }

  async #mergeAuthoritative(run: ActiveTurn) {
    const after = run.projector.recoveryPosition().lastSeen
    const history = await this.#readHistory(
      run.scope.providerSessionId,
      after,
      run.controller.signal
    )
    const merged = new Map<number, ValidatedOpenCodeEvent>()
    for (const event of history) merged.set(event.seq, event)
    for (const [seq, event] of run.buffer) {
      const existing = merged.get(seq)
      if (existing && existing.fingerprint !== event.fingerprint)
        throw new OpenCodeEventValidationError()
      merged.set(seq, event)
    }
    for (const event of [...merged.values()].sort(
      (left, right) => left.seq - right.seq
    )) {
      if (await this.#opensAfterStop(run, event)) {
        this.#finish(run)
        return
      }
      this.#publish(run, run.projector.acceptValidated(event))
      run.buffer.delete(event.seq)
    }
  }

  /**
   * Whether an insertion opened new work after the turn's Stop. OpenCode ends
   * what it interrupts before it confirms, so a Session still running then
   * runs the prompt that waited, which no Stop asked to end.
   */
  async #opensAfterStop(run: ActiveTurn, event: ValidatedOpenCodeEvent) {
    return (
      run.nativeSettlement.stopRequested &&
      openCodePrompt(event)?.inserted === true &&
      (await this.#active(run.scope.providerSessionId, run.controller.signal))
    )
  }

  async #readHistory(sessionId: string, after?: number, signal?: AbortSignal) {
    const events: ValidatedOpenCodeEvent[] = []
    let cursor = after ?? -1
    for (let pageNumber = 0; pageNumber < MAX_HISTORY_PAGES; pageNumber += 1) {
      const page = historyPage(
        await this.#client.sessions.history(sessionId, {
          ...(cursor < 0 ? {} : { after: cursor }),
          limit: 100,
          ...(signal ? { signal } : {}),
        })
      )
      for (const value of page.data) {
        const event = validateOpenCodeHistoryEvent(value, sessionId)
        if (event.seq !== cursor + 1) throw new OpenCodeEventValidationError()
        events.push(event)
        cursor = event.seq
      }
      if (!page.hasMore) return events
      if (page.data.length === 0 || pageNumber === MAX_HISTORY_PAGES - 1)
        throw new OpenCodeClientError("invalid_response")
    }
    throw new OpenCodeClientError("invalid_response")
  }

  /**
   * Waits natively for the Session to idle, then reconciles, until the run
   * ends; a wait that fails is not trusted, so each backoff ends in another
   * reconcile before the next wait.
   */
  #watchWait(run: ActiveTurn) {
    if (run.nativeTerminal || run.abandoned) return
    const watch = this.#retry(run.scope, "turn-wait", {
      attempt: async (signal, recovered) => {
        await this.#client.sessions.wait(run.scope.providerSessionId, signal)
        recovered()
        await this.#reconcile(run)
      },
      poll: () =>
        this.#reconcile(run).catch((error) =>
          this.#reconciliationFailed(run, error)
        ),
    })
    // A run ends by aborting its controller, which ends its watch too.
    run.controller.signal.addEventListener("abort", () => watch?.dispose(), {
      once: true,
    })
    this.#watchRequests(run)
  }

  /**
   * Follows the server's push for the questions and permissions the run's
   * Session asks, which its durable stream does not carry. OpenCode blocks
   * its turn on each inside the turn, so the run keeps its stream: it pauses
   * at the ask and reads on once the wait ends.
   */
  #watchRequests(run: ActiveTurn) {
    const replies = this.#options.replies
    if (!replies?.discover) return
    const sessionId = run.scope.providerSessionId
    const refresh = async () =>
      this.#pending(run, (await replies.discover!(run.scope)) ?? [])
    const watch = this.#retry(run.scope, "turn-requests", {
      attempt: async (signal, recovered) => {
        const source = await this.#client.events(signal)
        try {
          recovered()
          // What OpenCode asked before the push was open is read here.
          await refresh()
          for await (const event of source)
            if (
              REQUEST_EVENTS.has(event.type) &&
              event.data.sessionID === sessionId
            )
              await refresh()
        } finally {
          source.abort()
        }
      },
    })
    run.controller.signal.addEventListener("abort", () => watch?.dispose(), {
      once: true,
    })
  }

  /** The run meets the requests OpenCode lists as pending for its Session. */
  #pending(run: ActiveTurn, pending: readonly PendingRequest[]) {
    if (run.nativeTerminal || run.abandoned || run.segmentClosed) return
    const open = new Set(pending.map(({ requestId }) => requestId))
    if (run.waitingOn) {
      for (const id of run.waitingOn)
        if (!open.has(id)) run.waitingOn.delete(id)
      if (run.waitingOn.size) return
      // OpenCode ended the wait, answered by no one here.
      run.waitingOn = undefined
      run.resumed?.()
      return
    }
    if ([...open].every((id) => run.presented.has(id))) return
    for (const id of open) run.presented.add(id)
    // A reply answers the whole batch OpenCode lists, so the wait holds it all.
    run.waitingOn = open
    run.queue.push({
      kind: TurnEventKind.TurnRequiresAction,
      requests: structuredClone([...pending]),
    })
    run.queue.push({ kind: TurnEventKind.TurnStarted })
  }

  /** Sends the answers the run waits on; a failed send ends its segment. */
  async #answer(run: ActiveTurn, replies: readonly RequestReply[]) {
    run.waitingOn = undefined
    run.resumed = undefined
    try {
      await this.#options.replies!.dispatch(run.scope, replies)
    } catch {
      this.#segmentFail(
        run,
        "HGW_INTERACTION_FAILED",
        "OpenCode could not apply this interaction response."
      )
    }
    return this.#handle(run)
  }

  #reconciliationFailed(run: ActiveTurn, error: unknown) {
    this.#segmentFail(
      run,
      error instanceof OpenCodeEventValidationError
        ? "HGW_RESET_REQUIRED"
        : "HGW_CONNECTION_INTERRUPTED",
      error instanceof OpenCodeEventValidationError
        ? "OpenCode history must be reconciled before this turn can continue."
        : "The OpenCode connection was interrupted; reconnect to reconcile this turn."
    )
  }

  #handle(run: ActiveTurn): ServerTurnHandle {
    return {
      events: run.queue,
      settled: run.settled,
      stop: () => this.#stop(run),
      recoveryPosition: () =>
        openCodeRecoveryToken.mint(run.projector.recoveryPosition()),
      ...(run.opening ? { stored: run.stored.promise } : {}),
      wait: {
        // OpenCode names its own messages, so a continued turn needs no id.
        continue: () => {
          run.waitingOn = undefined
          run.resumed = undefined
        },
        onResumed: (listener) => {
          // OpenCode may have ended the wait before anyone listened for it.
          if (run.waitingOn) run.resumed = listener
          else listener()
        },
      },
    }
  }

  #publish(
    run: ActiveTurn,
    projection: ReturnType<OpenCodeEventProjector["acceptValidated"]>
  ) {
    if (run.segmentClosed) return
    if (run.opening && projection.promptId === run.opening.id)
      run.openingObserved = true
    if (projection.opened) run.stored.resolve(run.opening!.id)
    for (const event of projection.events) {
      if (!run.queue.push(event)) {
        this.#segmentFail(
          run,
          "HGW_RESET_REQUIRED",
          "The OpenCode event buffer was exceeded; reconnect to reconcile this turn.",
          true
        )
        return
      }
    }
    if (projection.terminal === "error") {
      this.#abortSource(run)
      run.queue.close()
      run.segmentClosed = true
      run.failedAt = run.projector.recoveryPosition().lastSeen
      run.settle()
      this.#forgetAdoption(run)
    }
  }

  #finish(run: ActiveTurn) {
    if (run.nativeTerminal) return
    run.nativeTerminal = true
    this.#settleNative(run.nativeSettlement)
    const watch = this.#watches.get(run.key)
    if (watch)
      watch.endedAt = run.failedAt ?? run.projector.recoveryPosition().lastSeen
    if (this.#isOwn(run)) {
      this.#ownAdmissions.delete(run.key)
      // One stopped before OpenCode inserted it waits from now on.
      this.queue.refresh(run.scope)
    }
    // An open segment ends here, so no redial asks for its adoption again.
    if (!run.segmentClosed) this.#forgetAdoption(run)
    run.controller.abort()
    this.#abortSource(run)
    if (!run.openingObserved) {
      this.#segmentFail(
        run,
        "HGW_RESET_REQUIRED",
        "OpenCode became idle before its stable prompt admission could be reconciled."
      )
      if (this.#turns.get(run.key) === run) this.#turns.delete(run.key)
      return
    }
    if (!run.segmentClosed) {
      this.#publish(run, run.projector.finish())
      run.queue.close()
      run.segmentClosed = true
    }
    run.settle()
    if (this.#turns.get(run.key) === run) this.#turns.delete(run.key)
  }

  /**
   * Frees the adoption `run` recovers once its end is delivered. A turn whose
   * stream failed keeps it, since the redial that recovers it still needs it.
   */
  #forgetAdoption(run: ActiveTurn) {
    if (this.#adoptedAdmissions.get(run.key)?.opening.id === run.opening?.id)
      this.#adoptedAdmissions.delete(run.key)
  }

  #segmentFail(run: ActiveTurn, code: string, message: string, reset = false) {
    if (run.segmentClosed) return
    this.#abortSource(run)
    const events = run.projector.fail(code, message).events
    const failure = events.at(-1)!
    if (reset) {
      run.queue.resetWith(failure)
    } else {
      for (const event of events) {
        if (run.queue.push(event)) continue
        run.queue.resetWith(failure)
        break
      }
      run.queue.close()
    }
    run.segmentClosed = true
    run.settle()
  }

  #abortSource(run: ActiveTurn) {
    if (run.sourceAborted) return
    run.sourceAborted = true
    run.source?.abort()
  }

  #abandon(run: ActiveTurn) {
    run.abandoned = true
    run.controller.abort()
    this.#abortSource(run)
    run.queue.close()
    run.settle()
    if (run.nativeSettlement.stopRequested)
      this.#monitorNativeSettlement(run.nativeSettlement)
    if (this.#turns.get(run.key) === run) this.#turns.delete(run.key)
  }

  #discardBufferedThrough(run: ActiveTurn, seq: number) {
    for (const value of run.buffer.keys())
      if (value <= seq) run.buffer.delete(value)
  }

  async #stop(run: ActiveTurn): Promise<"stopping" | "idle"> {
    if (run.nativeTerminal || run.nativeSettlement.done) return "idle"
    if (run.nativeSettlement.stopRequested) return this.#recheckStop(run)
    await this.#client.sessions.interrupt(run.scope.providerSessionId)
    run.nativeSettlement.stopRequested = true
    if (run.nativeTerminal || run.nativeSettlement.done) return "idle"
    const current = this.#turns.get(run.key)
    if (current?.nativeSettlement === run.nativeSettlement)
      current.projector.markStopping()
    else run.projector.markStopping()
    try {
      await this.#reconcile(run)
    } catch {
      // The interrupt acknowledgement is authoritative. A failed read cannot
      // make this Stop safe to retry or prove the native Session idle.
    }
    if (run.nativeTerminal || run.nativeSettlement.done) return "idle"
    this.#monitorNativeSettlement(run.nativeSettlement)
    return "stopping"
  }

  async #recheckStop(run: ActiveTurn): Promise<"stopping" | "idle"> {
    if (run.nativeTerminal || run.nativeSettlement.done) return "idle"
    try {
      if (!(await this.#active(run.scope.providerSessionId))) {
        const current = this.#turns.get(run.key)
        if (current && !current.abandoned) this.#finish(current)
        else this.#settleNative(run.nativeSettlement)
        return "idle"
      }
    } catch {
      // An unavailable status read cannot prove idle or justify another
      // interrupt after the original mutation was acknowledged.
    }
    this.#monitorNativeSettlement(run.nativeSettlement)
    return "stopping"
  }

  async #verifyOwnership(scope: SessionScope, signal?: AbortSignal) {
    validateSessionOwner(
      await this.#client.sessions.get(scope.providerSessionId, signal),
      scope
    )
  }

  async #active(sessionId: string, signal?: AbortSignal) {
    return isSessionActive(
      await this.#client.sessions.active(signal),
      sessionId
    )
  }

  #settleNative(settlement: ScopedNativeSettlement) {
    settlement.settle()
    settlement.monitor?.dispose()
    if (this.#nativeSettlements.get(settlement.key) === settlement)
      this.#nativeSettlements.delete(settlement.key)
  }

  #monitorNativeSettlement(settlement: ScopedNativeSettlement) {
    if (settlement.done || settlement.monitor) return
    settlement.monitor = this.#retry(settlement.scope, "turn-settlement", {
      attempt: async (signal, recovered) => {
        const current = this.#turns.get(settlement.key)
        if (current && !current.abandoned) await this.#reconcile(current)
        else if (
          !(await this.#active(settlement.scope.providerSessionId, signal))
        )
          this.#settleNative(settlement)
        recovered()
      },
    })
  }
}
