import { z } from "zod"

import {
  AgentAvatarSchema,
  AgentPositionSchema,
  StopReason,
} from "../../../protocol"
import { validIdentifier } from "../../core/identifier"

const IdentifierSchema = z.string().refine(validIdentifier)

const NativeTimeSchema = z.object({
  created: z.number().nonnegative(),
  updated: z.number().nonnegative().optional(),
  archived: z.number().nonnegative().optional(),
})

export const OpenCodeAgentSchema = z.object({
  id: IdentifierSchema,
  description: z.string().max(4_096).optional(),
  mode: z.enum(["subagent", "primary", "all"]),
  hidden: z.boolean(),
  permissions: z.array(z.unknown()),
  request: z.record(z.string(), z.unknown()),
})

const OpenCodeAgentAvatarRequestSchema = z.object({
  body: z.object({ avatar: AgentAvatarSchema }),
})

/**
 * An Agent file's unknown frontmatter key lands in the native request body,
 * so `avatar:` arrives there. Only a token reads as an avatar; the request's
 * headers may carry credentials and are never read.
 */
export function openCodeAgentAvatar(
  request: Readonly<Record<string, unknown>>
) {
  const parsed = OpenCodeAgentAvatarRequestSchema.safeParse(request)
  return parsed.success ? parsed.data.body.avatar : undefined
}

const OpenCodeAgentPositionRequestSchema = z.object({
  body: z.object({ position: AgentPositionSchema }),
})

/**
 * The Agent's place in the operator's order: its `position` config key, which
 * lands in the native request body as `avatar` does. Any other value reads as
 * no position.
 */
export function openCodeAgentPosition(
  request: Readonly<Record<string, unknown>>
) {
  const parsed = OpenCodeAgentPositionRequestSchema.safeParse(request)
  return parsed.success ? parsed.data.body.position : undefined
}

const OpenCodeDisabledAgentSchema = z.object({
  disable: z.literal(true),
  description: z.string().max(4_096).optional().catch(undefined),
  hidden: z.boolean().optional().catch(undefined),
})

/**
 * The Agents OpenCode's resolved config disables, `agent.<id>.disable: true`:
 * OpenCode drops each from its Agent list, so the config is the one place
 * that still names it. Only the id, its description and `hidden` are read;
 * the rest of the config may carry credentials and is never kept.
 */
export function openCodeDisabledAgents(
  config: Readonly<Record<string, unknown>>
) {
  const agents = config.agent
  if (agents === null || typeof agents !== "object" || Array.isArray(agents))
    return []
  return Object.entries(agents).flatMap(([id, value]) => {
    if (!validIdentifier(id)) return []
    const parsed = OpenCodeDisabledAgentSchema.safeParse(value)
    if (!parsed.success) return []
    const { description, hidden } = parsed.data
    return [
      {
        id,
        ...(description ? { description } : {}),
        hidden: hidden === true,
      },
    ]
  })
}

export type OpenCodeAgent = z.infer<typeof OpenCodeAgentSchema>

/** Each row is checked on its own, so one malformed Agent costs that Agent alone. */
export const OpenCodeAgentCatalogSchema = z.object({
  data: z.array(z.unknown()).max(1_000),
})

export const OpenCodeModelRefSchema = z
  .union([
    z.object({
      providerID: IdentifierSchema,
      id: IdentifierSchema,
      variant: z.string().min(1).max(256).optional(),
    }),
    z.object({
      providerID: IdentifierSchema,
      modelID: IdentifierSchema,
      variant: z.string().min(1).max(256).optional(),
    }),
  ])
  .transform((value) => ({
    providerID: value.providerID,
    id: "id" in value ? value.id : value.modelID,
    ...(value.variant === undefined ? {} : { variant: value.variant }),
  }))

/** A native model's id in the Session model catalog AOS exposes. */
export function openCodeModelOptionId(model: {
  providerID: string
  id: string
}) {
  return JSON.stringify([model.providerID, model.id])
}

/**
 * Why a provider step stopped. OpenCode passes the AI SDK's finish reason
 * through; a step that ended on tool calls or anything else ended its turn.
 */
export function openCodeStopReason(finish: string): StopReason {
  if (finish === "length" || finish === "max_tokens")
    return StopReason.MaxTokens
  if (finish === "content-filter" || finish === "content_filter")
    return StopReason.Refusal
  return StopReason.EndTurn
}

/**
 * The id of a model response's thought, its own message: named after the
 * response, since OpenCode stores reasoning as parts of the response itself.
 */
export function openCodeThoughtId(assistantMessageId: string) {
  return `${assistantMessageId}:thought`
}

/** A native timestamp, in seconds or milliseconds, as a UTC ISO string. */
export function openCodeTimestamp(value: number) {
  return new Date(value < 10_000_000_000 ? value * 1_000 : value).toISOString()
}

export const OpenCodeModelCatalogSchema = z.object({
  data: z
    .array(
      z.object({
        id: IdentifierSchema,
        providerID: IdentifierSchema,
        name: z.string().min(1).max(256),
        enabled: z.boolean(),
        status: z.enum(["alpha", "beta", "deprecated", "active"]),
        limit: z.object({
          context: z.number().int().positive(),
          output: z.number().int().positive(),
        }),
      })
    )
    .max(4_096),
})

export const OpenCodeSessionSchema = z.object({
  id: IdentifierSchema,
  agent: IdentifierSchema.optional(),
  title: z.string().min(1).max(4_096),
  time: NativeTimeSchema,
  model: OpenCodeModelRefSchema.optional(),
  /** Native free-form Session metadata; AOS owns only its own namespaced keys. */
  metadata: z.record(z.string(), z.unknown()).optional(),
})

/**
 * Whether a native Session row is a child, as OpenCode's `task` tool spawns
 * one: `parentID` is its only marker, and the Session schema does not keep it,
 * so the raw row is read, whatever else it holds.
 */
export function isOpenCodeChildSession(row: unknown) {
  return (
    typeof row === "object" &&
    row !== null &&
    "parentID" in row &&
    row.parentID !== undefined &&
    row.parentID !== null
  )
}

/** Each row is checked on its own, so one malformed Session costs that row alone. */
export const OpenCodeSessionCatalogSchema = z.object({
  data: z.array(z.unknown()).max(100),
  cursor: z.object({
    previous: IdentifierSchema.optional(),
    next: IdentifierSchema.optional(),
  }),
})

const NativePromptFileAttachmentSchema = z.object({
  uri: z.string().min(1).max(35_000_000),
  name: z.string().min(1).max(255).optional(),
  description: z.string().max(4_096).optional(),
  source: z.unknown().optional(),
})

const NativeMessageTimeSchema = z.object({
  created: z.number().nonnegative(),
})

/** When a stored part or turn was created and, once it settled, completed. */
const NativeSpanTimeSchema = NativeMessageTimeSchema.extend({
  completed: z.number().nonnegative().optional(),
})

const NativeToolStateSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("pending"),
    input: z.string().max(1_000_000),
  }),
  z.object({
    status: z.literal("running"),
    input: z.record(z.string(), z.unknown()),
    structured: z.record(z.string(), z.unknown()),
    content: z.array(z.unknown()).max(2_000),
  }),
  z.object({
    status: z.literal("completed"),
    input: z.record(z.string(), z.unknown()),
    attachments: z.array(NativePromptFileAttachmentSchema).max(16).optional(),
    content: z.array(z.unknown()).max(2_000),
    outputPaths: z.array(z.string().max(4_096)).max(100).optional(),
    structured: z.record(z.string(), z.unknown()),
    result: z.unknown().optional(),
  }),
  z.object({
    status: z.literal("error"),
    input: z.record(z.string(), z.unknown()),
    content: z.array(z.unknown()).max(2_000),
    structured: z.record(z.string(), z.unknown()),
    error: z.unknown(),
  }),
])

const NativeAssistantPartSchema = z.discriminatedUnion("type", [
  z.object({
    id: IdentifierSchema,
    type: z.literal("text"),
    text: z.string().max(1_000_000),
  }),
  z.object({
    id: IdentifierSchema,
    type: z.literal("reasoning"),
    text: z.string().max(1_000_000),
  }),
  z.object({
    id: IdentifierSchema,
    type: z.literal("tool"),
    name: IdentifierSchema,
    state: NativeToolStateSchema,
    time: NativeSpanTimeSchema,
  }),
])

export const OpenCodeNativeMessageSchema = z.discriminatedUnion("type", [
  z.object({
    id: IdentifierSchema,
    type: z.literal("user"),
    text: z.string().max(1_000_000),
    files: z.array(NativePromptFileAttachmentSchema).max(16).optional(),
    time: NativeMessageTimeSchema,
  }),
  z.object({
    id: IdentifierSchema,
    type: z.literal("assistant"),
    agent: IdentifierSchema,
    model: OpenCodeModelRefSchema,
    content: z.array(NativeAssistantPartSchema).max(2_000),
    finish: z.string().min(1).max(256).optional(),
    time: NativeSpanTimeSchema,
  }),
  z.object({
    id: IdentifierSchema,
    type: z.literal("system"),
    text: z.string().max(1_000_000),
    time: NativeMessageTimeSchema,
  }),
  z.object({
    id: IdentifierSchema,
    type: z.literal("synthetic"),
    sessionID: IdentifierSchema,
    text: z.string().max(1_000_000),
    time: NativeMessageTimeSchema,
  }),
  z.object({
    id: IdentifierSchema,
    type: z.literal("compaction"),
    reason: z.enum(["auto", "manual"]),
    summary: z.string().max(1_000_000),
    recent: z.string().max(1_000_000),
    time: NativeMessageTimeSchema,
  }),
  z.object({
    id: IdentifierSchema,
    type: z.literal("agent-switched"),
    agent: IdentifierSchema,
    time: NativeMessageTimeSchema,
  }),
  z.object({
    id: IdentifierSchema,
    type: z.literal("model-switched"),
    model: OpenCodeModelRefSchema,
    time: NativeMessageTimeSchema,
  }),
  z.object({
    id: IdentifierSchema,
    type: z.literal("shell"),
    callID: IdentifierSchema,
    command: z.string().max(1_000_000),
    output: z.string().max(1_000_000),
    time: NativeMessageTimeSchema,
  }),
])

export const OpenCodeMessageCatalogSchema = z.object({
  data: z.array(OpenCodeNativeMessageSchema).max(500),
  cursor: z.object({
    previous: IdentifierSchema.optional(),
    next: IdentifierSchema.optional(),
  }),
})

export function parseOpenCodeAgentCatalog(value: unknown) {
  return OpenCodeAgentCatalogSchema.safeParse(value)
}

export function parseOpenCodeAgent(value: unknown) {
  return OpenCodeAgentSchema.safeParse(value)
}

export function parseOpenCodeSessionCatalog(value: unknown) {
  return OpenCodeSessionCatalogSchema.safeParse(value)
}

export function parseOpenCodeSession(value: unknown) {
  return OpenCodeSessionSchema.safeParse(value)
}

export function parseOpenCodeModelCatalog(value: unknown) {
  return OpenCodeModelCatalogSchema.safeParse(value)
}

export function parseOpenCodeMessageCatalog(value: unknown) {
  return OpenCodeMessageCatalogSchema.safeParse(value)
}
