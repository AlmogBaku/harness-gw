import type { Clock, Logger } from "../../../lifecycle"
import type { AgentEntry, AgentMarks, SessionMarks } from "./agents"

/**
 * How long a change of read state waits to be stored. A turn someone watches
 * marks its Session unread and is read at once, which then stores nothing.
 */
export const MARKS_DELAY_MS = 5_000

type MarksOptions = Readonly<{
  store: AgentMarks
  clock: Clock
  logger: Logger
}>

type Held = {
  readonly pinned: Set<string>
  readonly unread: Set<string>
  /** What the store holds, as {@link stored} writes it. */
  saved: string
  timer?: unknown
  /** The writes so far, one after the other. */
  writing: Promise<void>
}

const marksOf = ({ pinned, unread }: Held): SessionMarks => ({
  pinned: [...pinned].sort(),
  unread: [...unread].sort(),
})
const stored = (held: Held) => JSON.stringify(marksOf(held))

/**
 * Which Sessions are pinned and which are unread, as Claude Code keeps neither
 * where another program can read it. The gateway is their only writer: it reads
 * an Agent's marks when the directory first lists it, and holds them from
 * then on.
 */
export class Marks {
  readonly #agents = new Map<string, Held>()
  readonly #options: MarksOptions

  constructor(options: MarksOptions) {
    this.#options = options
  }

  /** Holds the marks of every listed Agent, and forgets every other one. */
  list(agents: readonly AgentEntry[]) {
    const listed = new Set(agents.map(({ agentId }) => agentId))
    for (const [agentId, held] of this.#agents)
      if (!listed.has(agentId)) {
        this.#options.clock.clearTimeout(held.timer)
        this.#agents.delete(agentId)
      }
    for (const { agentId, marks } of agents) {
      if (this.#agents.has(agentId)) continue
      const held: Held = {
        pinned: new Set(marks?.pinned),
        unread: new Set(marks?.unread),
        saved: "",
        writing: Promise.resolve(),
      }
      held.saved = stored(held)
      this.#agents.set(agentId, held)
    }
  }

  of(agentId: string, sessionId: string) {
    const held = this.#agents.get(agentId)
    return {
      pinned: held?.pinned.has(sessionId) ?? false,
      unread: held?.unread.has(sessionId) ?? false,
    }
  }

  /** Pins or unpins a Session, once the store took it. */
  async pin(agentId: string, sessionId: string, pinned: boolean) {
    const held = this.#agents.get(agentId)
    if (!held) return
    const was = held.pinned.has(sessionId)
    const set = (on: boolean) =>
      on ? held.pinned.add(sessionId) : held.pinned.delete(sessionId)
    set(pinned)
    try {
      await this.#save(agentId, held)
    } catch (error) {
      set(was)
      throw error
    }
  }

  /** Marks a Session read or unread now, and stores it a little later. */
  unread(agentId: string, sessionId: string, unread: boolean) {
    const held = this.#agents.get(agentId)
    if (!held || held.unread.has(sessionId) === unread) return false
    if (unread) held.unread.add(sessionId)
    else held.unread.delete(sessionId)
    this.#later(agentId, held)
    return true
  }

  /** Drops the marks of a deleted Session. */
  drop(agentId: string, sessionId: string) {
    const held = this.#agents.get(agentId)
    if (!held) return
    held.pinned.delete(sessionId)
    held.unread.delete(sessionId)
    this.#later(agentId, held)
  }

  /** Stores what still waits. */
  async close() {
    await Promise.all(
      [...this.#agents].map(([agentId, held]) => this.#try(agentId, held))
    )
  }

  #later(agentId: string, held: Held) {
    held.timer ??= this.#options.clock.setTimeout(
      () => void this.#try(agentId, held),
      MARKS_DELAY_MS
    )
  }

  /** A failed write is stored with the Agent's next change. */
  async #try(agentId: string, held: Held) {
    await this.#save(agentId, held).catch((err: unknown) =>
      this.#options.logger.warn({ err, agentId }, "acp.marks.write_failed")
    )
  }

  #save(agentId: string, held: Held) {
    this.#options.clock.clearTimeout(held.timer)
    held.timer = undefined
    const write = held.writing.then(async () => {
      const next = stored(held)
      if (next === held.saved) return
      await this.#options.store.write(agentId, marksOf(held))
      held.saved = next
    })
    held.writing = write.catch(() => {})
    return write
  }
}
