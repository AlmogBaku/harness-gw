import { randomUUID } from "node:crypto"

import { AcpServer } from "@agentclientprotocol/sdk/experimental/server"

import {
  Deadline,
  defaultClock,
  type Clock,
  type Logger,
} from "../../lifecycle"
import { withinGrace } from "../grace"
import type { SocketRefusal } from "../server"
import { HANDSHAKE_BUDGET, HANDSHAKE_DEADLINE_MS } from "../core/limits"
import {
  createAcpSocket,
  READER_FELL_BEHIND,
  type PublicErrors,
} from "./socket"
import type {
  AcpConnectionContext,
  AcpListenerContext,
  HgwAcpAgentFactory,
} from "./types"
import { errorNotificationOf } from "./validation"
import type { Role } from "../core/member"

/**
 * The 101 response header that tells the client which connection it got. The
 * SDK reads it back only on its Streamable HTTP transport, which this listener
 * does not host: the gateway mints the id so one value identifies the connection
 * in the header, in the connection context, and in gateway logs.
 */
const CONNECTION_ID_HEADER = "Acp-Connection-Id"

/**
 * The SDK's `close` tears down its inbound and outbound streams, which can wait
 * on a handler that is still running, so the gateway bounds that wait instead of
 * letting one connection delay a peer close or a listener shutdown.
 */
const SERVER_CLOSE_GRACE_MS = 1_000

const NOT_SERVED: SocketRefusal = { refused: 404 }
const CATALOG_UNAVAILABLE: SocketRefusal = { refused: 503 }

/** One authorized ACP upgrade, carried to `open` through the peer's data. */
export type AcpUpgrade = {
  principalId: string
  role: Role
  connectionId: string
  headers: Readonly<Record<string, string>>
  /** The Agent the upgrade's address names; absent on the shared address. */
  agentId?: string
}

export type AcpPeer = {
  /**
   * Bun's answer: the bytes written, -1 for a frame queued behind
   * backpressure, or 0 for one dropped, past the backpressure limit or on a
   * socket already closing.
   */
  send(raw: string): number
  /** Whether the socket is open, rather than closing or closed. */
  isOpen(): boolean
  close(code: number, reason: string): void
  /** Bytes the socket still holds unsent, which the SDK's flow control reads. */
  bufferedAmount(): number
}

/**
 * Unsent bytes at which the ACP SDK stops sending, and the inbound bytes it
 * holds while it waits. Below Bun's 16 MiB backpressure limit with room for
 * the largest frame left once stored images travel by reference, so the SDK
 * pauses before Bun would close the socket.
 */
const OUTPUT_PAUSE_BYTES = 8 * 1_024 * 1_024
/** How long a reader may read nothing of a full buffer before it is closed. */
const OUTPUT_STALL_MS = 60_000

export type AcpServiceOptions = {
  role: Role
  /** Builds the per-connection ACP agent app. */
  agent: HgwAcpAgentFactory
  /**
   * Builds the per-connection gateway state the agent app runs against, for the
   * Agent its address names, if any.
   */
  connection(
    connectionId: string,
    principalId: string,
    agentId?: string
  ): AcpListenerContext
  /**
   * Serves each Agent at `path/agents/<agentId>` beside `path` itself, for an
   * Agent the catalog holds; absent, the listener serves its one path.
   */
  agentAddress?: {
    path: string
    exists(agentId: string): Promise<boolean>
    /** Classifies a failed lookup, as a connection's `publicError` does. */
    publicError: AcpConnectionContext["publicError"]
  }
  /** Where a refused upgrade writes its one line. */
  logger?: Logger
  /**
   * Who a connection belongs to, from its upgrade request. It keys
   * per-operator state the gateway holds outside one connection, so each
   * listener states it rather than letting a role stand in for an identity.
   */
  principalOf(request: Request): string
  /** How this listener shows a failure; as written by default. */
  publicErrors?: PublicErrors
  /**
   * The clock the handshake deadline and the connection machine run on.
   * Uses the default performance clock when absent.
   */
  clock?: Clock
  /**
   * Overrides the handshake deadline duration. Used in tests only; production
   * uses HANDSHAKE_DEADLINE_MS.
   */
  handshakeDeadlineMs?: number
}

/**
 * Hosts one ACP v2 listener over WebSocket as the single normalized connection.
 */
export function createAcpService(options: AcpServiceOptions) {
  const clock = options.clock ?? defaultClock
  /** The connections open on this listener, which the health gauges count. */
  const connections = new Set<string>()
  /**
   * The connections still in their handshake, at most HANDSHAKE_BUDGET, oldest
   * first, each with the close that evicts it.
   */
  const handshaking = new Map<string, () => void>()

  /**
   * The Agent an upgrade's path names, none for the shared address, or the
   * refusal of a path this listener does not serve. The id is one path
   * segment, decoded once, and exactly an Agent the catalog holds.
   */
  async function addressed(
    pathname: string
  ): Promise<{ agentId?: string } | SocketRefusal> {
    const address = options.agentAddress
    if (!address || pathname === address.path) return {}
    const prefix = `${address.path}/agents/`
    const segment = pathname.startsWith(prefix)
      ? pathname.slice(prefix.length)
      : ""
    let agentId: string
    try {
      agentId = decodeURIComponent(segment)
    } catch {
      return NOT_SERVED
    }
    if (!agentId || agentId.includes("/")) return NOT_SERVED
    try {
      if (await address.exists(agentId)) return { agentId }
    } catch (cause) {
      const { code } = errorNotificationOf(address.publicError, cause)
      options.logger?.warn({ errorCode: code }, "acp.upgrade.catalog_failed")
      return CATALOG_UNAVAILABLE
    }
    options.logger?.info({ agentId }, "acp.upgrade.agent_unknown")
    return NOT_SERVED
  }

  async function authorizeUpgrade(
    request: Request
  ): Promise<AcpUpgrade | SocketRefusal | undefined> {
    const target = await addressed(new URL(request.url).pathname)
    if ("refused" in target) return target
    const connectionId = randomUUID()
    return {
      principalId: options.principalOf(request),
      role: options.role,
      connectionId,
      headers: { [CONNECTION_ID_HEADER]: connectionId },
      ...target,
    }
  }

  /**
   * Enters one socket in its handshake. Past the budget the oldest socket
   * still in its handshake is closed early, so sockets that never sign in
   * shorten only their own life and a new socket always gets in.
   */
  function admit(connectionId: string, evict: () => void) {
    if (handshaking.size >= HANDSHAKE_BUDGET) {
      const [[oldest, evictOldest]] = handshaking
      handshaking.delete(oldest)
      evictOldest()
    }
    handshaking.set(connectionId, evict)
  }

  function open(upgrade: AcpUpgrade, peer: AcpPeer) {
    const context: AcpConnectionContext = Object.assign(
      options.connection(
        upgrade.connectionId,
        upgrade.principalId,
        upgrade.agentId
      ),
      {
        // A member its Session left behind closes the socket as a reader that
        // fell behind, which its client reconnects on.
        fellBehind: () =>
          socket.socket.close(READER_FELL_BEHIND, "ACP member fell behind"),
      }
    )
    // Thread the clock into the context so the connection machine and the
    // handshake deadline share the same injected clock.
    context.clock = clock
    const server = new AcpServer({
      createAgent: () => options.agent(context),
      maxBufferedBytes: OUTPUT_PAUSE_BYTES,
      maxOutputStallMs: OUTPUT_STALL_MS,
    })
    const prepared = server.prepareWebSocketUpgrade()
    const socket = createAcpSocket({
      close: (code, reason) => peer.close(code, reason),
      send: (raw) => {
        const sent = peer.send(raw)
        if (sent > 0) return
        if (sent < 0) context.logger.debug({}, "acp.send.backpressure")
        // A closing socket drops what is still written to it, as a reloading
        // tab's does; a drop on an open one is a reader past the limit.
        else if (peer.isOpen()) context.logger.warn({}, "acp.send.dropped")
        else context.logger.debug({}, "acp.send.dropped")
      },
      bufferedAmount: () => peer.bufferedAmount(),
      // The upgrade's principal holds for the connection's whole life.
      lapsed: () => context.authentication?.lapsed() ?? false,
      ...(options.publicErrors ? { publicErrors: options.publicErrors } : {}),
    })
    // Arm the handshake deadline: a peer that has not completed its handshake
    // within the deadline, initialize and any login its connection needs, is
    // closed with 4408.
    const deadlineMs = options.handshakeDeadlineMs ?? HANDSHAKE_DEADLINE_MS
    const expire = () => socket.socket.close(4408, "Handshake deadline")
    const armDeadline = () => {
      const deadline = new Deadline(deadlineMs, clock)
      deadline.signal.addEventListener("abort", expire, { once: true })
      return deadline
    }
    let handshakeDeadline = armDeadline()
    const evict = () => {
      // One line per eviction, so an operator can see a flood.
      context.logger.warn({}, "acp.handshake.evicted")
      socket.socket.close(4408, "Handshake budget")
    }
    // Its sign-in or its close frees the socket's handshake slot, not the
    // deadline: a socket still closing holds its peer.
    const handshakeEnded = () => {
      handshaking.delete(upgrade.connectionId)
      handshakeDeadline.clear()
    }
    context.handshakeComplete = handshakeEnded
    // A logout that ended a login hands the socket back to its handshake, as
    // the newest one in the budget, under a fresh deadline.
    context.handshakeRestart = () => {
      if (!connections.has(upgrade.connectionId)) return
      if (handshaking.has(upgrade.connectionId)) return
      admit(upgrade.connectionId, evict)
      handshakeDeadline = armDeadline()
    }
    prepared.accept(socket.socket)
    connections.add(upgrade.connectionId)
    admit(upgrade.connectionId, evict)
    return {
      receive: (raw: string | Uint8Array) => socket.receive(raw),
      close() {
        connections.delete(upgrade.connectionId)
        handshakeEnded()
        socket.close()
        withinGrace(() => server.close(), SERVER_CLOSE_GRACE_MS).catch(
          (err: unknown) =>
            context.logger.warn({ err }, "acp.socket.close_failed")
        )
      },
    }
  }

  return { authorizeUpgrade, open, sockets: () => connections.size }
}
