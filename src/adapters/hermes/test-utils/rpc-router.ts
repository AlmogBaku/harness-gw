/**
 * rpcRouter — a lightweight fake HermesRpcTransport for unit tests.
 *
 * Modelled on the repeated `request = vi.fn(...)` routers in
 * adapter.test.ts:31-55 and slash-commands.test.ts:15-30.
 *
 * Usage:
 *
 *   const router = rpcRouter({
 *     "session.resume": async () => gatewaySession("stored", { running: true }),
 *     "commands.catalog": async () => ({ pairs: [] }),
 *   })
 *   const adapter = new HermesServerAdapter(router)
 *
 *   // Later: drive native events into every onEvent subscriber
 *   router.publish({ type: "session.info", session_id: "stored",
 *                    seq: 1, payload: { running: false } })
 *
 *   // Assert: which methods were called and with what params?
 *   expect(router.calls("session.resume")).toHaveLength(1)
 */

import {
  HermesRpcRejectedError,
  type HermesConnectionHandler,
  type HermesRpcOptions,
  type HermesRpcTransport,
  type ServerRequestHandler,
} from "../gateway"
import { serverRequests, type ServerRequestsHarness } from "./server-requests"

export type RpcHandler = (
  params: Readonly<Record<string, unknown>>
) => Promise<unknown>

export type RpcRouter = HermesRpcTransport & {
  /** Publish an event to every active `subscribeEvents` listener. */
  publish(event: unknown): void
  /**
   * The server→client request half, over the vendored channel: `deliver` sends
   * one live request and every result carrying `open_requests` re-delivers them
   * before `request()` resolves, exactly as a reconnect does.
   */
  requests: ServerRequestsHarness
  /** Drive the gateway connection lifecycle. */
  connection: {
    restored(): Promise<void>
    lost(): void
    epochChanged(): void
  }
  /** Return all recorded calls for `method`, newest-last. */
  calls(method: string): Array<{
    params: Readonly<Record<string, unknown>>
    maxResponseBytes: number | undefined
  }>
}

/**
 * Hermes' gateway answer to `session.create` or `session.resume` of
 * `storedId`, as it answers an idle Session no message reached: the stored id
 * as the one it is addressed by, and the numbers it is fenced and replayed by.
 */
export function gatewaySession(
  storedId: string,
  fields: Readonly<Record<string, unknown>> = {}
) {
  return {
    session_id: storedId,
    stored_session_id: storedId,
    messages: [],
    message_count: 0,
    running: false,
    revision: 0,
    execution_generation: 0,
    subscription_id: `sub-${storedId}`,
    last_sequence: 0,
    replay_epoch: "e1",
    pending: [],
    prompts: [],
    open_requests: [],
    info: { source: "acp", edit_approval_policy: "ask" },
    ...fields,
  }
}

/**
 * The gateway's refusal of a call for `reason` (`not_found`,
 * `permission_denied`, `revision_conflict`, ...), with the rest of its
 * `error.data`: the numbers a fence refusal carries, say.
 */
export function gatewayRefusal(
  reason: string,
  data: Readonly<Record<string, unknown>> = {}
) {
  return new HermesRpcRejectedError(4001, reason, reason, { reason, ...data })
}

/**
 * Build a fake `HermesRpcTransport` from a map of method handlers.
 *
 * Defaults:
 *  - `session.resume` → `gatewaySession` of the Session it names.
 *  - `session.detach` → the gateway's `{ detached: true }` receipt.
 *  - `session.mutate` → the gateway's receipt, its fence one ahead of the
 *    one presented, with what each operation's receipt names beside it.
 *  - Any method without a handler throws `Error("unexpected RPC: <method>")`.
 *
 * The returned object records every `request()` call for later assertion.
 * `subscribeEvents`, `subscribeConnection`, and `close` are stubs that track
 * subscriptions; call `publish(event)` to fan out to every active listener and
 * `connection.*` to replay a heal, a loss, or a Hermes restart.
 */
export function rpcRouter(
  handlers: Partial<Record<string, RpcHandler>> = {}
): RpcRouter {
  const effectiveHandlers: Record<string, RpcHandler> = {
    "session.resume": async (params) =>
      gatewaySession(String(params.session_id)),
    "session.detach": async (params) => ({
      session_id: params.session_id,
      subscription_id: params.subscription_id,
      detached: true,
    }),
    "session.mutate": async (params) => {
      const payload = (params.payload ?? {}) as Record<string, unknown>
      const projection: Record<string, Record<string, unknown>> = {
        edit_policy: { edit_approval_policy: payload.policy },
        rewind: { rewound_count: 1 },
        branch: { branched_session_id: `${String(params.session_id)}-fork` },
        model: { model: payload.model, provider: payload.provider },
        reasoning: { effort: payload.effort },
      }
      const operation = String(params.operation)
      if (!(operation in projection))
        throw new Error(`unexpected session.mutate: ${operation}`)
      return {
        session_id: params.session_id,
        revision: Number(params.expected_revision) + 1,
        execution_generation: Number(params.expected_generation) + 1,
        operation,
        ...projection[operation],
      }
    },
    ...handlers,
  }

  const callLog = new Map<
    string,
    Array<{
      params: Readonly<Record<string, unknown>>
      maxResponseBytes: number | undefined
    }>
  >()
  const subscribers: Array<(event: unknown) => void> = []
  const connectionHandlers: HermesConnectionHandler[] = []
  const requests = serverRequests()

  function recordCall(
    method: string,
    params: Readonly<Record<string, unknown>>,
    maxResponseBytes: number | undefined
  ) {
    let entries = callLog.get(method)
    if (!entries) {
      entries = []
      callLog.set(method, entries)
    }
    entries.push({ params, maxResponseBytes })
  }

  const transport: RpcRouter = {
    async request(
      method: string,
      params: Readonly<Record<string, unknown>>,
      options?: HermesRpcOptions
    ): Promise<unknown> {
      recordCall(method, params, options?.maxResponseBytes)
      const handler = effectiveHandlers[method]
      if (!handler) throw new Error(`unexpected RPC: ${method}`)
      const result = await handler(params)
      // The channel re-delivers `open_requests` before the caller sees them.
      requests.deliverOpen(result)
      return result
    },

    subscribeEvents: (listener: (event: unknown) => void): (() => void) => {
      subscribers.push(listener)
      return () => {
        const index = subscribers.indexOf(listener)
        if (index !== -1) subscribers.splice(index, 1)
      }
    },

    subscribeRequests: (handler: ServerRequestHandler): (() => void) =>
      requests.transport.subscribeRequests(handler),

    connected: (): boolean => requests.transport.connected(),

    requests,

    subscribeConnection: (handler: HermesConnectionHandler): (() => void) => {
      connectionHandlers.push(handler)
      return () => {
        const index = connectionHandlers.indexOf(handler)
        if (index !== -1) connectionHandlers.splice(index, 1)
      }
    },

    close: async (): Promise<void> => {
      subscribers.splice(0)
      connectionHandlers.splice(0)
    },

    connection: {
      restored: async (): Promise<void> => {
        for (const handler of connectionHandlers.slice())
          await handler.restored?.()
      },
      lost: (): void => {
        for (const handler of connectionHandlers.slice()) handler.lost?.()
      },
      epochChanged: (): void => {
        for (const handler of connectionHandlers.slice())
          handler.epochChanged?.()
      },
    },

    publish(event: unknown): void {
      for (const listener of subscribers.slice()) listener(event)
    },

    calls(method: string): Array<{
      params: Readonly<Record<string, unknown>>
      maxResponseBytes: number | undefined
    }> {
      return callLog.get(method) ?? []
    },
  }

  return transport
}
