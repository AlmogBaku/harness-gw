// @vitest-environment node

import { createPublicKey, generateKeyPairSync } from "node:crypto"
import { decodeProtectedHeader, jwtVerify } from "jose"
import { describe, expect, it, vi } from "vitest"

import { captureLogs } from "../../test/support/log-capture"
import type { PushMessage } from "../../protocol/push"
import { apnsBody } from "./apns-payload"
import {
  createApnsSender,
  PROVIDER_TOKEN_REUSE_MS,
  type ApnsResponse,
  type ApnsSenderOptions,
  type ApnsTarget,
  type ApnsTransport,
} from "./apns-sender"
import { createTestTimers } from "./test-utils/timers"

const START = 1_700_000_000_000
const TOKEN = "0f".repeat(32)
const DEVICE: ApnsTarget = { token: TOKEN, environment: "production" }
const IDENTITY = {
  keyId: "KEY0000001",
  teamId: "TEAM000001",
  topic: "com.example.app",
}
const MESSAGE: PushMessage = {
  v: 2,
  category: "input",
  agentId: "researcher",
  sessionId: "session-1",
  occurredAt: "2026-09-20T10:00:00.000Z",
  locale: "en",
  requestText: "Approve the draft?",
}

/** A fresh P-256 pair per run; no key is ever committed. */
const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" })

/** A sender whose requests a fake transport answers with `answer`. */
function sender(
  answer: () => Promise<ApnsResponse> = async () => ({ status: 200, body: "" }),
  options: Partial<ApnsSenderOptions> = {}
) {
  const transport = vi.fn<ApnsTransport>(answer)
  const clock = createTestTimers(START)
  const logs = captureLogs()
  return {
    transport,
    clock,
    logs,
    sender: createApnsSender({
      key: privateKey,
      ...IDENTITY,
      transport,
      logger: logs.logger,
      now: clock.now,
      ...options,
    }),
    /** The provider token each request carried. */
    bearers: () =>
      transport.mock.calls.map(([request]) =>
        request.headers.authorization?.replace(/^bearer /u, "")
      ),
  }
}

describe("APNs sender", () => {
  it.each([
    ["sandbox", "https://api.sandbox.push.apple.com", "high", "10"],
    ["production", "https://api.push.apple.com", "normal", "5"],
  ] as const)(
    "posts to the host the %s environment names, with the headers APNs reads",
    async (environment, origin, urgency, priority) => {
      const test = sender()

      await expect(
        test.sender.send({ token: TOKEN, environment }, MESSAGE, urgency)
      ).resolves.toEqual({ result: "sent" })

      expect(test.transport.mock.calls).toEqual([
        [
          {
            origin,
            path: `/3/device/${TOKEN}`,
            headers: {
              authorization: expect.stringMatching(
                /^bearer [\w-]+\.[\w-]+\.[\w-]+$/u
              ),
              "apns-push-type": "alert",
              "apns-topic": IDENTITY.topic,
              "apns-priority": priority,
              "apns-expiration": `${START / 1000 + 3_600}`,
              "content-type": "application/json",
            },
            body: apnsBody(MESSAGE),
          },
        ],
      ])
    }
  )

  it("signs a provider token the key's public half verifies, reuses it for 50 minutes, and signs anew after", async () => {
    const test = sender()
    const send = () => test.sender.send(DEVICE, MESSAGE, "high")

    await send()
    test.clock.advance(PROVIDER_TOKEN_REUSE_MS - 1)
    await send()
    test.clock.advance(1)
    await send()

    const [first, reused, renewed] = test.bearers()
    expect(reused).toBe(first)
    expect(renewed).not.toBe(first)
    for (const [token, issuedAtMs] of [
      [first, START],
      [renewed, START + PROVIDER_TOKEN_REUSE_MS],
    ] as const) {
      expect(decodeProtectedHeader(token!)).toEqual({
        alg: "ES256",
        kid: IDENTITY.keyId,
      })
      const { payload } = await jwtVerify(token!, createPublicKey(privateKey), {
        currentDate: new Date(issuedAtMs),
      })
      expect(payload).toEqual({
        iss: IDENTITY.teamId,
        iat: issuedAtMs / 1000,
      })
    }
  })

  it.each<[string, () => Promise<ApnsResponse>, "gone" | "failed", number?]>([
    [
      "410",
      async () => ({ status: 410, body: '{"reason":"Unregistered"}' }),
      "gone",
      410,
    ],
    [
      "a bad token",
      async () => ({ status: 400, body: '{"reason":"BadDeviceToken"}' }),
      "gone",
      400,
    ],
    [
      "an unregistered token",
      async () => ({ status: 400, body: '{"reason":"Unregistered"}' }),
      "gone",
      400,
    ],
    [
      "another app's token",
      async () => ({
        status: 400,
        body: '{"reason":"DeviceTokenNotForTopic"}',
      }),
      "gone",
      400,
    ],
    [
      "a payload refused",
      async () => ({ status: 400, body: '{"reason":"PayloadTooLarge"}' }),
      "failed",
      400,
    ],
    [
      "a provider token refused",
      async () => ({ status: 403, body: '{"reason":"InvalidProviderToken"}' }),
      "failed",
      403,
    ],
    [
      "too many requests",
      async () => ({ status: 429, body: '{"reason":"TooManyRequests"}' }),
      "failed",
      429,
    ],
    ["an outage", async () => ({ status: 503, body: "" }), "failed", 503],
    [
      "a transport failure",
      async () => Promise.reject(new Error("socket hang up")),
      "failed",
    ],
  ])("reports %s as %s", async (_case, answer, result, status) => {
    const test = sender(answer)

    await expect(test.sender.send(DEVICE, MESSAGE, "high")).resolves.toEqual({
      result,
      ...(status === undefined ? {} : { status }),
    })
  })

  it("never logs the device token or the provider token, sent or refused", async () => {
    let refuse = false
    const test = sender(async () =>
      refuse
        ? { status: 403, body: '{"reason":"InvalidProviderToken"}' }
        : { status: 200, body: "" }
    )

    await test.sender.send(DEVICE, MESSAGE, "high")
    refuse = true
    await test.sender.send(DEVICE, MESSAGE, "high")

    const logged = JSON.stringify(test.logs.records())
    expect(test.logs.records()).toEqual([
      {
        level: "warn",
        message: "push.apns.failed",
        fields: { status: 403, reason: "InvalidProviderToken" },
      },
    ])
    expect(logged).not.toContain(TOKEN.slice(-8))
    for (const bearer of test.bearers())
      for (const part of bearer!.split(".")) expect(logged).not.toContain(part)
  })
})
