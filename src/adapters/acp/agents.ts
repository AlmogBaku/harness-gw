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

/** One starting file of a new Agent, at a path inside its home. */
export type StartingFile = Readonly<{ path: string; content: string }>

/** Writes starting files into an Agent's sandbox. */
export type AgentFiles = Readonly<{
  /** Writes each file new, and fails on a path that exists already. */
  write(
    host: string,
    files: readonly StartingFile[],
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
