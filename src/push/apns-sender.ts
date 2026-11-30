import type { KeyObject } from "node:crypto"
import { connect, type ClientHttp2Session } from "node:http2"
import { SignJWT } from "jose"

import type { Logger } from "../../lifecycle"
import type { ApnsRegistration } from "../../protocol/push"
import { apnsBody } from "./apns-payload"
import {
  deriveTopicKey,
  topicFor,
  TTL_SECONDS,
  type PushSender,
} from "./sender"

/** Where each APNs environment is reached; nothing else names a host. */
const APNS_ORIGINS = {
  sandbox: "https://api.sandbox.push.apple.com",
  production: "https://api.push.apple.com",
} as const satisfies Record<ApnsRegistration["environment"], string>

/** What one APNs device is addressed by. */
export type ApnsTarget = Pick<ApnsRegistration, "token" | "environment">

/** One request to APNs, and what it answered. */
export type ApnsRequest = {
  origin: string
  path: string
  headers: Record<string, string>
  body: string
}
export type ApnsResponse = { status: number; body: string }
export type ApnsTransport = (request: ApnsRequest) => Promise<ApnsResponse>

/**
 * How long one provider token is used: Apple refuses one older than an hour,
 * and one renewed more often than every 20 minutes.
 */
export const PROVIDER_TOKEN_REUSE_MS = 50 * 60_000

/**
 * Whether APNs will never deliver to this token again: `410`, which it sends
 * for an unregistered token, or a `400` for a malformed one. Nothing else
 * removes a device, since a misconfigured topic would refuse every one.
 */
const isGone = (status: number, reason: string | undefined) =>
  status === 410 || (status === 400 && reason === "BadDeviceToken")

/** The reasons that fault the gateway's configuration, never the device. */
const CONFIGURATION_REASONS = new Set([
  "DeviceTokenNotForTopic",
  "TopicDisallowed",
  "BadTopic",
  "MissingTopic",
  "InvalidProviderToken",
])

/** Apple's reasons are one word; any other answer is not logged. */
const REASON = /^[A-Za-z]{1,64}$/u

/** The reason an APNs answer names, when it is one word. */
function reasonOf(body: string) {
  try {
    const { reason } = JSON.parse(body) as { reason?: unknown }
    return typeof reason === "string" && REASON.test(reason)
      ? reason
      : undefined
  } catch {
    return undefined
  }
}

/** A transport failure's code, such as `ECONNREFUSED`, and never its text. */
function codeOf(error: unknown) {
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? error.code
      : undefined
  return typeof code === "string" && /^[A-Z0-9_]{1,64}$/u.test(code)
    ? code
    : "unknown"
}

/** The 32-byte private scalar of a P-256 key, as the topic key is derived from. */
function privateScalar(key: KeyObject) {
  return new Uint8Array(
    Buffer.from(key.export({ format: "jwk" }).d ?? "", "base64url")
  )
}

export type ApnsSenderOptions = {
  /** The `.p8` token-signing key, P-256. */
  key: KeyObject
  keyId: string
  teamId: string
  /** The app's bundle id, which every notification is for. */
  topic: string
  transport?: ApnsTransport
  logger?: Logger
  now?: () => number
}

/**
 * Sends one notification to one APNs device, at the host its registration's
 * environment names, under one provider token reused for 50 minutes or until
 * APNs reports it expired. Its collapse id is the keyed Session topic the Web Push
 * sender derives, from this key's private scalar, so a newer notification
 * about a Session replaces the older one. Every failure is a result rather
 * than a throw. A refusal is logged with its status and Apple's reason, one
 * that faults the configuration at error level, and a transport failure with
 * its code: never the device token, the provider token, or the notification.
 */
export function createApnsSender({
  key,
  keyId,
  teamId,
  topic,
  transport = createHttp2Transport(),
  logger,
  now = Date.now,
}: ApnsSenderOptions): PushSender<ApnsTarget> {
  let providerToken: { issuedAtMs: number; value: Promise<string> } | undefined
  /** Derived once, by the first send, so a failure is a result and never a throw. */
  let collapseKey: Promise<CryptoKey> | undefined

  const bearer = () => {
    const issuedAtMs = now()
    if (
      providerToken === undefined ||
      issuedAtMs - providerToken.issuedAtMs >= PROVIDER_TOKEN_REUSE_MS
    ) {
      const value = new SignJWT({})
        .setProtectedHeader({ alg: "ES256", kid: keyId })
        .setIssuer(teamId)
        .setIssuedAt(Math.floor(issuedAtMs / 1000))
        .sign(key)
      const signed = { issuedAtMs, value }
      providerToken = signed
      // A signature that failed is not kept for the next send to reuse.
      value.catch(() => {
        if (providerToken === signed) providerToken = undefined
      })
    }
    return providerToken.value
  }

  return {
    async send({ token, environment }, message, urgency) {
      let response: ApnsResponse
      try {
        collapseKey ??= deriveTopicKey(privateScalar(key))
        const collapseId = await topicFor(
          await collapseKey,
          message.agentId,
          message.sessionId
        )
        response = await transport({
          origin: APNS_ORIGINS[environment],
          path: `/3/device/${encodeURIComponent(token)}`,
          headers: {
            authorization: `bearer ${await bearer()}`,
            "apns-push-type": "alert",
            "apns-topic": topic,
            "apns-priority": urgency === "high" ? "10" : "5",
            "apns-expiration": `${Math.floor(now() / 1000) + TTL_SECONDS}`,
            "apns-collapse-id": collapseId,
            "content-type": "application/json",
          },
          body: apnsBody(message),
        })
      } catch (error) {
        logger?.warn({ code: codeOf(error) }, "push.apns.failed")
        return { result: "failed" }
      }
      const { status } = response
      if (status === 200) return { result: "sent" }
      const reason = reasonOf(response.body)
      if (isGone(status, reason)) return { result: "gone", status }
      // An expired token is signed anew by the next send. One APNs cannot
      // verify would fail the same way re-signed, so it stays a fault of the
      // configuration, and renewing it would only near Apple's refresh limit.
      if (status === 403 && reason === "ExpiredProviderToken")
        providerToken = undefined
      if (reason && CONFIGURATION_REASONS.has(reason))
        logger?.error({ reason }, "push.apns.misconfigured")
      else
        logger?.warn({ status, ...(reason && { reason }) }, "push.apns.failed")
      return { result: "failed", status }
    },
  }
}

/** A request this slow fails; APNs answers in well under a second. */
const REQUEST_TIMEOUT_MS = 10_000
/** The most of an answer kept: APNs answers with a reason, or nothing. */
const MAX_ANSWER_BYTES = 4_096

/**
 * APNs over `node:http2`: Bun's `fetch` offers no HTTP/2, and APNs speaks
 * nothing else. One connection per origin is opened on first use and kept, as
 * Apple asks; one that closes, fails, or leaves a request unanswered for
 * `timeoutMs` is dropped, and the next request opens another. The
 * connections never hold the process open.
 */
export function createHttp2Transport({
  timeoutMs = REQUEST_TIMEOUT_MS,
}: { timeoutMs?: number } = {}): ApnsTransport {
  const sessions = new Map<string, ClientHttp2Session>()
  const forget = (origin: string, session: ClientHttp2Session) => {
    if (sessions.get(origin) === session) sessions.delete(origin)
  }
  const sessionFor = (origin: string) => {
    const open = sessions.get(origin)
    if (open && !open.closed && !open.destroyed) return open
    const session = connect(origin)
    session.unref()
    // A closing or failed connection is forgotten, so the next request opens
    // another; its pending requests fail on their own.
    for (const event of ["close", "goaway", "error"])
      session.on(event, () => forget(origin, session))
    sessions.set(origin, session)
    return session
  }
  return ({ origin, path, headers, body }) =>
    new Promise((resolve, reject) => {
      const session = sessionFor(origin)
      const stream = session.request({
        ":method": "POST",
        ":path": path,
        ...headers,
      })
      // A connection that stopped answering would hold every later request
      // too, so the whole connection goes, and the next request opens anew.
      stream.setTimeout(timeoutMs, () => {
        forget(origin, session)
        session.destroy()
      })
      let status: number | undefined
      const chunks: Buffer[] = []
      let size = 0
      stream.on("response", (answer) => {
        status = Number(answer[":status"])
      })
      stream.on("data", (chunk: Buffer) => {
        size += chunk.byteLength
        if (size <= MAX_ANSWER_BYTES) chunks.push(chunk)
      })
      stream.on("end", () => {
        if (status !== undefined)
          resolve({ status, body: Buffer.concat(chunks).toString("utf8") })
      })
      stream.on("error", reject)
      stream.on("close", () =>
        reject(new Error("The APNs request closed unanswered"))
      )
      stream.end(body)
    })
}
