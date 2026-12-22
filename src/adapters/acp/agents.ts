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
