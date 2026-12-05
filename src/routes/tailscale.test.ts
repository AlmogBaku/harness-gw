import { Hono } from "hono"
import { describe, expect, it } from "vitest"

import type { TailscaleState } from "../../protocol/tailscale"
import { registerTailscaleRoutes } from "./tailscale"

const ORIGIN = "http://127.0.0.1:4100"
const SIGN_IN = "https://login.tailscale.com/a/0000synthetic"

function routes(state: TailscaleState) {
  const app = new Hono<{ Variables: { requestId: string } }>()
  registerTailscaleRoutes(app, () => state)
  return app
}

describe("tailscale routes", () => {
  it("answers the node's state as JSON", async () => {
    const response = await routes({
      state: "needs_login",
      loginUrl: SIGN_IN,
    }).request(`${ORIGIN}/api/v1/tailscale`)

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      state: "needs_login",
      loginUrl: SIGN_IN,
    })
  })
})
