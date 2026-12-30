import { z } from "zod"

import { HGW_REQUEST_TEXT_MAX, IdentifierSchema } from "./acp"

/**
 * Push contract shared by the browser, the service worker, and the gateway. A
 * device registers through one transport, Web Push or APNs. One Web Push
 * message is about one Session. It always carries the category, the Agent and
 * Session ids, when the Session's newest event happened, and the device
 * locale. A device whose registration is under 30 days old may also get the
 * Agent's name, the Session's title, and a preview of what is asked: each one
 * line, cut to its `PUSH_TEXT_LIMITS` entry, with credentials masked. Every
 * encrypted message is padded to one size.
 */

export const PushCategorySchema = z.enum(["input", "failure", "completion"])
export type PushCategory = z.infer<typeof PushCategorySchema>

/** Which category, if any, an execution event notifies as. */
export function categoryOf(type: string): PushCategory | undefined {
  switch (type) {
    case "attention-requested":
      return "input"
    case "turn-failed":
      return "failure"
    case "turn-finished":
      return "completion"
    default:
      return undefined
  }
}

export const PushLocaleSchema = z.enum(["en", "he"])
export type PushLocale = z.infer<typeof PushLocaleSchema>

/** No input for this long makes a foreground connection non-present. */
export const PRESENCE_IDLE_MS = 180_000
/** Foreground connections re-send their focus report at this cadence. */
export const PRESENCE_HEARTBEAT_MS = 60_000
/** A connection present within this window still holds pushes. */
export const PRESENCE_GRACE_MS = 60_000
/**
 * The same window for a principal with no connection left at all. A closed
 * connection may still be a reload or an in-app navigation, which reopens the
 * socket and reports presence again: that is one round trip, so this covers a
 * reconnect and nothing more. Anything longer would delay the notification an
 * operator who really left is owed, inside a 3-second input window.
 */
export const PRESENCE_CLOSED_GRACE_MS = 2_000
/**
 * Fixed window from a category's first event. When it closes, each Session
 * that had an event inside it gets one push, about its newest one.
 */
export const COALESCE_WINDOW_MS: Readonly<Record<PushCategory, number>> = {
  input: 3_000,
  failure: 5_000,
  completion: 20_000,
}

/** The longest each text field may be, in UTF-16 units, as zod's `.max` counts. */
export const PUSH_TEXT_LIMITS = {
  agentName: 64,
  sessionTitle: 120,
  requestText: HGW_REQUEST_TEXT_MAX,
} as const

const pushText = (max: number) => z.string().min(1).max(max)

/**
 * The encrypted payload a device receives. `v` versions it on its own, apart
 * from the ACP wire version; `requestMore` counts the questions asked
 * after the one `requestText` previews.
 */
export const PushMessageSchema = z.strictObject({
  v: z.literal(2),
  category: PushCategorySchema,
  agentId: IdentifierSchema,
  sessionId: IdentifierSchema,
  occurredAt: z.iso.datetime(),
  locale: PushLocaleSchema,
  agentName: pushText(PUSH_TEXT_LIMITS.agentName).optional(),
  sessionTitle: pushText(PUSH_TEXT_LIMITS.sessionTitle).optional(),
  requestText: pushText(PUSH_TEXT_LIMITS.requestText).optional(),
  requestMore: z.number().int().min(1).optional(),
})
export type PushMessage = z.infer<typeof PushMessageSchema>

/**
 * `POST /push/mac-question`: an agent asks to use a Mac, and nobody answered
 * there yet. The gateway cuts each name to one masked line.
 */
export const MacQuestionSchema = z.strictObject({
  agentName: pushText(256),
  macName: pushText(256),
})
export type MacQuestion = z.infer<typeof MacQuestionSchema>

export const PushCategoriesSchema = z.strictObject({
  input: z.boolean(),
  failure: z.boolean(),
  completion: z.boolean(),
})
export type PushCategories = z.infer<typeof PushCategoriesSchema>

const Base64UrlSchema = z.string().regex(/^[A-Za-z0-9_-]+$/u)

/** `PushSubscription.toJSON()` as the browser produces it. */
export const PushSubscriptionJsonSchema = z.strictObject({
  endpoint: z.string().max(2_048),
  expirationTime: z.number().int().nullable().optional(),
  keys: z.strictObject({
    p256dh: Base64UrlSchema.length(87),
    auth: Base64UrlSchema.length(22),
  }),
})
export type PushSubscriptionJson = z.infer<typeof PushSubscriptionJsonSchema>

/** Present, and `true`, only where the deployment also sends through APNs. */
const apnsAvailability = { apns: z.literal(true).optional() }

/**
 * `GET /push`: `status` and `publicKey` are Web Push's, and `apns` says
 * whether a device may register through APNs.
 */
export const PushInfoSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("not-configured"), ...apnsAvailability }),
  z.strictObject({
    status: z.literal("available"),
    publicKey: Base64UrlSchema.length(87),
    ...apnsAvailability,
  }),
])
export type PushInfo = z.infer<typeof PushInfoSchema>

/** What a device asks to be told, whatever its transport. */
const devicePreferences = {
  locale: PushLocaleSchema,
  categories: PushCategoriesSchema,
}

/** A browser's registration; one that names no `transport` is this one. */
export const WebPushRegistrationSchema = z.strictObject({
  transport: z.literal("web-push").optional(),
  subscription: PushSubscriptionJsonSchema,
  ...devicePreferences,
})
export type WebPushRegistration = z.infer<typeof WebPushRegistrationSchema>

/** An APNs device token: 32 to 100 bytes as hex, in either case, kept lowercase. */
export const ApnsDeviceTokenSchema = z
  .string()
  .regex(/^(?:[0-9a-f]{2}){32,100}$/iu)
  .toLowerCase()

/**
 * A device's APNs registration: its token, and the APNs environment that
 * issued it. The topic and the credentials the gateway sends with are its own
 * configuration, never a device's.
 */
export const ApnsRegistrationSchema = z.strictObject({
  transport: z.literal("apns"),
  token: ApnsDeviceTokenSchema,
  environment: z.enum(["sandbox", "production"]),
  ...devicePreferences,
})
export type ApnsRegistration = z.infer<typeof ApnsRegistrationSchema>

/** `PUT /push/subscriptions`: one device, by its transport. */
export const PushRegistrationSchema = z.discriminatedUnion("transport", [
  WebPushRegistrationSchema,
  ApnsRegistrationSchema,
])
export type PushRegistration = z.infer<typeof PushRegistrationSchema>

/** `DELETE /push/subscriptions`: one device, by its transport's own key. */
export const PushUnregistrationSchema = z.discriminatedUnion("transport", [
  z.strictObject({
    transport: z.literal("web-push").optional(),
    endpoint: z.string().max(2_048),
  }),
  z.strictObject({
    transport: z.literal("apns"),
    token: ApnsDeviceTokenSchema,
  }),
])
export type PushUnregistration = z.infer<typeof PushUnregistrationSchema>
