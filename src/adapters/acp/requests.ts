import {
  PendingRequestKind,
  ReplyStatus,
  type PendingQuestion,
  type PendingRequest,
  type RequestReply,
} from "../../core/events"
import type { AgentAsk } from "./agent-connection"

/** The gateway's approval choices, by the ACP option kinds that carry them. */
const CHOICES: Readonly<Record<string, string>> = {
  allow_once: "once",
  allow_always: "always",
  reject_once: "deny",
  reject_always: "deny",
}

/** The suffix claude-agent-acp gives a question's free-text "Other" field. */
const CUSTOM_SUFFIX = "_custom"

type Property = {
  type?: string
  title?: string
  description?: string
  enum?: unknown[]
  oneOf?: { const?: unknown }[]
  items?: { enum?: unknown[]; anyOf?: { const?: unknown }[] }
}

type Field = { key: string; custom?: string; question: PendingQuestion }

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

function choicesOf(property: Property) {
  return [
    ...strings(property.enum),
    ...strings(property.oneOf?.map((option) => option.const)),
    ...strings(property.items?.enum),
    ...strings(property.items?.anyOf?.map((option) => option.const)),
  ]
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
      ...(custom ? { custom } : {}),
      question: {
        ...(property.title ? { label: property.title } : {}),
        ...(text ? { text } : {}),
        choices,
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
    } else if (picked[0] !== undefined) content[field.key] = picked[0]
    else if (typed[0] !== undefined && !field.custom)
      content[field.key] = typed[0]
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

/** Maps one ask of the agent to the request the operator answers. */
export function mapAsk(
  ask: AgentAsk,
  requestId: string
): MappedAsk | undefined {
  const child = ask.childSessionId ? { childSessionId: ask.childSessionId } : {}
  if (ask.kind === "permission") {
    const { params } = ask
    const options = new Map<string, string>()
    for (const option of params.options) {
      const choice = CHOICES[option.kind]
      if (choice && !options.has(choice)) options.set(choice, option.optionId)
    }
    if (options.size === 0) return undefined
    const subject = params.subject as
      | { type?: string; toolCall?: { toolCallId?: string } }
      | null
      | undefined
    const toolCallId =
      subject?.type === "tool_call" ? subject.toolCall?.toolCallId : undefined
    return {
      request: {
        requestId,
        kind: PendingRequestKind.Permission,
        message: params.description || params.title,
        ...(toolCallId ? { toolCallId } : {}),
        ...child,
        responseSchema: {
          type: "string",
          title: params.title,
          enum: [...options.keys()],
        },
      },
      answer(reply) {
        const optionId =
          reply.status === ReplyStatus.Resolved &&
          typeof reply.payload === "string"
            ? options.get(reply.payload)
            : undefined
        return optionId
          ? { outcome: { outcome: "selected", optionId } }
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
