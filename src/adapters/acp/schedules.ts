import { Cron } from "croner"

import type { Clock, Logger } from "../../../lifecycle"
import { SessionCreateResponseSchema } from "../../../protocol"
import * as ids from "../../core/ids"
import { OPERATOR_PRINCIPAL } from "../../core/principal"
import type { RuntimeInstance } from "../../core/runtime"
import type { AgentDirectory, Schedule } from "./agents"

/** The longest timer the platform arms; a later time is armed again from it. */
const MAX_TIMER_MS = 2 ** 31 - 1

/** What opens one Session: its title, its first prompt, its custom agent. */
export type SessionOpening = Readonly<{
  title: string
  prompt: string
  agent?: string
}>

/** Opens a Session on an Agent and starts its first turn; answers its id. */
export type SessionOpener = (
  agentId: string,
  opening: SessionOpening
) => Promise<string>

/**
 * Opens Sessions through the instance's coordinator, as an operator's prompt
 * would, so a client follows the turn as any other and no second prompt runs
 * beside it. Nobody follows it from here: the turn runs on by itself.
 */
export function coordinatorOpener(
  instance: Pick<RuntimeInstance, "runtime" | "sessions">
): SessionOpener {
  return async (agentId, { title, prompt, agent }) => {
    const { runtime, sessions } = instance
    const { session } = SessionCreateResponseSchema.parse(
      await sessions.createSession(agentId, { title }, OPERATOR_PRINCIPAL)
    )
    const providerSessionId = runtime.resolveProviderSessionId(
      agentId,
      session.id
    )
    if (!providerSessionId) throw new Error("The new Session has no native id")
    const scope = {
      agentId,
      providerSessionId,
      sessionId: ids.sessionId(session.id),
    }
    if (agent)
      await sessions.switchModel(scope, {
        setting: { configId: "agent", value: agent },
      })
    const subscription = await sessions.start(
      scope,
      {
        turnId: crypto.randomUUID(),
        messageId: crypto.randomUUID(),
        prompt,
      },
      {
        membershipId: `gateway:${crypto.randomUUID()}`,
        principalId: OPERATOR_PRINCIPAL,
      }
    )
    subscription.close()
    return session.id
  }
}

/**
 * The first time after `after` that `schedule` fires, if it ever does. It
 * throws unless the cron expression has five fields and the timezone is an
 * IANA one, so the tool that stores a schedule validates it with this.
 */
export function nextRun(
  schedule: Pick<Schedule, "cron" | "timezone">,
  after: Date
): Date | undefined {
  const cron = new Cron(schedule.cron, {
    timezone: schedule.timezone,
    mode: "5-part",
    paused: true,
  })
  return cron.nextRun(after) ?? undefined
}

/** A run's Session title: the schedule's, and the run's local date and time. */
export function runTitle(schedule: Schedule, at: Date) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: schedule.timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(at)
      .map(({ type, value }) => [type, value])
  )
  const { year, month, day, hour, minute } = parts
  return `${schedule.title} · ${year}-${month}-${day} ${hour}:${minute}`
}

export type ScheduleRunnerOptions = Readonly<{
  directory: AgentDirectory
  open: SessionOpener
  clock: Clock
  logger: Logger
}>

type Armed = Readonly<{ signature: string; timer: unknown }>

/**
 * Opens a Session at each time of every Agent's schedules while the gateway
 * runs. A time the gateway was not running for is skipped.
 */
export class ScheduleRunner {
  readonly #options: ScheduleRunnerOptions
  readonly #armed = new Map<string, Armed>()
  #stopWatching: (() => void) | undefined
  #syncing: Promise<void> = Promise.resolve()
  #closed = false

  constructor(options: ScheduleRunnerOptions) {
    this.#options = options
  }

  start() {
    this.#stopWatching = this.#options.directory.watch(() => this.#sync())
    this.#sync()
  }

  /** Resolves once the schedules the directory lists now are armed. */
  synced() {
    return this.#syncing
  }

  close() {
    this.#closed = true
    this.#stopWatching?.()
    for (const key of [...this.#armed.keys()]) this.#disarm(key)
  }

  #sync() {
    this.#syncing = this.#syncing
      .then(() => this.#arm())
      .catch((err: unknown) =>
        this.#options.logger.error({ err }, "acp.schedule.sync_failed")
      )
  }

  async #arm() {
    const entries = await this.#options.directory.list()
    if (this.#closed) return
    const wanted = new Map<string, { agentId: string; schedule: Schedule }>()
    for (const { agentId, schedules = [] } of entries)
      for (const schedule of schedules)
        wanted.set(`${agentId}\u0000${schedule.id}`, { agentId, schedule })
    for (const [key, armed] of this.#armed)
      if (JSON.stringify(wanted.get(key)?.schedule) !== armed.signature)
        this.#disarm(key)
    for (const [key, { agentId, schedule }] of wanted)
      if (!this.#armed.has(key)) this.#next(key, agentId, schedule, new Date())
  }

  #disarm(key: string) {
    const armed = this.#armed.get(key)
    if (armed) this.#options.clock.clearTimeout(armed.timer)
    this.#armed.delete(key)
  }

  /** Arms the schedule's first time after `after`, if it has one. */
  #next(key: string, agentId: string, schedule: Schedule, after: Date) {
    let at: Date | undefined
    try {
      at = nextRun(schedule, after)
    } catch (err) {
      this.#options.logger.warn(
        { err, agentId, scheduleId: schedule.id },
        "acp.schedule.invalid"
      )
    }
    if (at) this.#wait(key, agentId, schedule, at)
    else this.#armed.delete(key)
  }

  #wait(key: string, agentId: string, schedule: Schedule, at: Date) {
    const { clock } = this.#options
    const delay = Math.min(
      Math.max(at.getTime() - new Date().getTime(), 0),
      MAX_TIMER_MS
    )
    const timer = clock.setTimeout(() => {
      const now = new Date()
      // A timer may wake before the wall clock reaches its time.
      if (now < at) return this.#wait(key, agentId, schedule, at)
      // The next time is after now, so the times a sleep skipped never run.
      this.#next(key, agentId, schedule, now)
      this.#fire(agentId, schedule, at)
    }, delay)
    this.#armed.set(key, { signature: JSON.stringify(schedule), timer })
  }

  #fire(agentId: string, schedule: Schedule, at: Date) {
    const { logger, open } = this.#options
    const context = { agentId, scheduleId: schedule.id }
    logger.info(context, "acp.schedule.fired")
    open(agentId, {
      title: runTitle(schedule, at),
      prompt: schedule.prompt,
      ...(schedule.agent ? { agent: schedule.agent } : {}),
    }).catch((err: unknown) =>
      logger.error({ ...context, err }, "acp.schedule.open_failed")
    )
  }
}
