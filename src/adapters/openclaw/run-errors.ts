export class OpenClawTurnPublicError extends Error {
  constructor(
    readonly code:
      | "HGW_PROVIDER_UNAVAILABLE"
      | "HGW_SEND_UNCERTAIN"
      | "HGW_STOP_UNCERTAIN",
    message: string,
    options?: ErrorOptions
  ) {
    super(message, options)
    this.name = "OpenClawRunPublicError"
  }
}

export function sendUncertain(cause?: unknown) {
  return new OpenClawTurnPublicError(
    "HGW_SEND_UNCERTAIN",
    "OpenClaw may have accepted this turn.",
    { cause }
  )
}
