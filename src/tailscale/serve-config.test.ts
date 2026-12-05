import { describe, expect, it } from "vitest"

import { parseGatewayConfig, type TailnetMode } from "../config"
import { serveConfig, tailnetOrigins } from "./serve-config"

const DNS = "aos.tail1234.ts.net"
const CAPABILITY = "example.com/cap/aos-operator"
const TARGETS = {
  operatorEndpoint: "http://127.0.0.1:41234",
  guestListener: "http://127.0.0.1:4101",
}

/** A parsed tailscale block with these two modes, both web apps named. */
function tailscale(operator: TailnetMode, guest: TailnetMode) {
  return parseGatewayConfig({
    version: 1,
    deploymentId: "production-a",
    listen: { host: "127.0.0.1", port: 4100 },
    publicOrigin: "https://agents.example.com",
    runtime: {
      id: "hermes-main",
      kind: "hermes",
      baseUrl: "http://127.0.0.1:9119",
      tokenFile: "/run/secrets/hermes-token",
      sessionIdleMs: 300_000,
    },
    limits: {
      activeExecutions: 256,
      guestActiveExecutions: 32,
      operatorEventPeers: 256,
      subscriberEvents: 512,
      subscriberBytes: 2_097_152,
    },
    guest: {
      listen: { host: "127.0.0.1", port: 4101 },
      publicOrigin: "https://guests.example.com",
      invitations: {
        keys: [{ id: "current", secretFile: "/run/secrets/invitation-key" }],
      },
    },
    tailscale: {
      hostname: "aos",
      stateDir: "/var/lib/harness-gw/tailscale",
      operatorCapability: CAPABILITY,
      operator: { mode: operator, web: "http://web:4200" },
      guest: { mode: guest, web: "http://web:4201" },
    },
    shutdownGraceMs: 5_000,
  }).tailscale!
}

const OPERATOR_PORT = {
  "/api/v1/": {
    Proxy: "http://127.0.0.1:41234/api/v1/",
    AcceptAppCaps: [CAPABILITY],
  },
  "/": { Proxy: "http://web:4200" },
}
const GUEST_PORT = {
  "/api/v1/": { Proxy: "http://127.0.0.1:4101/api/v1/" },
  "/": { Proxy: "http://web:4201" },
}
const SANDBOX_PORT = { "/": { Proxy: "http://web:4200" } }

describe("serve config", () => {
  it.each<
    [
      TailnetMode,
      TailnetMode,
      Record<string, Record<string, unknown>>,
      string[] | undefined,
    ]
  >([
    ["serve", "off", { 443: OPERATOR_PORT, 8443: SANDBOX_PORT }, undefined],
    [
      "serve",
      "serve",
      { 443: OPERATOR_PORT, 10000: GUEST_PORT, 8443: SANDBOX_PORT },
      undefined,
    ],
    [
      "serve",
      "funnel",
      { 443: OPERATOR_PORT, 10000: GUEST_PORT, 8443: SANDBOX_PORT },
      [`${DNS}:10000`, `${DNS}:8443`],
    ],
    [
      "funnel",
      "off",
      { 443: OPERATOR_PORT, 8443: SANDBOX_PORT },
      [`${DNS}:443`, `${DNS}:8443`],
    ],
    ["off", "serve", { 10000: GUEST_PORT, 8443: SANDBOX_PORT }, undefined],
    ["off", "off", {}, undefined],
  ])(
    "maps operator %s and guest %s to their ports",
    (operator, guest, ports, funnel) => {
      const config = serveConfig(tailscale(operator, guest), DNS, TARGETS)
      expect(config.TCP).toEqual(
        Object.fromEntries(
          Object.keys(ports).map((port) => [port, { HTTPS: true }])
        )
      )
      expect(config.Web).toEqual(
        Object.fromEntries(
          Object.entries(ports).map(([port, Handlers]) => [
            `${DNS}:${port}`,
            { Handlers },
          ])
        )
      )
      expect(
        config.AllowFunnel && Object.keys(config.AllowFunnel).sort()
      ).toEqual(funnel?.sort())
    }
  )

  it.each<[TailnetMode, TailnetMode, string[], string[]]>([
    ["serve", "off", [`https://${DNS}`], []],
    ["funnel", "serve", [`https://${DNS}`], [`https://${DNS}:10000`]],
    ["off", "funnel", [], [`https://${DNS}:10000`]],
    ["off", "off", [], []],
  ])(
    "adds a listener's own tailnet origin when operator is %s and guest %s, never the sandbox's",
    (operator, guest, operatorOrigins, guestOrigins) => {
      expect(tailnetOrigins(tailscale(operator, guest), DNS)).toEqual({
        operator: operatorOrigins,
        guest: guestOrigins,
      })
    }
  )
})
