// @vitest-environment node

import { describe, expect, it } from "vitest"

import {
  PUSH_TEXT_LIMITS,
  PushMessageSchema,
  type PushMessage,
} from "../../protocol/push"
import { APNS_MAX_PAYLOAD_BYTES, apnsBody, apnsPayload } from "./apns-payload"

const IDS = {
  agentId: "researcher",
  sessionId: "session-1",
  occurredAt: "2026-09-20T10:00:00.000Z",
}
const AGENT = { agentName: "Researcher" }
const TITLE = { sessionTitle: "Quarterly notes" }
const ASKED = { requestText: "Approve the draft?" }

const message = (fields: Partial<PushMessage>): PushMessage => ({
  v: 2,
  category: "input",
  locale: "he",
  ...IDS,
  ...fields,
})

describe("APNs payload", () => {
  it.each<[string, Partial<PushMessage>, string, string[], string, string[]]>([
    [
      "a device told no names",
      { category: "completion" },
      "push.completion.title.none",
      [],
      "push.completion.body.none",
      [],
    ],
    [
      "the Agent's name alone",
      { category: "failure", ...AGENT },
      "push.failure.title.agent",
      ["Researcher"],
      "push.failure.body.agent",
      ["Researcher"],
    ],
    [
      "the Session's title alone",
      { category: "failure", ...TITLE },
      "push.failure.title.session",
      ["Quarterly notes"],
      "push.failure.body.session",
      ["Quarterly notes"],
    ],
    [
      "both names",
      { category: "completion", ...AGENT, ...TITLE },
      "push.completion.title.agent-session",
      ["Researcher", "Quarterly notes"],
      "push.completion.body.agent-session",
      ["Researcher", "Quarterly notes"],
    ],
    [
      "a request preview with no names",
      ASKED,
      "push.input.title.none",
      [],
      "push.input.body.none.request",
      ["Approve the draft?"],
    ],
    [
      "both names and a request preview",
      { ...AGENT, ...TITLE, ...ASKED },
      "push.input.title.agent-session",
      ["Researcher", "Quarterly notes"],
      "push.input.body.agent-session.request",
      ["Researcher", "Quarterly notes", "Approve the draft?"],
    ],
    [
      "a request preview with more questions after it",
      { ...AGENT, ...ASKED, requestMore: 2 },
      "push.input.title.agent",
      ["Researcher"],
      "push.input.body.agent.request-more",
      ["Researcher", "Approve the draft?", "2"],
    ],
  ])(
    "names the strings for %s, its texts as their arguments and its ids as top-level strings",
    (_case, fields, titleKey, titleArgs, bodyKey, bodyArgs) => {
      const sent = message(fields)

      expect(apnsPayload(sent)).toEqual({
        aps: {
          alert: {
            "title-loc-key": titleKey,
            "title-loc-args": titleArgs,
            "loc-key": bodyKey,
            "loc-args": bodyArgs,
          },
          sound: "default",
          "thread-id": IDS.sessionId,
        },
        category: sent.category,
        ...IDS,
      })
    }
  )

  it("fits every text at its limit, in three-byte characters, whole", () => {
    const full = PushMessageSchema.parse(
      message({
        agentId: "a".repeat(256),
        sessionId: "s".repeat(256),
        agentName: "€".repeat(PUSH_TEXT_LIMITS.agentName),
        sessionTitle: "€".repeat(PUSH_TEXT_LIMITS.sessionTitle),
        requestText: "€".repeat(PUSH_TEXT_LIMITS.requestText),
        requestMore: 9,
      })
    )

    const body = apnsBody(full)

    expect(new TextEncoder().encode(body).byteLength).toBeLessThanOrEqual(
      APNS_MAX_PAYLOAD_BYTES
    )
    expect(JSON.parse(body)).toEqual(apnsPayload(full))
  })

  it("drops the request preview first, as a Web Push message does, when escaping takes it past 4 KB", () => {
    // Text the gateway never writes, but a message may hold: each unit is
    // escaped to six bytes.
    const escaped = (max: number) => "\u0001".repeat(max)
    const heavy = PushMessageSchema.parse(
      message({
        agentId: "a".repeat(256),
        sessionId: "s".repeat(256),
        agentName: escaped(PUSH_TEXT_LIMITS.agentName),
        sessionTitle: escaped(PUSH_TEXT_LIMITS.sessionTitle),
        requestText: escaped(PUSH_TEXT_LIMITS.requestText),
        requestMore: 9,
      })
    )
    expect(
      new TextEncoder().encode(JSON.stringify(apnsPayload(heavy))).byteLength
    ).toBeGreaterThan(APNS_MAX_PAYLOAD_BYTES)

    const body = apnsBody(heavy)

    expect(new TextEncoder().encode(body).byteLength).toBeLessThanOrEqual(
      APNS_MAX_PAYLOAD_BYTES
    )
    expect(JSON.parse(body)).toEqual(
      apnsPayload({ ...heavy, requestText: undefined, requestMore: undefined })
    )
  })
})
