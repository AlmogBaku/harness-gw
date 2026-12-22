import type { Stream } from "@agentclientprotocol/sdk/experimental/v2/unstable"

/**
 * One running agent program, reached as an ACP message stream: the program
 * reads ACP from its stdin and writes it to its stdout, one JSON line each.
 */
export type AgentProcess = Readonly<{
  stream: Stream
  /**
   * Ends the program and its stream. Safe to call more than once, and after
   * the program ended by itself.
   */
  close(): Promise<void>
  /** Settles once the program or the transport that carries it ended. */
  closed: Promise<void>
}>

/** Where one Agent's agent program runs. */
export type AgentAddress = Readonly<{
  agentId: string
  /** The host the Agent's sandbox answers on, an IP address or a DNS name. */
  host: string
}>

/**
 * Starts the agent program in one Agent's sandbox and connects to it. Rejects
 * when the sandbox cannot be reached or refuses the credential; `signal`
 * aborts a start still under way.
 */
export type AgentDialer = (
  address: AgentAddress,
  signal: AbortSignal
) => Promise<AgentProcess>
