import type { SessionHistoryResponse } from "../../protocol"

/**
 * How a history page sits beside the live turn a resume replays: where its
 * prompt is, how many of its steer acknowledgements the page already carries,
 * and which rows it leaves to the replay so the turn shows once.
 */

/** A user turn the provider persisted as a mid-turn correction. */
export function isCorrection(
  message: SessionHistoryResponse["messages"][number]
) {
  if (message.role !== "user") return false
  return message.correction === true
}

/**
 * Where the page's last prompt sits: its last user turn that is no correction,
 * nor a prompt the runtime `inserted` into the live turn.
 */
export function lastPromptIndex(
  history: SessionHistoryResponse,
  inserted?: ReadonlySet<string>
) {
  return history.messages.findLastIndex(
    (message) =>
      message.role === "user" &&
      !isCorrection(message) &&
      !inserted?.has(message.id)
  )
}

/**
 * How many of `steers`, the texts of the acknowledgements the live turn's
 * replay carries, this history already shows as corrections. They are matched
 * by text, because the page may also end in an earlier turn's corrections: a
 * turn the provider started on its own leaves no prompt to tell them apart.
 */
export function persistedCorrections(
  history: SessionHistoryResponse,
  steers: readonly string[]
) {
  const shown = history.messages
    .slice(lastPromptIndex(history) + 1)
    .flatMap((message) =>
      message.role === "user" && isCorrection(message)
        ? [
            message.content
              .flatMap((part) => (part.type === "text" ? [part.text] : []))
              .join("\n")
              .trim(),
          ]
        : []
    )
  return steers.filter((steer) => {
    const index = shown.indexOf(steer.trim())
    if (index < 0) return false
    shown.splice(index, 1)
    return true
  }).length
}

/**
 * The page a view shows beside a live turn whose replay carries the rows
 * `live` names: the replay owns each of them, so the page drops them and the
 * turn shows once. The rows are joined by id, the one a message, tool call or
 * compaction carries both stored and streamed; the prompt and every row the
 * replay does not name stay. Only rows after the page's last prompt can be
 * the live turn's, as for its corrections, so an earlier turn that reused a
 * tool call's id keeps its row. A prompt `inserted` during the turn is one of
 * the replay's own rows.
 */
export function withoutLiveRows(
  history: SessionHistoryResponse,
  live: ReadonlySet<string>,
  inserted?: ReadonlySet<string>
): SessionHistoryResponse {
  const prompt = lastPromptIndex(history, inserted)
  return {
    ...history,
    messages: history.messages.filter((message, index) => {
      if (index <= prompt) return true
      // A plan replaces the one before it, so restating it costs nothing.
      if (message.role === "activity")
        switch (message.activityType) {
          case "PLAN":
            return true
          case "COMPACTION":
            return !live.has(message.content.compactionId)
          case "CHILD_SESSION":
            return !live.has(message.content.childSessionId)
        }
      return !(
        live.has(message.id) ||
        message.content.some(
          (part) => part.type === "tool-call" && live.has(part.toolCallId)
        )
      )
    }),
  }
}
