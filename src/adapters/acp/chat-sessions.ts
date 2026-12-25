import type { Clock, Logger } from "../../../lifecycle"
import type { AgentConnection } from "./agent-connection"
import type { AgentChats, AgentDirectory, AgentEntry } from "./agents"

/** How long a chat Session that closed may stay closed. */
export const CHAT_CHECK_MS = 30_000

export type ChatSessionsOptions = Readonly<{
  directory: AgentDirectory
  chats: AgentChats
  connection(agentId: string): AgentConnection
  /** Whether the agent stores the Session, as it does from its first message. */
  stored(agentId: string, sessionId: string): Promise<boolean>
  /** Creates the Agent's chat Session, listening to `channels`; answers its id. */
  create(agentId: string, channels: readonly string[]): Promise<string>
  clock: Clock
  logger: Logger
}>

const same = (a: readonly string[], b: readonly string[]) =>
  a.join(" ") === b.join(" ")

/**
 * Keeps one Session open on each Agent that has chat channels. Claude Code
 * runs a channel inside a Session, so a message arrives only while that
 * Session is open, whether or not anybody has it open in a client.
 */
export class ChatSessions {
  readonly #options: ChatSessionsOptions
  /** Each Agent's chat Session, as this gateway last opened it. */
  readonly #kept = new Map<string, string>()
  readonly #checking = new Set<string>()
  readonly #stopWatching: () => void
  #timer: unknown
  #closed = false

  constructor(options: ChatSessionsOptions) {
    this.#options = options
    this.#stopWatching = options.directory.watch(() => this.#check())
    this.#tick()
  }

  close() {
    this.#closed = true
    this.#stopWatching()
    this.#options.clock.clearTimeout(this.#timer)
  }

  #tick() {
    if (this.#closed) return
    this.#check()
    this.#timer = this.#options.clock.setTimeout(
      () => this.#tick(),
      CHAT_CHECK_MS
    )
  }

  #check() {
    this.#options.directory
      .list()
      .then((entries) => Promise.all(entries.map((e) => this.#checkAgent(e))))
      .catch(() => {}) // the directory is closed, as the gateway then is
  }

  async #checkAgent(entry: AgentEntry) {
    const { agentId } = entry
    if (this.#closed || !entry.host || this.#checking.has(agentId)) return
    this.#checking.add(agentId)
    try {
      await this.#keep(entry)
    } catch (err) {
      if (!this.#closed)
        this.#options.logger.warn({ err, agentId }, "acp.chat.open_failed")
    } finally {
      this.#checking.delete(agentId)
    }
  }

  async #keep({ agentId, chatChannels = [], chatSessionId }: AgentEntry) {
    const sessionId = this.#kept.get(agentId) ?? chatSessionId
    if (!sessionId && !chatChannels.length) return
    const connection = this.#options.connection(agentId)
    const open = sessionId ? connection.opened(sessionId) : undefined
    if (sessionId && open) {
      if (same(open.channels, chatChannels)) return
      // A changed list applies at the next open, once no turn runs there.
      if (open.listener || open.state !== "idle") return
      await connection.close(sessionId)
    }
    if (!chatChannels.length) {
      this.#kept.delete(agentId)
      return
    }
    if (sessionId && (await this.#options.stored(agentId, sessionId))) {
      await connection.open(sessionId)
      this.#kept.set(agentId, sessionId)
      return
    }
    const created = await this.#options.create(agentId, chatChannels)
    this.#kept.set(agentId, created)
    await this.#options.chats.keep(agentId, created)
  }
}
