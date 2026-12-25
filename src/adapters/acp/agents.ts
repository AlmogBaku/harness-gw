/** One Agent as its directory lists it. */
export type AgentEntry = Readonly<{
  /** Stable for the Agent's life; never reused for another Agent. */
  agentId: string
  name: string
  description?: string
  /** Changes whenever any other field of the entry changes. */
  revision: string
  /**
   * Where the Agent's sandbox answers now; absent while it is not ready, as
   * while its pod starts or moves.
   */
  host?: string
  /** The creator Agent, which aos-ui's New Agent opens. */
  creator?: true
  /** The Session whose create-Agent call made this Agent. */
  creatorSessionId?: string
  /** The times the gateway opens a Session on the Agent. */
  schedules?: readonly Schedule[]
  /**
   * The Claude Code channels the Agent's chat Session listens to, such as
   * `plugin:telegram@claude-plugins-official`.
   */
  chatChannels?: readonly string[]
  /** The Session that listens to them, once the gateway made one. */
  chatSessionId?: string
  /** The marks last stored on the Agent, when it has any. */
  marks?: SessionMarks
}>

/** The Agent's Sessions the operator pinned and has not read, by id. */
export type SessionMarks = Readonly<{
  pinned: readonly string[]
  unread: readonly string[]
}>

/** Keeps each Agent's marks where its directory reads them. */
export type AgentMarks = Readonly<{
  write(agentId: string, marks: SessionMarks): Promise<void>
}>

/** A time, by a cron expression, at which the gateway opens a Session. */
export type Schedule = Readonly<{
  id: string
  /** Five fields: minute, hour, day of month, month, day of week. */
  cron: string
  /** The IANA timezone `cron` is read in. */
  timezone: string
  /** The Session's title, which each run adds its date and time to. */
  title: string
  /** The Session's first prompt. */
  prompt: string
  /** The custom agent the Session runs as, when not the default. */
  agent?: string
}>

/** Keeps each Agent's schedules where its directory reads them. */
export type AgentSchedules = Readonly<{
  /**
   * Replaces the Agent's schedules with what `change` makes of the ones it
   * holds now, and answers them. A `change` that throws writes nothing.
   */
  update(
    agentId: string,
    change: (schedules: readonly Schedule[]) => readonly Schedule[]
  ): Promise<readonly Schedule[]>
}>

/** Keeps which Session is each Agent's chat Session. */
export type AgentChats = Readonly<{
  keep(agentId: string, sessionId: string): Promise<void>
}>

/** An Agent the create-Agent tool makes, as the creating Session asked for it. */
export type NewAgent = Readonly<{
  name: string
  description?: string
  creatorSessionId: string
}>

/** Makes Agents from the operator's template. */
export type AgentMaker = Readonly<{
  /** Makes the Agent and answers its id; it starts and turns ready later. */
  create(agent: NewAgent): Promise<string>
}>

/** One file for an Agent, at a path inside its home. */
export type HomeFile = Readonly<{
  path: string
  content: string | Uint8Array<ArrayBuffer>
}>

/** Writes files into an Agent's sandbox. */
export type AgentFiles = Readonly<{
  /** Writes each file new, and fails on a path that exists already. */
  write(
    host: string,
    files: readonly HomeFile[],
    signal?: AbortSignal
  ): Promise<void>
}>

/** The Agents a deployment runs, and where each runs. */
export type AgentDirectory = Readonly<{
  /** Every Agent, ready or not, in the directory's own order. */
  list(): Promise<AgentEntry[]>
  /**
   * Calls `listener`, with no payload, after an entry was added, changed or
   * removed. The returned function stops it and may be called more than once.
   */
  watch(listener: () => void): () => void
  /** Stops every watch and releases what the directory holds. */
  close(): void
}>
