import type { ToolCallUpdate } from "@agentclientprotocol/sdk/experimental/v2/unstable"

import {
  PendingRequestKind,
  ReplyStatus,
  type PendingQuestion,
  type PendingRequest,
  type RequestReply,
} from "../../core/events"
import type { AgentAsk } from "./agent-connection"

/** The suffix claude-agent-acp gives a question's free-text "Other" field. */
const CUSTOM_SUFFIX = "_custom"

type Choice = { const?: unknown; description?: string | null }

type Property = {
  type?: string
  title?: string
  description?: string
  enum?: unknown[]
  oneOf?: Choice[]
  items?: { enum?: unknown[]; anyOf?: Choice[] }
}

type Field = {
  key: string
  type?: string
  custom?: string
  question: PendingQuestion
}

/** A question or approval as the coordinator asks it, and how to answer it. */
export type MappedAsk = Readonly<{
  request: PendingRequest
  /** The agent's answer for the operator's reply. */
  answer(reply: RequestReply): unknown
  /** The agent's answer when nobody answers, as after a Stop. */
  dismissed(): unknown
}>

function strings(values: readonly unknown[] | undefined) {
  return (values ?? []).filter(
    (value): value is string => typeof value === "string" && value.length > 0
  )
}

function choicesOf({ type, enum: values, oneOf, items }: Property) {
  const plain = type === "boolean" ? ["true", "false"] : values
  const choices: Choice[] = [
    ...[...(plain ?? []), ...(items?.enum ?? [])].map((value) => ({
      const: value,
    })),
    ...(oneOf ?? []),
    ...(items?.anyOf ?? []),
  ]
  return choices.filter((choice) => strings([choice.const]).length > 0)
}

/** One answer in its field's own type; text no number reads as goes as typed. */
function valueOf(type: string | undefined, answer: string) {
  if (type === "boolean") return answer === "true"
  if (type !== "number" && type !== "integer") return answer
  const number = Number(answer)
  return Number.isNaN(number) ? answer : number
}

/** One form's fields as questions, an "Other" field joined to its question. */
function fieldsOf(
  properties: Record<string, Property>,
  message: string | undefined
): Field[] {
  const keys = Object.keys(properties)
  const fields: Field[] = []
  for (const key of keys) {
    const property = properties[key]!
    const choices = choicesOf(property)
    const owner = key.endsWith(CUSTOM_SUFFIX)
      ? key.slice(0, -CUSTOM_SUFFIX.length)
      : undefined
    if (owner && choices.length === 0 && properties[owner]) continue
    const custom =
      properties[`${key}${CUSTOM_SUFFIX}`] !== undefined
        ? `${key}${CUSTOM_SUFFIX}`
        : undefined
    const text =
      property.description || (keys.length <= 2 ? message : undefined)
    fields.push({
      key,
      ...(property.type ? { type: property.type } : {}),
      ...(custom ? { custom } : {}),
      question: {
        ...(property.title ? { label: property.title } : {}),
        ...(text ? { text } : {}),
        choices: strings(choices.map((choice) => choice.const)),
        ...(choices.some((choice) => choice.description)
          ? {
              descriptions: choices.map((choice) => choice.description ?? ""),
            }
          : {}),
        multiple: property.type === "array",
        custom: custom !== undefined || choices.length === 0,
      },
    })
  }
  return fields
}

/** The operator's answers to one elicitation, as the agent's form content. */
function formContent(fields: readonly Field[], answers: unknown) {
  const rows = Array.isArray(answers) ? answers : []
  const content: Record<string, unknown> = {}
  fields.forEach((field, index) => {
    const values = strings(Array.isArray(rows[index]) ? rows[index] : [])
    const picked = values.filter((value) =>
      field.question.choices.includes(value)
    )
    const typed = values.filter(
      (value) => !field.question.choices.includes(value)
    )
    if (field.question.multiple) {
      if (picked.length) content[field.key] = picked
    } else if (picked[0] !== undefined)
      content[field.key] = valueOf(field.type, picked[0])
    else if (typed[0] !== undefined && !field.custom)
      content[field.key] = valueOf(field.type, typed[0])
    if (field.custom && typed.length) content[field.custom] = typed.join(", ")
  })
  return content
}

/** The agent's answer to an ask nobody answers, as after a Stop. */
export function dismissed({ kind }: AgentAsk): unknown {
  return kind === "permission"
    ? { outcome: { outcome: "cancelled" } }
    : { action: "cancel" }
}

/** The tool call an approval is about, as the agent describes it there. */
export function askedCall(ask: AgentAsk): ToolCallUpdate | undefined {
  if (ask.kind !== "permission") return undefined
  const subject = ask.params.subject as
    | { type: string; toolCall?: ToolCallUpdate }
    | null
    | undefined
  return subject?.type === "tool_call" ? subject.toolCall : undefined
}

/** Maps one ask of the agent to the request the operator answers. */
export function mapAsk(
  ask: AgentAsk,
  requestId: string
): MappedAsk | undefined {
  const child = ask.childSessionId ? { childSessionId: ask.childSessionId } : {}
  if (ask.kind === "permission") {
    const { params } = ask
    if (params.options.length === 0) return undefined
    const toolCallId = askedCall(ask)?.toolCallId
    return {
      request: {
        requestId,
        kind: PendingRequestKind.Permission,
        message: params.description || params.title,
        ...(toolCallId ? { toolCallId } : {}),
        ...child,
        responseSchema: { type: "string", title: params.title },
        options: params.options.map(({ optionId, name, kind }) => ({
          id: optionId,
          name,
          kind,
        })),
      },
      answer(reply) {
        const chosen =
          reply.status === ReplyStatus.Resolved
            ? params.options.find(({ optionId }) => optionId === reply.payload)
            : undefined
        return chosen
          ? { outcome: { outcome: "selected", optionId: chosen.optionId } }
          : dismissed(ask)
      },
      dismissed: () => dismissed(ask),
    }
  }
  const params = ask.params as {
    mode?: string
    message?: string
    toolCallId?: string
    requestedSchema?: { properties?: Record<string, Property> }
  }
  if (params.mode !== "form") return undefined
  const fields = fieldsOf(
    params.requestedSchema?.properties ?? {},
    params.message
  )
  if (fields.length === 0) return undefined
  return {
    request: {
      requestId,
      kind: PendingRequestKind.Elicitation,
      ...(params.message ? { message: params.message } : {}),
      ...(params.toolCallId ? { toolCallId: params.toolCallId } : {}),
      ...child,
      questions: fields.map(({ question }) => question),
    },
    answer(reply) {
      if (reply.status !== ReplyStatus.Resolved) return { action: "decline" }
      const answers = (reply.payload as { answers?: unknown } | undefined)
        ?.answers
      return { action: "accept", content: formContent(fields, answers) }
    },
    dismissed: () => dismissed(ask),
  }
}
