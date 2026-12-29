import {
  PendingRequestKind,
  TurnEventKind,
  type PendingRequest,
} from "../../core/events"
import {
  CommandRefusedError,
  unhandledKind,
  type MemberEvent,
  type Middleware,
} from "../../core/member"

/**
 * A guest answers no permission. One its own turn raises is declined for it,
 * and one another member's turn raises stays that member's to answer; either
 * way the guest is shown nothing of it. A child Session's request is never a
 * guest's, nor declined for it: it waits for an operator, who sees the child. Questions are the conversation's and
 * pass whole, and so is every turn: a guest may Stop or steer any turn in its
 * invited Session, not only one it started.
 */

function isPermission(request: PendingRequest) {
  switch (request.kind) {
    case PendingRequestKind.Permission:
      return true
    case PendingRequestKind.Elicitation:
      return false
  }
  return unhandledKind(request.kind) ?? false
}

export function createPermissionsMiddleware({
  principalId,
}: {
  /** The guest's own identity, which starts the turns it sends. */
  principalId: string
}): Middleware {
  return {
    commands: {
      answer: async (command, next) => {
        if (
          isPermission(command.request) ||
          command.request.childSessionId !== undefined
        )
          throw new CommandRefusedError("invalid")
        return next(command)
      },
      // Whoever started the turn; the scope layer keeps it to the invited
      // Session.
      stop: (command, next) => next(command),
      steer: (command, next) => next(command),
    },
    event(event, act): MemberEvent | undefined {
      switch (event.kind) {
        case "request-asked":
          if (event.request.childSessionId !== undefined) return undefined
          if (!isPermission(event.request)) return event
          if (event.startedBy === principalId)
            act.decline(event.request.requestId)
          return undefined
        case "turn": {
          if (event.event.kind !== TurnEventKind.TurnRequiresAction)
            return event
          const requests = event.event.requests.filter(
            (request) =>
              !isPermission(request) && request.childSessionId === undefined
          )
          return requests.length > 0
            ? { ...event, event: { ...event.event, requests } }
            : undefined
        }
        case "child":
        case "terminal":
        case "child-history":
        case "prompt":
        case "waiting":
        case "history":
        case "replay-complete":
        case "request-withdrawn":
        case "question-answered":
        case "execution":
        case "background":
        case "usage":
        case "model":
        case "session-info":
        case "commands":
        case "notice":
        case "error":
        case "catalog-invalidated":
        case "activity":
          return event
      }
      return unhandledKind(event)
    },
  }
}
