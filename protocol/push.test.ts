import { describe, expect, it } from "vitest"

import {
  categoryOf,
  PUSH_TEXT_LIMITS,
  PushMessageSchema,
  PushRegistrationSchema,
  PushUnregistrationSchema,
} from "./push"

const base = {
  v: 2,
  category: "input",
  agentId: "agent",
  sessionId: "session",
  occurredAt: "2026-09-20T10:00:00.000Z",
  locale: "en",
} as const

describe("push contract", () => {
  it("maps lifecycle events to the three categories and ignores the rest", () => {
    expect(categoryOf("attention-requested")).toBe("input")
    expect(categoryOf("turn-failed")).toBe("failure")
    expect(categoryOf("turn-finished")).toBe("completion")
    expect(categoryOf("turn-started")).toBeUndefined()
    expect(categoryOf("attention-resolved")).toBeUndefined()
  })

  it.each([
    ["the ids alone", base, true],
    [
      "every text field at its limit",
      {
        ...base,
        agentName: "a".repeat(PUSH_TEXT_LIMITS.agentName),
        sessionTitle: "t".repeat(PUSH_TEXT_LIMITS.sessionTitle),
        requestText: "q".repeat(PUSH_TEXT_LIMITS.requestText),
        requestMore: 2,
      },
      true,
    ],
    ["a count", { ...base, count: 1 }, false],
    ["the first version", { ...base, v: 1 }, false],
    ["no Session id", { ...base, sessionId: undefined }, false],
    [
      "a title past its limit",
      { ...base, sessionTitle: "t".repeat(PUSH_TEXT_LIMITS.sessionTitle + 1) },
      false,
    ],
    ["an empty name", { ...base, agentName: "" }, false],
    ["no further question", { ...base, requestMore: 0 }, false],
    ["a field it does not define", { ...base, title: "leak" }, false],
  ])(
    "accepts only a v2 message about one Session: %s",
    (_case, message, valid) => {
      expect(PushMessageSchema.safeParse(message).success).toBe(valid)
    }
  )

  const subscription = {
    endpoint: "https://push.example/abc",
    keys: { p256dh: "A".repeat(87), auth: "B".repeat(22) },
  }
  const preferences = {
    locale: "he",
    categories: { input: true, failure: true, completion: false },
  }
  const webPush = { subscription, ...preferences }
  const TOKEN = "0f".repeat(32)
  const apns = {
    transport: "apns",
    token: TOKEN,
    environment: "sandbox",
    ...preferences,
  }

  it.each([
    ["Web Push naming no transport", PushRegistrationSchema, webPush, true],
    [
      "Web Push naming its transport",
      PushRegistrationSchema,
      { ...webPush, transport: "web-push" },
      true,
    ],
    ["APNs", PushRegistrationSchema, apns, true],
    [
      "an unknown locale",
      PushRegistrationSchema,
      { ...webPush, locale: "fr" },
      false,
    ],
    [
      "an unknown transport",
      PushRegistrationSchema,
      { ...webPush, transport: "fcm" },
      false,
    ],
    [
      "an APNs token that is not hex",
      PushRegistrationSchema,
      { ...apns, token: "0g".repeat(32) },
      false,
    ],
    [
      "an APNs token under 32 bytes",
      PushRegistrationSchema,
      { ...apns, token: "0f".repeat(31) },
      false,
    ],
    [
      "an APNs token past 100 bytes",
      PushRegistrationSchema,
      { ...apns, token: "0f".repeat(101) },
      false,
    ],
    [
      "an unknown APNs environment",
      PushRegistrationSchema,
      { ...apns, environment: "development" },
      false,
    ],
    [
      "a Web Push subscription smuggled into APNs",
      PushRegistrationSchema,
      { ...apns, subscription },
      false,
    ],
    // The topic and credentials are the gateway's configuration.
    [
      "an APNs topic",
      PushRegistrationSchema,
      { ...apns, topic: "com.example.app" },
      false,
    ],
    [
      "a Web Push removal naming no transport",
      PushUnregistrationSchema,
      { endpoint: subscription.endpoint },
      true,
    ],
    [
      "an APNs removal",
      PushUnregistrationSchema,
      { transport: "apns", token: TOKEN },
      true,
    ],
    [
      "an APNs removal by endpoint",
      PushUnregistrationSchema,
      { transport: "apns", endpoint: subscription.endpoint },
      false,
    ],
  ] as const)(
    "accepts a device by its transport's own fields: %s",
    (_case, schema, body, valid) => {
      expect(schema.safeParse(body).success).toBe(valid)
    }
  )

  it("keeps an APNs token lowercase, as the device's one key", () => {
    expect(
      PushRegistrationSchema.parse({ ...apns, token: TOKEN.toUpperCase() })
    ).toMatchObject({ token: TOKEN })
  })
})
