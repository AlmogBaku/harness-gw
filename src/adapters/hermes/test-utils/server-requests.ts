/**
 * serverRequests — the server→client request half of a Hermes gateway, driven
 * by the vendored `JsonRpcRequestChannel` itself. Hermes' gateway still asks
 * `sudo`, `secret` and `vault.*` this way; its questions and approvals are
 * events instead.
 *
 * Using the real channel keeps a test honest about the parts the gateway does not own:
 * handlers run in registration order, a declined request is answered `-32601`
 * by the channel, `respond` is idempotent and swallows a dead socket, and an
 * `open_requests` entry is re-delivered with `replayed: true`.
 *
 * Usage:
 *
 *   const requests = serverRequests()
 *   requests.transport.subscribeRequests(handler)
 *   const id = requests.deliver("sudo", { session_id: "stored", command: "ls" })
 *   expect(requests.refusal(id)).toBeUndefined()
 */

import {
  JsonRpcRequestChannel,
  type ServerRequestHandler,
} from "../vendor/hermes-shared/json-rpc-channel"

export type ServerRequestsHarness = {
  /** The transport surface a request handler subscribes to. */
  transport: {
    subscribeRequests(handler: ServerRequestHandler): () => void
    connected(): boolean
  }
  /** Deliver one live server→client request; returns its `srq-…` id. */
  deliver(method: string, params: Record<string, unknown>): string
  /** Re-deliver every `open_requests` entry of an RPC result, as a reconnect does. */
  deliverOpen(result: unknown): void
  /** Every frame written back to Hermes, decoded. */
  frames(): Array<Record<string, unknown>>
  /** The JSON-RPC `error` written for `id`, if the request was refused. */
  refusal(id: string): { code?: number; message?: string } | undefined
  /** Drop the socket: later writes are swallowed and `connected()` is false. */
  disconnect(): void
  reconnect(): void
}

export function serverRequests(): ServerRequestsHarness {
  const written: Array<Record<string, unknown>> = []
  let open = true
  const channel = new JsonRpcRequestChannel()
  const socket = {
    send(text: string) {
      if (!open) throw new Error("socket closed")
      written.push(JSON.parse(text) as Record<string, unknown>)
    },
  }
  channel.attach(socket)
  let sequence = 0

  return {
    transport: {
      subscribeRequests: (handler) => channel.onRequest(handler),
      connected: () => open,
    },
    deliver(method, params) {
      sequence += 1
      const id = `srq-${sequence.toString(16).padStart(12, "0")}`
      channel.handleFrame(
        JSON.stringify({ jsonrpc: "2.0", id, method, params })
      )
      return id
    },
    deliverOpen(result) {
      const open_requests = (result as { open_requests?: unknown })
        ?.open_requests
      if (!Array.isArray(open_requests)) return
      for (const entry of open_requests as Array<Record<string, unknown>>)
        channel.deliverRequest(
          entry.id as string,
          entry.method as string,
          (entry.params ?? {}) as Record<string, unknown>,
          true
        )
    },
    frames: () => written,
    refusal: (id) =>
      written.find((frame) => frame.id === id && frame.error !== undefined)
        ?.error as { code?: number; message?: string } | undefined,
    disconnect() {
      open = false
      channel.detach(new Error("socket closed"))
    },
    reconnect() {
      open = true
      channel.attach(socket)
    },
  }
}
