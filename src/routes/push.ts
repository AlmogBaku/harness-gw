import {
  MacQuestionSchema,
  PushInfoSchema,
  PushRegistrationSchema,
  PushUnregistrationSchema,
  type PushUnregistration,
} from "../../protocol/push"
import type { GatewayAppOptions } from "../app"
import { parsePushEndpoint } from "../push/endpoint"
import { PushRegistrationLimitError } from "../push/registrations"
import { boundedJson, errorResponse } from "./http"
import type { GatewayRouteApp } from "./types"

const PUSH_PATH = "/api/v1/push"
const SUBSCRIPTIONS_PATH = `${PUSH_PATH}/subscriptions`
const MAC_QUESTION_PATH = `${PUSH_PATH}/mac-question`

/**
 * The operator's own push subscriptions. A deployment without push answers the
 * discovery read with `not-configured` so the browser can stay quiet about a
 * capability it does not have, and refuses the writes outright. One with push
 * refuses a write naming a transport it does not send through.
 */
export function registerPushRoutes(
  app: GatewayRouteApp,
  options: GatewayAppOptions,
  resolvePrincipal: (request: Request) => string
) {
  const { push } = options

  /** The refusal for a device whose transport this deployment lacks, if it does. */
  const unavailable = ({ transport }: Pick<PushUnregistration, "transport">) =>
    (transport === "apns" ? push?.apns : push?.publicKey)
      ? undefined
      : errorResponse(
          "unsupported",
          400,
          `This deployment does not send notifications through ${transport === "apns" ? "APNs" : "Web Push"}.`
        )

  app.get(PUSH_PATH, (context) =>
    context.json(
      PushInfoSchema.parse({
        ...(push?.publicKey
          ? { status: "available", publicKey: push.publicKey }
          : { status: "not-configured" }),
        ...(push?.apns ? { apns: true } : {}),
      })
    )
  )

  app.put(SUBSCRIPTIONS_PATH, async (context) => {
    if (!push) return errorResponse("not_found", 404)
    const body = PushRegistrationSchema.safeParse(
      await boundedJson(context.req.raw)
    )
    if (!body.success) return errorResponse("invalid_request", 400)
    const registration = body.data
    const refusal = unavailable(registration)
    if (refusal) return refusal
    // The gateway will post to this endpoint unattended, so it is checked here
    // rather than only when the first notification is owed. An APNs token
    // names no host: the gateway sends it only to Apple's.
    if (registration.transport !== "apns")
      try {
        parsePushEndpoint(registration.subscription.endpoint)
      } catch {
        return errorResponse("invalid_request", 400)
      }
    try {
      await push.registrations.put(
        resolvePrincipal(context.req.raw),
        registration
      )
    } catch (cause) {
      if (cause instanceof PushRegistrationLimitError)
        return errorResponse("registration_limit_exceeded", 409)
      throw cause
    }
    return new Response(null, { status: 204 })
  })

  app.post(MAC_QUESTION_PATH, async (context) => {
    if (!push) return errorResponse("not_found", 404)
    const refusal = unavailable({ transport: "apns" })
    if (refusal) return refusal
    const body = MacQuestionSchema.safeParse(await boundedJson(context.req.raw))
    if (!body.success) return errorResponse("invalid_request", 400)
    await push.macQuestion?.(resolvePrincipal(context.req.raw), body.data)
    return new Response(null, { status: 204 })
  })

  app.delete(SUBSCRIPTIONS_PATH, async (context) => {
    if (!push) return errorResponse("not_found", 404)
    const body = PushUnregistrationSchema.safeParse(
      await boundedJson(context.req.raw)
    )
    if (!body.success) return errorResponse("invalid_request", 400)
    const refusal = unavailable(body.data)
    if (refusal) return refusal
    await push.registrations.remove(
      resolvePrincipal(context.req.raw),
      body.data
    )
    return new Response(null, { status: 204 })
  })
}
