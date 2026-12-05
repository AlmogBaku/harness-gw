import { HGW_API_PREFIX } from "../../protocol/acp"
import {
  TAILSCALE_STATE_PATH,
  TailscaleStateSchema,
  type TailscaleState,
} from "../../protocol/tailscale"
import type { GatewayRouteApp } from "./types"

/**
 * The embedded node's state, with its sign-in URL while it waits for one, on
 * the operator listener alone: whoever opens that URL chooses the tailnet the
 * gateway joins, which the operator already may, and a guest never can.
 */
export function registerTailscaleRoutes(
  app: GatewayRouteApp,
  state: () => TailscaleState
) {
  app.get(`${HGW_API_PREFIX}${TAILSCALE_STATE_PATH}`, (context) =>
    context.json(TailscaleStateSchema.parse(state()))
  )
}
