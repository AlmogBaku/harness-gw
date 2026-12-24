import { RequestError } from "@agentclientprotocol/sdk/experimental/v2/unstable"

import { failureOf, type PublicFailure } from "../../core/failures"

/** A failure the adapter classified itself, the agent's error as its cause. */
export class AcpRuntimeError extends Error {
  constructor(
    readonly kind: PublicFailure["kind"],
    options?: { cause?: unknown }
  ) {
    super(`ACP runtime: ${kind}`, options)
    this.name = "AcpRuntimeError"
  }
}

/** The JSON-RPC codes an ACP agent answers with, by what they mean. */
const AGENT_CODES: Readonly<Record<number, PublicFailure["kind"]>> = {
  [RequestError.sessionNotFound("").code]: "gone",
  [RequestError.authRequired().code]: "runtime_authentication_required",
  [RequestError.invalidParams().code]: "invalid_request",
  [RequestError.invalidRequest().code]: "invalid_request",
  [RequestError.methodNotFound("").code]: "unsupported",
}

/** What a failure of the `acp` runtime means to its caller. */
export function acpFailure(cause: unknown): PublicFailure | undefined {
  if (cause instanceof AcpRuntimeError) return failureOf(cause.kind, cause)
  if (cause instanceof RequestError)
    return failureOf(AGENT_CODES[cause.code] ?? "unavailable", cause)
  return undefined
}
