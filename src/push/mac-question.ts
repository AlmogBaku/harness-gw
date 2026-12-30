import type { Logger } from "../../lifecycle"
import { PUSH_TEXT_LIMITS, type MacQuestion } from "../../protocol/push"
import { previewText } from "../core/request-text"
import type { ApnsSender } from "./apns-sender"
import { CONTENT_FRESH_MS } from "./dispatcher"
import { deviceOf, type PushRegistrations } from "./registrations"

/** Tells one principal's Apple devices that an agent asks to use a Mac. */
export type MacQuestionPush = (
  principalId: string,
  question: MacQuestion
) => Promise<void>

/**
 * The Mac's own question, which no Session holds, so neither windows nor
 * presence gate it: the Mac calls only once nobody answered there. It goes to
 * the principal's APNs devices that asked for `input`; one registered more
 * than 30 days ago is told no names, as with every other push. It only
 * alerts: the answer goes from the iPhone to the Mac, never through here.
 */
export function createMacQuestionPush({
  registrations,
  sender,
  logger,
  now = Date.now,
}: {
  registrations: PushRegistrations
  sender: ApnsSender
  logger?: Logger
  now?: () => number
}): MacQuestionPush {
  return async (principalId, question) => {
    await registrations.prune()
    const agentName = previewText(
      question.agentName,
      PUSH_TEXT_LIMITS.agentName
    )
    const macName = previewText(question.macName, PUSH_TEXT_LIMITS.agentName)
    const names = agentName && macName ? { agentName, macName } : undefined
    const devices = registrations
      .list(principalId)
      .filter((device) => device.transport === "apns")
      .filter(({ categories }) => categories.input)
    const results = await Promise.all(
      devices.map(async (device) => {
        const fresh = now() - Date.parse(device.createdAt) <= CONTENT_FRESH_MS
        const { result } = await sender.sendMacQuestion(
          device,
          fresh ? names : undefined
        )
        if (result === "gone")
          await registrations.remove(principalId, deviceOf(device))
        return result
      })
    )
    const count = (wanted: string) =>
      results.filter((result) => result === wanted).length
    logger?.info(
      {
        devices: devices.length,
        sent: count("sent"),
        gone: count("gone"),
        failed: count("failed"),
      },
      "push.mac_question"
    )
  }
}
