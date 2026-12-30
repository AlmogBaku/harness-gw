import type {
  MacQuestion,
  PushCategory,
  PushMessage,
} from "../../protocol/push"
import { fitPushMessage } from "./sender"

/** Groups the questions of Macs, and lets a newer one replace an older. */
export const MAC_QUESTION_ID = "mac-question"

/** The most a regular APNs notification's payload may be, in bytes. */
export const APNS_MAX_PAYLOAD_BYTES = 4_096

/**
 * What one APNs device is sent. The gateway writes no words: `aps.alert`
 * names a title and a body by localization key, with the message's own text
 * as their arguments, and the app holds the strings. The ids travel
 * top-level, each a string, for the app to open the Session with.
 */
export type ApnsPayload = {
  aps: {
    alert: {
      "title-loc-key": string
      "title-loc-args": string[]
      "loc-key": string
      "loc-args": string[]
    }
    sound: "default"
    "thread-id": string
  }
  category: PushCategory
  agentId: string
  sessionId: string
  occurredAt: string
}

/**
 * `message` as APNs carries it. A key names the category and which of the
 * message's texts are present, so each arrangement has a string of its own:
 * `push.<category>.title.<names>` with the names as arguments, and
 * `push.<category>.body.<names>[.request|.request-more]` with the names, the
 * request preview, and how many more questions follow it. `<names>` is
 * `none`, `agent`, `session` or `agent-session`.
 */
export function apnsPayload({
  category,
  agentId,
  sessionId,
  occurredAt,
  agentName,
  sessionTitle,
  requestText,
  requestMore,
}: PushMessage): ApnsPayload {
  // One test decides both the key's names and the arguments they stand for.
  const present = (
    [
      ["agent", agentName],
      ["session", sessionTitle],
    ] as const
  ).flatMap(([part, name]) => (name === undefined ? [] : [{ part, name }]))
  const names = present.map(({ name }) => name)
  const shape = present.map(({ part }) => part).join("-") || "none"
  const request =
    requestText === undefined
      ? []
      : [requestText, ...(requestMore === undefined ? [] : [`${requestMore}`])]
  const asked = ["", ".request", ".request-more"][request.length]
  return {
    aps: {
      alert: {
        "title-loc-key": `push.${category}.title.${shape}`,
        "title-loc-args": names,
        "loc-key": `push.${category}.body.${shape}${asked}`,
        "loc-args": [...names, ...request],
      },
      sound: "default",
      "thread-id": sessionId,
    },
    category,
    agentId,
    sessionId,
    occurredAt,
  }
}

const encoder = new TextEncoder()

/**
 * The request body for `message`, under the APNs limit: past it, its text is
 * dropped as a Web Push message's is, the request preview first.
 */
export function apnsBody(message: PushMessage): string {
  const body = (fitted: PushMessage) => JSON.stringify(apnsPayload(fitted))
  return body(
    fitPushMessage(
      message,
      (fitted) =>
        encoder.encode(body(fitted)).byteLength <= APNS_MAX_PAYLOAD_BYTES
    )
  )
}

/**
 * The request body for a Mac's question. It names no Session, so a tap only
 * opens the app, which asks the Mac what waits. Without `names` the text
 * names neither the Agent nor the Mac.
 */
export function apnsMacQuestionBody(names?: MacQuestion): string {
  return JSON.stringify({
    aps: {
      alert: {
        "title-loc-key": `push.mac.title.${names ? "agent" : "none"}`,
        "title-loc-args": names ? [names.agentName, names.macName] : [],
        "loc-key": "push.mac.body",
        "loc-args": [],
      },
      sound: "default",
      "thread-id": MAC_QUESTION_ID,
    },
  })
}
