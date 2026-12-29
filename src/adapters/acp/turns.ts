import {
  methods,
  RequestError,
  type SessionUpdate,
} from "@agentclientprotocol/sdk/experimental/v2/unstable"

import type { Clock, Logger } from "../../../lifecycle"
import {
  ChildSessionStatus,
  isChildTurnEvent,
  isRepliesTurn,
  TurnEventKind,
  withoutOutput,
  type PromptTurnInput,
  type RequestReply,
  type TurnEvent,
  type TurnInput,
} from "../../core/events"
import type { SessionNotice } from "../../core/member"
import {
  ServerRequestStaleError,
  ServerTurnConflictError,
  ServerTurnSteerUncertainError,
  ServerTurnSteerUnavailableError,
  ServerTurnStopNotDispatchedError,
  ServerTurnUncertainError,
  type RecoveryRequest,
  type ServerAttachmentStage,
  type ServerTurnEngine,
  type ServerTurnHandle,
  type ServerTurnListener,
  type SessionScope,
} from "../../core/runtime"
import { storageReceipt } from "../../core/storage-receipt"
import type { AgentAsk, AgentConnection, OpenSession } from "./agent-connection"
import { promptBlocks } from "./attachments"
import { AcpRuntimeError } from "./failures"
import { LiveTurn } from "./live"
import { AcpPromptQueue, marked, sessionKey } from "./prompt-queue"
import { askedCall, dismissed, mapAsk, type MappedAsk } from "./requests"
import { workId } from "./transcript"

/** How long a Session stays open on its agent after its last turn ended. */
export const SESSION_IDLE_MS = 15 * 60_000

/** How long a steer waits for the agent to take it; Stop waits behind it. */
const STEER_ANSWER_MS = 1_000

/** ACP's rewind, newer than the pinned SDK's method list. */
const REWIND = "session/rewind"

/** JSON-RPC's refusal of a request that names nothing it can act on. */
const INVALID_PARAMS = -32602

/** One turn's events, read by the coordinator across the turn's waits. */
class TurnQueue implements AsyncIterable<TurnEvent> {
  readonly #values: TurnEvent[] = []
  readonly #waiters: (() => void)[] = []
  #closed = false

  push(event: TurnEvent) {
    if (this.#closed) return
    this.#values.push(event)
    this.#waiters.shift()?.()
  }

  close() {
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

type Ask = {
  readonly ask: AgentAsk
  mapped: MappedAsk
  resolve(answer: unknown): void
}

type Turn = {
  readonly key: string
  turnId: string
  readonly connection: AgentConnection
  readonly session: OpenSession
  readonly queue: TurnQueue
  readonly live: LiveTurn
  /** The agent's questions still open, by the request id shown for each. */
  readonly asks: Map<string, Ask>
  /** The open questions the turn now waits on, shown in one batch. */
  shown: Set<string>
  /** Hears the agent end the wait with no answer given here. */
  resumed?: () => void
  /** When the agent began it by itself, epoch ms; absent for a prompt's turn. */
  readonly selfStartedAt?: number
  /** The prompt was sent: the agent's turn may now begin and end. */
  prompted: boolean
  /** The agent reported its turn running since the prompt. */
  running: boolean
  ended: boolean
  readonly settled: Promise<void>
  settle(): void
}

export type AcpTurnsOptions = Readonly<{
  /** The connection to one Agent's agent program. */
  connection(agentId: string): AgentConnection
  /** Hears each turn end, answered or failed. */
  ended(agentId: string, sessionId: string): void
  clock: Clock
  logger: Logger
}>

/**
 * Turns of the `acp` runtime: one prompt each, or one the agent began by
 * itself, run by the agent until it reports its Session idle. A question the
 * agent asks pauses the turn's stream, and the operator's answer continues it.
 */
export class AcpTurns implements ServerTurnEngine {
  readonly queue: AcpPromptQueue
  readonly #options: AcpTurnsOptions
  readonly #turns = new Map<string, Turn>()
  /** Each idle Session's close, by the Session it closes. */
  readonly #idle = new Map<string, unknown>()
  /** Who watches each Session for turns the agent begins by itself. */
  readonly #watchers = new Map<string, Set<ServerTurnListener>>()

  constructor(options: AcpTurnsOptions) {
    this.#options = options
    this.queue = new AcpPromptQueue({
      connection: (agentId) => options.connection(agentId),
      inserted: (connection, session, event) => {
        // With no turn running, the prompt begins one of the agent's own.
        this.selfStarted(connection, session)
        const key = sessionKey({
          agentId: connection.agentId,
          providerSessionId: session.sessionId,
        })
        this.#turns.get(key)!.queue.push(event)
      },
    })
  }

  /** Turns running now; the runtime contract counts them. */
  get size() {
    return this.#turns.size
  }

  /** Whether a turn of this gateway runs in the Session now. */
  running(agentId: string, providerSessionId: string) {
    return this.#turns.has(sessionKey({ agentId, providerSessionId }))
  }

  async start(
    scope: SessionScope,
    input: TurnInput,
    stage?: ServerAttachmentStage,
    signal?: AbortSignal
  ): Promise<ServerTurnHandle> {
    const key = sessionKey(scope)
    if (isRepliesTurn(input))
      return this.#answer(key, input.turnId, input.replies)
    return this.queue.inOrder(key, () =>
      this.#prompt(key, scope, input, stage, signal)
    )
  }

  async #prompt(
    key: string,
    scope: SessionScope,
    input: PromptTurnInput,
    stage?: ServerAttachmentStage,
    signal?: AbortSignal
  ): Promise<ServerTurnHandle> {
    // A prompt still waiting is work to come, and its turn is not this one's.
    if (this.#turns.has(key) || this.queue.holds(key))
      throw new ServerTurnConflictError()
    // Its files are written first, so one that fails leaves the Session as is.
    const prompt = await promptBlocks(input.prompt, stage, signal)
    const connection = this.#options.connection(scope.agentId)
    const session = await connection.open(scope.providerSessionId, signal)
    // The agent may run work of its own in the Session, as after a schedule.
    if (this.#turns.has(key) || session.listener || session.state !== "idle") {
      this.release(connection, session)
      throw new ServerTurnConflictError()
    }
    this.#clearIdle(key)
    const turn = this.#begin(key, input.turnId, connection, session)
    const { sessionId } = session

    if (input.rewindSourceId !== undefined) {
      const cursorId = session.transcript.rewindCursor(input.rewindSourceId)
      // The agent replays no stored PDF, so no attachment is sent again.
      const drops = !stage && session.transcript.attached(input.rewindSourceId)
      if (!cursorId || drops) {
        const receipt = storageReceipt()
        const failed: TurnEvent = {
          kind: TurnEventKind.TurnFailed,
          code: "HGW_REWIND_CONFLICT",
          message: drops
            ? "This message cannot be edited or retried: its attachments cannot be sent again. Send a new message with them."
            : "This message cannot be edited or retried: the Session no longer holds it, or the agent offers no point to rewind to before it.",
        }
        this.#end(turn, failed)
        receipt.end(failed, { unstored: true })
        return this.#handle(turn, receipt.promise)
      }
      try {
        await connection.request(REWIND, { sessionId, cursorId }, signal)
      } catch (error) {
        this.#abandon(turn)
        throw error
      }
    }

    const receipt = storageReceipt()
    turn.prompted = true
    let answer: { messageId: string }
    try {
      answer = await connection.request<{ messageId: string }>(
        methods.agent.session.prompt,
        { sessionId, prompt },
        signal
      )
    } catch (error) {
      if (error instanceof RequestError) {
        // The agent refused the prompt, storing none of it.
        this.#abandon(turn)
        throw error
      }
      // The prompt may have landed: its turn runs on for a recovery to find.
      const uncertain = new ServerTurnUncertainError()
      uncertain.cause = error
      throw uncertain
    }
    receipt.resolve(answer.messageId)
    return this.#handle(turn, receipt.promise)
  }

  async recover(
    scope: SessionScope,
    request: RecoveryRequest
  ): Promise<ServerTurnHandle> {
    const turn = this.#turns.get(sessionKey(scope))
    // The agent program ends with its connection, and every turn with it, so
    // only a turn this connection still runs can be found again.
    if (!turn || turn.turnId !== request.turnId)
      throw new AcpRuntimeError("gone")
    return this.#handle(turn)
  }

  /**
   * Takes on a turn the agent began by itself, in `session`. It is held from
   * its first update, its questions open, until `discover` hands it over.
   * With `asking`, the turn is only a question's, and ends with its answer
   * unless the agent went to work meanwhile.
   */
  selfStarted(
    connection: AgentConnection,
    session: OpenSession,
    asking = false
  ) {
    const key = sessionKey({
      agentId: connection.agentId,
      providerSessionId: session.sessionId,
    })
    if (this.#turns.has(key)) return
    this.#clearIdle(key)
    const turn = this.#begin(
      key,
      `self-${crypto.randomUUID()}`,
      connection,
      session,
      Date.now()
    )
    turn.prompted = true
    turn.running = !asking
    for (const watcher of [...(this.#watchers.get(key) ?? [])]) watcher.onTurn()
  }

  async discover(scope: SessionScope, turnId: string) {
    const turn = this.#turns.get(sessionKey(scope))
    if (!turn || turn.selfStartedAt === undefined) return undefined
    turn.turnId = turnId
    // A question already open is in the stream, which pauses there.
    return {
      handle: this.#handle(turn),
      state: "running" as const,
      fromStart: true,
      startedAt: turn.selfStartedAt,
    }
  }

  subscribeTurns(scope: SessionScope, listener: ServerTurnListener) {
    const key = sessionKey(scope)
    const watchers = this.#watchers.get(key) ?? new Set()
    this.#watchers.set(key, watchers.add(listener))
    if (this.#turns.get(key)?.selfStartedAt !== undefined)
      queueMicrotask(() => {
        if (watchers.has(listener)) listener.onTurn()
      })
    return () => {
      watchers.delete(listener)
      if (!watchers.size && this.#watchers.get(key) === watchers)
        this.#watchers.delete(key)
    }
  }

  /**
   * Reports each child and terminal that outlived its turn, with the latest
   * output of a terminal, to a Session's new watcher.
   */
  async readTerminals(scope: SessionScope) {
    for (const work of this.#opened(scope)?.outlived.values() ?? [])
      work.restate()
  }

  async stopChild(scope: SessionScope, childSessionId: string) {
    if (this.#opened(scope)?.outlived.has(childSessionId))
      await this.#cancelChild(scope.agentId, childSessionId)
  }

  async stopTerminal(scope: SessionScope, terminalId: string) {
    const session = this.#opened(scope)
    if (!session?.background.some((item) => workId(item) === terminalId)) return
    try {
      await this.#options
        .connection(scope.agentId)
        .request(methods.agent.terminal.cancel, {
          sessionId: session.sessionId,
          terminalId,
        })
    } catch (error) {
      // An ended process stays listed until its last output is out, and the
      // agent refuses to stop it.
      if (!(error instanceof RequestError && error.code === INVALID_PARAMS))
        throw error
    }
  }

  #opened(scope: SessionScope) {
    return this.#options
      .connection(scope.agentId)
      .opened(scope.providerSessionId)
  }

  #cancelChild(agentId: string, childSessionId: string) {
    return this.#options
      .connection(agentId)
      .notify(methods.agent.session.cancel, { sessionId: childSessionId })
  }

  /** Shows a notice of the agent's to whoever has the Session open. */
  notice(agentId: string, providerSessionId: string, notice: SessionNotice) {
    const watchers = this.#watchers.get(
      sessionKey({ agentId, providerSessionId })
    )
    for (const watcher of [...(watchers ?? [])]) watcher.onNotice?.(notice)
  }

  /** Ends every turn and every idle close; the runtime's close calls it. */
  dispose() {
    for (const turn of [...this.#turns.values()])
      this.#end(turn, {
        kind: TurnEventKind.TurnFailed,
        code: "HGW_CONNECTION_INTERRUPTED",
        message: "The gateway closed while the turn ran.",
      })
    for (const timer of this.#idle.values())
      this.#options.clock.clearTimeout(timer)
    this.#idle.clear()
  }

  #begin(
    key: string,
    turnId: string,
    connection: AgentConnection,
    session: OpenSession,
    selfStartedAt?: number
  ): Turn {
    let settle!: () => void
    const settled = new Promise<void>((resolve) => (settle = resolve))
    const turn: Turn = {
      key,
      turnId,
      connection,
      session,
      queue: new TurnQueue(),
      live: new LiveTurn(),
      asks: new Map(),
      shown: new Set(),
      ...(selfStartedAt === undefined ? {} : { selfStartedAt }),
      prompted: false,
      running: false,
      ended: false,
      settled,
      settle,
    }
    this.#turns.set(key, turn)
    session.listener = {
      update: (update, childSessionId) =>
        this.#update(turn, update, childSessionId),
      ask: (ask) => this.#ask(turn, ask),
      dropped: () =>
        this.#end(turn, {
          kind: TurnEventKind.TurnFailed,
          code: "HGW_CONNECTION_INTERRUPTED",
          message: "The connection to the agent was lost.",
        }),
    }
    turn.queue.push({ kind: TurnEventKind.TurnStarted })
    return turn
  }

  #handle(turn: Turn, stored?: Promise<string>): ServerTurnHandle {
    const { connection } = turn
    return {
      events: turn.queue,
      settled: turn.settled,
      stop: () => this.#stop(turn),
      steer: ({ text }) => this.#steer(turn, text),
      stopChild: async (childSessionId) => {
        // One of an earlier turn is stopped by the engine's own `stopChild`.
        if (!turn.session.outlived.has(childSessionId))
          await this.#cancelChild(connection.agentId, childSessionId)
      },
      // A lost connection ends the agent program, so no position outlives it.
      recoveryPosition: () => undefined,
      ...(stored ? { stored } : {}),
      wait: {
        continue: (turnId) => {
          turn.turnId = turnId
          turn.resumed = undefined
          this.#present(turn)
        },
        onResumed: (listener) => {
          // The agent may have ended the wait before anyone listened for it.
          if (turn.shown.size && !turn.ended) turn.resumed = listener
          else listener()
        },
      },
    }
  }

  #update(turn: Turn, update: SessionUpdate, childSessionId?: string) {
    if (turn.ended) return
    if (childSessionId) {
      for (const event of turn.live.child(childSessionId, update))
        turn.queue.push(event)
      return
    }
    if (
      update.sessionUpdate === "state_update" &&
      update.state !== "idle" &&
      turn.prompted
    )
      turn.running = true
    const { events, ended } = turn.live.own(update)
    for (const event of events) turn.queue.push(event)
    // An idle the agent reported before this turn's work began is not its end.
    if (!ended || !turn.running) return
    // The turn did not wait for a question still open, as one for the call of
    // an MCP App's page: it goes on in a turn of its own.
    const open = [...turn.asks.values()]
    turn.asks.clear()
    this.#end(turn, ended)
    if (open.length) this.selfStarted(turn.connection, turn.session, true)
    for (const { ask, resolve } of open)
      resolve(turn.session.listener?.ask(ask) ?? dismissed(ask))
  }

  #ask(turn: Turn, ask: AgentAsk): Promise<unknown> {
    const requestId = crypto.randomUUID()
    const mapped = turn.ended ? undefined : mapAsk(ask, requestId)
    // A question nobody here can show is dismissed, as an unanswered one is.
    if (!mapped) {
      this.#endIfAnswered(turn)
      return Promise.resolve(dismissed(ask))
    }
    const call = askedCall(ask)
    if (call)
      for (const event of turn.live.asked(call, ask.childSessionId))
        turn.queue.push(event)
    return new Promise((resolve) => {
      turn.asks.set(requestId, { ask, mapped, resolve })
      ask.signal.addEventListener(
        "abort",
        () => this.#withdraw(turn, requestId),
        { once: true }
      )
      this.#present(turn)
    })
  }

  /** Ends a turn that was only a question's, once none is open. */
  #endIfAnswered(turn: Turn) {
    if (turn.selfStartedAt !== undefined && !turn.running && !turn.asks.size)
      this.#end(turn, { kind: TurnEventKind.TurnEnded })
  }

  /** Shows every open question at once, unless a batch waits already. */
  #present(turn: Turn) {
    if (turn.ended || turn.shown.size || turn.asks.size === 0) return
    turn.shown = new Set(turn.asks.keys())
    turn.queue.push({
      kind: TurnEventKind.TurnRequiresAction,
      requests: [...turn.asks.values()].map(({ mapped }) => mapped.request),
    })
    turn.queue.push({ kind: TurnEventKind.TurnStarted })
  }

  /** The agent took back a question, as when its work moved on. */
  #withdraw(turn: Turn, requestId: string) {
    const ask = turn.asks.get(requestId)
    if (!ask) return
    turn.asks.delete(requestId)
    ask.resolve(ask.mapped.dismissed())
    if (!turn.shown.delete(requestId) || turn.shown.size) return
    const resumed = turn.resumed
    turn.resumed = undefined
    resumed?.()
    this.#endIfAnswered(turn)
  }

  #answer(
    key: string,
    turnId: string,
    replies: readonly RequestReply[]
  ): ServerTurnHandle {
    const turn = this.#turns.get(key)
    if (!turn || turn.ended || !turn.shown.size)
      throw new ServerRequestStaleError()
    const answered = replies.flatMap((reply) => {
      const ask = turn.shown.has(reply.requestId)
        ? turn.asks.get(reply.requestId)
        : undefined
      return ask ? [{ ask, reply }] : []
    })
    if (!answered.length) throw new ServerRequestStaleError()
    turn.turnId = turnId
    turn.shown = new Set()
    turn.resumed = undefined
    for (const { ask, reply } of answered) {
      turn.asks.delete(reply.requestId)
      ask.resolve(ask.mapped.answer(reply))
    }
    this.#present(turn)
    this.#endIfAnswered(turn)
    return this.#handle(turn)
  }

  /**
   * A prompt sent while the turn runs joins it. The agent answers once it
   * took the prompt in, which a long tool call holds up; no deadline ends
   * that wait, as it would take the prompt back.
   */
  async #steer(turn: Turn, text: string): Promise<"steered" | "queued"> {
    const { clock, logger } = this.#options
    const { sessionId, steers } = turn.session
    const steerId = crypto.randomUUID()
    let timer: unknown
    const waited = new Promise<"queued">((resolve) => {
      timer = clock.setTimeout(() => resolve("queued"), STEER_ANSWER_MS)
    })
    steers.add(steerId)
    const taken = turn.connection
      .prompt(sessionId, marked([{ type: "text", text }], steerId))
      .then(
        () => "steered" as const,
        (err: unknown) => {
          steers.delete(steerId)
          logger.warn({ err, sessionId }, "acp.turn.steer_failed")
          throw err instanceof RequestError
            ? new ServerTurnSteerUnavailableError()
            : new ServerTurnSteerUncertainError()
        }
      )
    try {
      return await Promise.race([taken, waited])
    } finally {
      clock.clearTimeout(timer)
    }
  }

  async #stop(turn: Turn): Promise<"stopping" | "idle"> {
    if (turn.ended) return "idle"
    try {
      await turn.connection.notify(methods.agent.session.cancel, {
        sessionId: turn.session.sessionId,
      })
    } catch (error) {
      throw new ServerTurnStopNotDispatchedError(error)
    }
    // ACP answers the open questions cancelled once the cancel is sent.
    for (const requestId of [...turn.asks.keys()])
      this.#withdraw(turn, requestId)
    return "stopping"
  }

  /** A turn that never reached the agent ends with no event of its own. */
  #abandon(turn: Turn) {
    this.#detach(turn)
    turn.queue.close()
    this.release(turn.connection, turn.session)
  }

  #end(turn: Turn, ending: TurnEvent) {
    if (turn.ended) return
    turn.queue.push(ending)
    turn.queue.close()
    this.#detach(turn)
    this.#options.ended(turn.connection.agentId, turn.session.sessionId)
    this.#outlive(turn)
    // Whoever waits on an unanswered question reads on to the turn's end.
    const resumed = turn.resumed
    turn.resumed = undefined
    resumed?.()
    this.release(turn.connection, turn.session)
  }

  /**
   * Hands the Session's watchers the work the agent lists as `turn` ends: from
   * here on it reports to them, under this turn, whichever turn runs.
   */
  #outlive(turn: Turn) {
    const { session, live } = turn
    const show = (events: readonly TurnEvent[]) => {
      for (const watcher of [...(this.#watchers.get(turn.key) ?? [])])
        for (const event of events)
          if (isChildTurnEvent(event)) watcher.onChild?.(turn.turnId, event)
          else if (event.kind === TurnEventKind.TerminalOutput)
            watcher.onTerminal?.(turn.turnId, event)
    }
    for (const id of session.background.map(workId)) {
      const report = live.standing(id)
      if (!report || session.outlived.has(id)) continue
      const isChild = report.kind === TurnEventKind.ChildSessionUpdated
      session.outlived.set(id, {
        update: (update, childSessionId) =>
          show(
            childSessionId
              ? live.child(childSessionId, update)
              : live.own(update).events
          ),
        restate: () => show([live.standing(id)!]),
        // It ended with the agent program.
        dropped: () =>
          show([
            isChild
              ? { ...report, status: ChildSessionStatus.Failed }
              : { ...withoutOutput(report), exit: {} },
          ]),
      })
      show([isChild ? report : withoutOutput(report)])
    }
  }

  #detach(turn: Turn) {
    turn.ended = true
    for (const ask of turn.asks.values()) ask.resolve(ask.mapped.dismissed())
    turn.asks.clear()
    turn.shown = new Set()
    if (turn.session.listener && this.#turns.get(turn.key) === turn)
      turn.session.listener = undefined
    if (this.#turns.get(turn.key) === turn) this.#turns.delete(turn.key)
    turn.settle()
  }

  /**
   * Closes `session` on its agent once it stayed idle long enough, with no
   * turn of this gateway's and no work of the agent's own in it.
   */
  release(connection: AgentConnection, session: OpenSession) {
    const key = sessionKey({
      agentId: connection.agentId,
      providerSessionId: session.sessionId,
    })
    if (connection.opened(session.sessionId) !== session) return
    this.#clearIdle(key)
    const timer = this.#options.clock.setTimeout(() => {
      this.#idle.delete(key)
      if (this.#turns.has(key) || session.listener) return
      // Work the agent runs, in a turn of its own or in the background, a
      // timer that may start some, and a watcher keep its Session open.
      if (
        session.background.length > 0 ||
        session.state !== "idle" ||
        session.timersUntil > this.#options.clock.now() ||
        this.#watchers.has(key)
      ) {
        this.release(connection, session)
        return
      }
      connection
        .close(session.sessionId)
        .catch((err: unknown) =>
          this.#options.logger.warn(
            { err, sessionId: session.sessionId },
            "acp.session.close_failed"
          )
        )
    }, SESSION_IDLE_MS)
    this.#idle.set(key, timer)
  }

  #clearIdle(key: string) {
    const timer = this.#idle.get(key)
    if (timer === undefined) return
    this.#options.clock.clearTimeout(timer)
    this.#idle.delete(key)
  }
}
