// @vitest-environment node

import { createPublicKey, generateKeyPairSync } from "node:crypto"
import {
  createServer,
  type ServerHttp2Session,
  type ServerHttp2Stream,
} from "node:http2"
import type { AddressInfo } from "node:net"
import { decodeProtectedHeader, jwtVerify } from "jose"
import { describe, expect, it, onTestFinished, vi } from "vitest"

import { captureLogs } from "../../test/support/log-capture"
import type { PushMessage } from "../../protocol/push"
import { apnsBody } from "./apns-payload"
import {
  createApnsSender,
  createHttp2Transport,
  PROVIDER_TOKEN_REUSE_MS,
  type ApnsResponse,
  type ApnsSenderOptions,
  type ApnsTarget,
  type ApnsTransport,
} from "./apns-sender"
import { deriveTopicKey, topicFor } from "./sender"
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

/** An APNs answer naming `reason`. */
const answer = (status: number, reason: string): ApnsResponse => ({
  status,
  body: JSON.stringify({ reason }),
})

type Logged = { level: string; message: string; fields: object }

/** The one line a refusal that faults the configuration writes. */
const misconfigured = (reason: string): Logged[] => [
  { level: "error", message: "push.apns.misconfigured", fields: { reason } },
]

/** The one line any other failure writes. */
const refused = (fields: object): Logged[] => [
  { level: "warn", message: "push.apns.failed", fields },
]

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
              "apns-collapse-id": expect.any(String),
              "content-type": "application/json",
            },
            body: apnsBody(MESSAGE),
          },
        ],
      ])
    }
  )

  it("alerts about a Mac's question without a Session, and only while the Mac waits", async () => {
    const test = sender()

    await test.sender.sendMacQuestion(DEVICE, {
      agentName: "Research",
      macName: "Studio",
    })

    const { headers, body } = test.transport.mock.calls[0]![0]
    expect(headers).toMatchObject({
      "apns-priority": "10",
      "apns-expiration": `${START / 1000 + 100}`,
    })
    expect(JSON.parse(body)).toEqual({
      aps: {
        alert: {
          "title-loc-key": "push.mac.title.agent",
          "title-loc-args": ["Research", "Studio"],
          "loc-key": "push.mac.body",
          "loc-args": [],
        },
        sound: "default",
        "thread-id": expect.any(String),
      },
    })
  })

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

  it.each<[string, ApnsResponse | Error, "gone" | "failed", Logged[]]>([
    ["an unregistered token", answer(410, "Unregistered"), "gone", []],
    ["a malformed token", answer(400, "BadDeviceToken"), "gone", []],
    [
      "another app's token",
      answer(400, "DeviceTokenNotForTopic"),
      "failed",
      misconfigured("DeviceTokenNotForTopic"),
    ],
    [
      "a topic the key may not send to",
      answer(400, "TopicDisallowed"),
      "failed",
      misconfigured("TopicDisallowed"),
    ],
    [
      "a malformed topic",
      answer(400, "BadTopic"),
      "failed",
      misconfigured("BadTopic"),
    ],
    [
      "no topic",
      answer(400, "MissingTopic"),
      "failed",
      misconfigured("MissingTopic"),
    ],
    [
      "a provider token APNs cannot verify",
      answer(403, "InvalidProviderToken"),
      "failed",
      misconfigured("InvalidProviderToken"),
    ],
    [
      "an expired provider token",
      answer(403, "ExpiredProviderToken"),
      "failed",
      refused({ status: 403, reason: "ExpiredProviderToken" }),
    ],
    [
      "a payload refused",
      answer(400, "PayloadTooLarge"),
      "failed",
      refused({ status: 400, reason: "PayloadTooLarge" }),
    ],
    [
      "too many requests",
      answer(429, "TooManyRequests"),
      "failed",
      refused({ status: 429, reason: "TooManyRequests" }),
    ],
    [
      "an outage",
      { status: 503, body: "" },
      "failed",
      refused({ status: 503 }),
    ],
    [
      "a transport failure",
      new Error("socket hang up"),
      "failed",
      refused({ code: "unknown" }),
    ],
  ])(
    "answers %s with its outcome and the one line it calls for",
    async (_case, answered, result, logged) => {
      const test = sender(async () => {
        if (answered instanceof Error) throw answered
        return answered
      })

      await expect(test.sender.send(DEVICE, MESSAGE, "high")).resolves.toEqual({
        result,
        ...(answered instanceof Error ? {} : { status: answered.status }),
      })
      expect(test.logs.records()).toEqual(logged)
    }
  )

  it.each([
    ["ExpiredProviderToken", true],
    // Signed again with the same key, it would fail the same way.
    ["InvalidProviderToken", false],
  ] as const)(
    "after a 403 for %s, signs a new provider token for the next send: %s; never retries",
    async (reason, renewed) => {
      const answers = [answer(403, reason), { status: 200, body: "" }]
      const test = sender(async () => answers.shift() ?? answer(200, ""))

      for (let send = 0; send < 3; send += 1)
        await test.sender.send(DEVICE, MESSAGE, "high")

      const [refused, next, after] = test.bearers()
      expect(test.transport).toHaveBeenCalledTimes(3)
      expect(next !== refused).toBe(renewed)
      expect(after).toBe(next)
    }
  )

  it("collapses a Session's notifications by the keyed topic the Web Push sender derives, within APNs's 64 bytes", async () => {
    const test = sender()
    const later = {
      ...MESSAGE,
      category: "completion" as const,
      occurredAt: "2026-09-20T10:05:00.000Z",
    }

    for (const message of [MESSAGE, later, { ...MESSAGE, sessionId: "s-2" }])
      await test.sender.send(DEVICE, message, "high")

    const [first, again, other] = test.transport.mock.calls.map(
      ([request]) => request.headers["apns-collapse-id"]
    )
    const { d } = privateKey.export({ format: "jwk" })
    const topicKey = await deriveTopicKey(
      new Uint8Array(Buffer.from(d ?? "", "base64url"))
    )
    expect(first).toBe(
      await topicFor(topicKey, MESSAGE.agentId, MESSAGE.sessionId)
    )
    expect(again).toBe(first)
    expect(other).not.toBe(first)
    expect(new TextEncoder().encode(first).byteLength).toBeLessThanOrEqual(64)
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
        level: "error",
        message: "push.apns.misconfigured",
        fields: { reason: "InvalidProviderToken" },
      },
    ])
    expect(logged).not.toContain(TOKEN.slice(-8))
    for (const bearer of test.bearers())
      for (const part of bearer!.split(".")) expect(logged).not.toContain(part)
  })
})

describe("APNs HTTP/2 transport", () => {
  it("drops a connection that leaves a request unanswered, and opens a new one for the next", async () => {
    // A cleartext HTTP/2 server on loopback: the first request it hears is
    // never answered, every later one is.
    const server = createServer()
    const sessions: ServerHttp2Session[] = []
    server.on("session", (session) => sessions.push(session))
    let streams = 0
    server.on("stream", (stream: ServerHttp2Stream) => {
      streams += 1
      if (streams > 1) stream.respond({ ":status": 200 }, { endStream: true })
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    onTestFinished(
      () =>
        new Promise<void>((resolve) => {
          for (const session of sessions) session.destroy()
          server.close(() => resolve())
        })
    )
    const { port } = server.address() as AddressInfo
    const transport = createHttp2Transport({ timeoutMs: 20 })
    const request = {
      origin: `http://127.0.0.1:${port}`,
      path: `/3/device/${TOKEN}`,
      headers: {},
      body: "{}",
    }

    await expect(transport(request)).rejects.toThrow()
    await expect(transport(request)).resolves.toEqual({ status: 200, body: "" })
    await expect(transport(request)).resolves.toEqual({ status: 200, body: "" })

    // The silent connection was dropped; the new one is kept.
    expect(sessions).toHaveLength(2)
  })
})
