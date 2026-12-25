import type {
  CreateElicitationRequest,
  CreateElicitationResponse,
  ElicitationPropertySchema,
  ElicitationSchema,
  PermissionOption,
} from "@agentclientprotocol/sdk/experimental/v2/unstable"

import {
  HGW_META_KEY,
  HGW_PERMISSION_KIND_SESSION,
  HGW_PERMISSION_NAMES,
  type HgwQuestion,
} from "../../../protocol/acp"
import {
  PendingRequestKind,
  ReplyStatus,
  type PendingQuestion,
  type PendingRequest,
} from "../../core/events"
import {
  answeredChoice,
  askText,
  distinctChoices,
} from "../../core/request-text"
import type {
  AcpOutbound,
  PendingRequestToOutbound,
  ReplyFromElicitation,
  ReplyFromPermission,
} from "../types"
import { update } from "./updates"

/** The approval choices the adapters normalize to, as ACP option kinds. */
const PERMISSION_KINDS = new Map([
  ["once", "allow_once"],
  ["always", "allow_always"],
  ["session", HGW_PERMISSION_KIND_SESSION],
  ["deny", "reject_once"],
])

/**
 * `Omit` over `CreateElicitationRequest` drops the whole mode union, so the
 * form fields are restored here before the value reaches `AcpOutbound`.
 */
type ElicitationForm = Omit<CreateElicitationRequest, "sessionId"> & {
  requestedSchema: ElicitationSchema
}

type RequestOutbound = Extract<
  AcpOutbound,
  { kind: "request-permission" | "elicitation" }
>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function record(value: unknown) {
  return isRecord(value) ? value : undefined
}

function enumValues(schema: Record<string, unknown> | undefined): string[] {
  const values = schema?.enum
  if (!Array.isArray(values)) return []
  return values.flatMap((value: unknown) =>
    typeof value === "string" && value.trim() ? [value] : []
  )
}

function permissionOptions(request: PendingRequest): PermissionOption[] {
  if (request.options)
    return request.options.map(({ id, name, kind }) => ({
      optionId: id,
      name: askText(name),
      kind,
    }))
  return enumValues(record(request.responseSchema)).flatMap((choice) => {
    const kind = PERMISSION_KINDS.get(choice)
    return kind
      ? [{ optionId: choice, name: HGW_PERMISSION_NAMES[kind]!, kind }]
      : []
  })
}

/** A request's own message as the card shows it: whole and in order. */
function shownMessage(request: PendingRequest) {
  return request.message === undefined ? undefined : askText(request.message)
}

/** A permission as the operator approves it: exactly what it would run. */
function permissionOutbound(request: PendingRequest): RequestOutbound {
  // The schema's `title` names the operation and the message explains it; a
  // request with only one of the two titles itself with it.
  const label = record(request.responseSchema)?.title
  const words = shownMessage(request)
  const title =
    typeof label === "string" && label
      ? askText(label)
      : (words ?? "Permission required")
  return {
    kind: "request-permission",
    requestId: request.requestId,
    request: {
      title,
      ...(words && words !== title ? { description: words } : {}),
      ...(request.toolCallId
        ? {
            subject: {
              type: "tool_call",
              toolCall: {
                toolCallId: request.toolCallId,
                title,
                status: "pending",
              },
            },
          }
        : {}),
      options: permissionOptions(request),
      _meta: {
        [HGW_META_KEY]: {
          requestId: request.requestId,
          ...(request.expiresAt ? { expiresAt: request.expiresAt } : {}),
          ...(words ? { message: words.slice(0, 4_096) } : {}),
        },
      },
    },
  }
}

/** A request that lists no questions asks one free-text question: its message. */
function pendingQuestionsOf(request: PendingRequest): PendingQuestion[] {
  return request.questions ?? [{ choices: [], multiple: false, custom: true }]
}

/** A question's choices as the card shows them, in the runtime's order. */
function shownChoices(question: PendingQuestion) {
  return distinctChoices(question.choices.map(askText))
}

/**
 * A question as the one asked reads it, its header, prompt, and choices as
 * written. A header is the provider's short label and only that: a provider without one
 * leaves it unset rather than have the gateway invent English copy the browser
 * would show a Hebrew reader, and the browser labels that question by its place.
 */
function questionsOf(request: PendingRequest): HgwQuestion[] {
  return pendingQuestionsOf(request).map((question) => ({
    ...(question.label
      ? { header: askText(question.label).slice(0, 256) }
      : {}),
    prompt: askText(
      question.text ?? question.label ?? request.message ?? "Question"
    ),
    options: shownChoices(question).map((label, index) => {
      const description = question.descriptions?.[index]
      return {
        label,
        ...(description
          ? { description: askText(description).slice(0, 4_096) }
          : {}),
      }
    }),
    multiple: question.multiple,
    custom: question.custom,
  }))
}

/**
 * A single-choice question is a string field: its choices ride in
 * `_meta.hgw.questions[].options`, and it declares them as its `enum` only
 * when it takes no other answer, so the free-text answer a `custom` question
 * accepts stays valid against `requestedSchema`. A multi-select must declare
 * `items.enum`, which ACP requires of a reserved `"string"` item type and the
 * SDK rejects the whole elicitation without; the response schema does not
 * constrain values to it, so a free-text answer still travels. A question with
 * no choices stays a string field even when it takes several values;
 * `_meta.hgw` keeps `multiple`.
 */
function propertyOf(question: HgwQuestion): ElicitationPropertySchema {
  const values = question.options.map((option) => option.value ?? option.label)
  if (question.multiple && values.length > 0)
    return {
      type: "array",
      ...(question.header ? { title: question.header } : {}),
      description: question.prompt,
      items: { type: "string", enum: values },
    }
  return {
    type: "string",
    ...(question.header ? { title: question.header } : {}),
    description: question.prompt,
    ...(!question.custom && values.length > 0 ? { enum: values } : {}),
  }
}

function elicitationOutbound(request: PendingRequest): RequestOutbound {
  const questions = questionsOf(request)
  const form: ElicitationForm = {
    mode: "form",
    message: shownMessage(request) ?? "Input required",
    requestedSchema: {
      type: "object",
      properties: Object.fromEntries(
        questions.map((question, index) => [`q${index}`, propertyOf(question)])
      ),
      required: questions.map((_, index) => `q${index}`),
    },
    _meta: {
      [HGW_META_KEY]: {
        requestId: request.requestId,
        ...(request.expiresAt ? { expiresAt: request.expiresAt } : {}),
        questions,
      },
    },
  }
  return { kind: "elicitation", requestId: request.requestId, request: form }
}

function answerValues(value: unknown): string[] {
  if (Array.isArray(value))
    return value.flatMap((item: unknown) =>
      typeof item === "string" ? [item] : []
    )
  if (typeof value === "string") return value ? [value] : []
  if (typeof value === "number" || typeof value === "boolean")
    return [String(value)]
  return []
}

export const pendingRequestToOutbound = ((request) =>
  request.kind === PendingRequestKind.Permission
    ? permissionOutbound(request)
    : elicitationOutbound(request)) satisfies PendingRequestToOutbound

/** `optionId` is the adapter's own choice value, which is what the reply expects. */
export const replyFromPermission = ((request, response) => {
  const outcome = response.outcome
  const optionId =
    outcome.outcome === "selected" && typeof outcome.optionId === "string"
      ? outcome.optionId
      : undefined
  return optionId === undefined
    ? { requestId: request.requestId, status: ReplyStatus.Cancelled }
    : {
        requestId: request.requestId,
        status: ReplyStatus.Resolved,
        payload: optionId,
      }
}) satisfies ReplyFromPermission

/**
 * Every member answers a choice as it was shown, and the runtime is answered
 * with that choice as it wrote it; free text goes as typed.
 */
export const replyFromElicitation = ((request, response) => {
  if (response.action !== "accept")
    return { requestId: request.requestId, status: ReplyStatus.Cancelled }
  const content = record(response.content)
  const answers = pendingQuestionsOf(request).map((question, index) => {
    const shown = shownChoices(question)
    return answerValues(content?.[`q${index}`]).map((value) =>
      answeredChoice(question.choices, shown, value)
    )
  })
  return {
    requestId: request.requestId,
    status: ReplyStatus.Resolved,
    payload: { answers },
  }
}) satisfies ReplyFromElicitation

/**
 * The values a member answered each question with, as it was shown them;
 * none for a question it declined.
 */
export function shownAnswers(
  request: PendingRequest,
  response: CreateElicitationResponse
): string[][] {
  const content =
    response.action === "accept" ? record(response.content) : undefined
  return pendingQuestionsOf(request).map((_, index) =>
    content ? answerValues(content[`q${index}`]) : []
  )
}

/**
 * The record an answered question leaves on the tool call that asked it, in the
 * `{ status, responses }` shape an answered call already carries in history: the
 * provider settles the call only in its own history, so without this the live
 * card keeps asking a question the operator has answered. One projection of an
 * answered question reaches the browser, which never re-derives the answer it
 * just sent. The update names no message, so the browser attaches it to the turn
 * that owns the call. A request that names no tool call leaves no record.
 */
export function answeredQuestionOutbound(
  request: PendingRequest,
  answers: readonly (readonly string[])[]
): AcpOutbound | undefined {
  const toolCallId = request.toolCallId
  if (toolCallId === undefined) return undefined
  const responses = questionsOf(request).map((question, index) => ({
    question: question.prompt,
    answers: [...(answers[index] ?? [])],
  }))
  return update({
    sessionUpdate: "tool_call_update",
    toolCallId,
    status: "completed",
    rawOutput: {
      status: responses.some(({ answers }) => answers.length)
        ? "answered"
        : "cancelled",
      responses,
    },
  })
}
