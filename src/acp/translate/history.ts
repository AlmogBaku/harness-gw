import type { ContentBlock } from "@agentclientprotocol/sdk/experimental/v2/unstable"

import type { SessionActivityMessage, SessionMessage } from "../../../protocol"
import {
  HGW_META_KEY,
  HgwArtifactDescriptorSchema,
  HgwMessageMetaSchema,
  type HgwMessageFailureMeta,
  type HgwMessageMeta,
  type HgwMessageStopMeta,
} from "../../../protocol/acp"
import type {
  AcpOutbound,
  Built,
  TranslateContext,
  TranslateHistory,
} from "../types"
import { CompactionStatus, StopReason, TurnEventKind } from "../../core/events"
import {
  ACP_STOP_REASON,
  artifactOutbound,
  chunkOutbound,
  compactionUpdate,
  diffContent,
  outputContent,
  planUpdate,
  toolOutbound,
  turnMeta,
  update,
} from "./updates"
import { translateChildUpdate } from "./children"
import { storedAttachmentUri } from "../prompt-content"

type MessagePart = SessionMessage["content"][number]
type ToolCallPart = Extract<MessagePart, { type: "tool-call" }>

/** Replayed history has no live turn; `_meta.hgw` still needs a turn identity. */
const HISTORY_TURN_ID = "history"

/** The `data` part name a published artifact travels under, live and stored. */
const ARTIFACT_PART_NAME = "hgw.artifact"

/** The `data` part name of the notice a stored turn leads with. */
const NOTICE_PART_NAME = "hgw-notice"

/** The most of a failure's words `HgwMessageFailureMetaSchema` carries. */
const FAILURE_MESSAGE_MAX = 4_096

/**
 * The turn identity the shared builders ask for, given a replay has no live turn
 * of its own. Reusing them is what makes a stored turn and a watched turn one stream,
 * so the browser reads both through one code path.
 */
const HISTORY_CONTEXT: TranslateContext = {
  turnId: HISTORY_TURN_ID,
  sequence: 0,
  stopping: false,
}

/**
 * Text only; every other part replays as its own outbound, a stored image as
 * the Artifact `withHistoryImageArtifacts` made it, so no image's bytes ride
 * the socket every Session shares.
 */
function contentBlocks(parts: readonly MessagePart[]): Built<ContentBlock>[] {
  return parts.flatMap((part) =>
    part.type === "text" ? [{ type: "text", text: part.text }] : []
  )
}

/**
 * A stored message's files as the `resource_link`s that follow its text, as
 * its live echo showed them: each by its stored name and content type, under
 * the link its stored id makes (`storedAttachmentUri`).
 */
function attachmentBlocks(
  attachments: SessionMessage["attachments"]
): Built<ContentBlock>[] {
  return (attachments ?? []).map((attachment) => ({
    type: "resource_link",
    uri: storedAttachmentUri(attachment.id),
    name: attachment.name,
    ...(attachment.contentType === undefined
      ? {}
      : { mimeType: attachment.contentType }),
  }))
}

/**
 * A stored artifact replays as the link chunk it arrived as, on the turn that
 * stored it. Any other part replays nothing here, so both roles share one
 * projection: an image the operator attached is their turn's artifact exactly as
 * a published one is the agent's.
 */
function storedArtifactOutbound(
  context: TranslateContext,
  message: SessionMessage,
  part: MessagePart
): AcpOutbound[] {
  if (part.type !== "data" || part.name !== ARTIFACT_PART_NAME) return []
  const artifact = HgwArtifactDescriptorSchema.safeParse(part.data)
  if (!artifact.success) return []
  const sessionUpdate =
    message.role === "user" ? "user_message_chunk" : "agent_message_chunk"
  return [artifactOutbound(context, sessionUpdate, message.id, artifact.data)]
}

/**
 * A settled call, as the single update the live stream arrives at: the live turn
 * opens it, streams its arguments, then settles it, and a replay knows only
 * where that ended.
 */
function toolCallOutbound(
  context: TranslateContext,
  messageId: string,
  part: ToolCallPart
): AcpOutbound[] {
  const call = {
    toolCallId: part.toolCallId,
    title: part.toolName,
    name: part.toolName,
    status: part.isError ? "failed" : "completed",
  }
  // The content the live call settles with: its output, then its diffs.
  const content = [
    ...(part.result === undefined ? [] : [outputContent(part.result)]),
    ...(part.diffs ?? []).map(diffContent),
  ]
  return [
    toolOutbound(
      context,
      messageId,
      {
        ...call,
        rawInput: part.args,
        ...(part.result === undefined ? {} : { rawOutput: part.result }),
        ...(part.kind ? { kind: part.kind } : {}),
        ...(part.locations ? { locations: part.locations } : {}),
        ...(content.length ? { content } : {}),
      },
      {
        argsText: part.argsText,
        ...(part.startedAt ? { startedAt: part.startedAt } : {}),
        ...(part.completedAt ? { completedAt: part.completedAt } : {}),
        ...(part.durationMs === undefined
          ? {}
          : { durationMs: part.durationMs }),
        ...(part.app ? { app: {} } : {}),
      }
    ),
  ]
}

/**
 * The upsert that opens a turn the provider started on its own, carrying the
 * notice its message leads with. It stands ahead of the message's parts, which
 * therefore start from it rather than from an upsert of their own.
 */
function turnOpeningOutbound(message: SessionMessage): AcpOutbound[] {
  if (!message.opensTurn) return []
  const lead = message.content[0]
  const notice =
    lead?.type === "data" && lead.name === NOTICE_PART_NAME
      ? HgwMessageMetaSchema.shape.notice.safeParse(lead.data).data
      : undefined
  const meta: HgwMessageMeta = {
    opensTurn: true,
    ...(notice ? { notice } : {}),
  }
  return [
    update({
      sessionUpdate: "agent_message",
      messageId: message.id,
      content: [],
      _meta: { [HGW_META_KEY]: meta },
    }),
  ]
}

/**
 * How a stored assistant message's turn ended short, as the live turn's idle
 * `state_update` said it: the failure the provider stored
 * (`HgwMessageFailureMetaSchema`), or a Stop (`HgwMessageStopMetaSchema`).
 * A failure's words are cut to what the schema carries, as the live
 * failure's are: the member's stack masked them already, which can lengthen
 * them.
 */
function endingMeta(
  message: SessionMessage
): HgwMessageFailureMeta | HgwMessageStopMeta | undefined {
  if (message.status?.type === "incomplete")
    return {
      failure: {
        message: message.status.error.slice(0, FAILURE_MESSAGE_MAX),
        ...(message.turnErrorCode ? { code: message.turnErrorCode } : {}),
        at: message.completedAt ?? message.createdAt,
      },
    }
  if (message.stopReason === StopReason.Cancelled)
    return { stopReason: ACP_STOP_REASON[message.stopReason] }
  return undefined
}

/**
 * How a stored turn ended short, on the message itself (`endingMeta`): ACP
 * replays no past `state_update`, and the live turn's current state follows
 * the replay on its own. The upsert follows the message's `parts`, whose
 * content it leaves, and starts one that streamed nothing from empty, so a
 * turn that failed or was stopped before any output still shows.
 */
function endingOutbound(
  context: TranslateContext,
  message: SessionMessage,
  parts: readonly AcpOutbound[]
): AcpOutbound[] {
  const ending = endingMeta(message)
  if (ending === undefined) return []
  const started = parts.some(
    (item) =>
      item.kind === "update" &&
      (item.update.sessionUpdate === "agent_message" ||
        item.update.sessionUpdate === "agent_message_chunk")
  )
  return [
    update({
      sessionUpdate: "agent_message",
      messageId: message.id,
      ...(started ? {} : { content: [] }),
      _meta: { [HGW_META_KEY]: { ...turnMeta(context), ...ending } },
    }),
  ]
}

/**
 * One stored turn's parts, in the order the provider produced them, which is the
 * order the turn stream sent: a whole-message upsert cannot say that this
 * paragraph came after that tool call, because it replaces one source's content
 * as one block. A member's middleware has already dropped the parts it may not
 * see.
 */
function partsOutbound(
  message: SessionMessage,
  context: TranslateContext
): AcpOutbound[] {
  const outbound: AcpOutbound[] = []
  const chunk = (
    sessionUpdate: "agent_message_chunk" | "agent_thought_chunk",
    content: Built<ContentBlock>
  ) => {
    outbound.push(chunkOutbound(context, sessionUpdate, message.id, content))
  }
  for (const part of message.content) {
    if (part.type === "reasoning")
      chunk("agent_thought_chunk", { type: "text", text: part.text })
    else if (part.type === "text")
      chunk("agent_message_chunk", { type: "text", text: part.text })
    else if (part.type === "tool-call")
      outbound.push(...toolCallOutbound(context, message.id, part))
    else outbound.push(...storedArtifactOutbound(context, message, part))
  }
  return outbound
}

/** The upsert an agent chunk's message starts from. */
const MESSAGE_START = {
  agent_message_chunk: "agent_message",
  agent_thought_chunk: "agent_thought",
} as const

/**
 * Starts each agent message from empty content before its first chunk, so a
 * view that already holds the message, as one rebuilt in place does, shows it
 * once. A message already started needs no second upsert.
 */
function fromEmpty(outbound: readonly AcpOutbound[]): AcpOutbound[] {
  const started = new Set<string>()
  return outbound.flatMap((item) => {
    if (item.kind !== "update") return [item]
    const { update: value } = item
    if (value.sessionUpdate === "agent_message") {
      started.add(`${value.sessionUpdate}\u0000${value.messageId}`)
      return [item]
    }
    if (
      value.sessionUpdate !== "agent_message_chunk" &&
      value.sessionUpdate !== "agent_thought_chunk"
    )
      return [item]
    const sessionUpdate = MESSAGE_START[value.sessionUpdate]
    const key = `${sessionUpdate}\u0000${value.messageId}`
    if (started.has(key)) return [item]
    started.add(key)
    return [
      update({
        sessionUpdate,
        messageId: value.messageId,
        content: [],
        ...(value._meta ? { _meta: value._meta } : {}),
      }),
      item,
    ]
  })
}

/**
 * A stored activity row as the update its live turn sent: the plan, a
 * compaction that completed, or a child Session's announcement in the state
 * its work ended in.
 */
function activityUpdate(message: SessionActivityMessage) {
  switch (message.activityType) {
    case "PLAN":
      return planUpdate(message.content.todos, { sequence: 0 })
    case "COMPACTION":
      return {
        ...compactionUpdate({
          ...message.content,
          status: CompactionStatus.Completed,
        }),
        _meta: { [HGW_META_KEY]: turnMeta(HISTORY_CONTEXT) },
      }
    case "CHILD_SESSION":
      return translateChildUpdate(
        { kind: TurnEventKind.ChildSessionUpdated, ...message.content },
        HISTORY_CONTEXT
      )
  }
}

/**
 * The Session's stored conversation as standard updates: each message once,
 * and no turn state, since no past state still stands; a stored failure or
 * Stop rides on its message. The live turn's state follows the replay on its
 * own.
 */
export const translateHistory = ((history) => {
  const context = HISTORY_CONTEXT
  const outbound: AcpOutbound[] = []
  for (const message of history.messages) {
    if (message.role === "activity")
      outbound.push(update(activityUpdate(message)))
    else if (message.role === "assistant") {
      const parts = [
        ...turnOpeningOutbound(message),
        ...partsOutbound(message, context),
      ]
      outbound.push(...parts, ...endingOutbound(context, message, parts))
    } else if (message.role === "system")
      outbound.push(...partsOutbound(message, context))
    else {
      outbound.push(
        update({
          sessionUpdate: "user_message",
          messageId: message.id,
          content: [
            ...contentBlocks(message.content),
            ...attachmentBlocks(message.attachments),
          ],
        })
      )
      // The turn exists before anything lands on it, so the attachment it
      // carried follows the message it belongs to.
      for (const part of message.content)
        outbound.push(...storedArtifactOutbound(context, message, part))
    }
  }
  return fromEmpty(outbound)
}) satisfies TranslateHistory
