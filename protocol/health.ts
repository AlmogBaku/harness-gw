import { z } from "zod"

import { HGW_API_PREFIX } from "./acp"

/**
 * The name `GET /api/v1/healthz` answers as `service`: how a client tells a
 * harness-gw gateway from any other server at an address, such as each device
 * on a tailnet it asks in turn.
 */
export const HGW_SERVICE_NAME = "harness-gw" as const

/** The liveness route, the one route a tailnet request needs no login for. */
export const HGW_HEALTH_PATH = `${HGW_API_PREFIX}/healthz` as const

/**
 * The part of the liveness answer a client reads to identify a gateway:
 * `service` is {@link HGW_SERVICE_NAME}, `version` the gateway's release
 * (`HGW_VERSION`), and `status` `degraded` while a native link is lost. The
 * answer carries more, each native link and the gateway's gauges, which a
 * client need not read.
 */
export const GatewayHealthSchema = z.looseObject({
  service: z.literal(HGW_SERVICE_NAME),
  version: z.string(),
  status: z.enum(["ok", "degraded"]),
})
export type GatewayHealth = z.infer<typeof GatewayHealthSchema>
