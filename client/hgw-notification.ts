import type { z } from "zod"

import { tolerant } from "./tolerant"
import type { AcpConnection } from "./types"

/** Runs `handler` for every notification of `method` the gateway sends. */
export function subscribeHgwNotification<Value>(
  connection: Pick<AcpConnection, "subscribeNotification">,
  method: string,
  schema: Pick<z.ZodType<Value>, "safeParse">,
  handler: (value: Value) => void
) {
  return connection.subscribeNotification(method, (params) => {
    const parsed = tolerant(schema).safeParse(params)
    if (parsed.success) handler(parsed.data)
  })
}
