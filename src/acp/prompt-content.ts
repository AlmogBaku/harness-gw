import { ContentBlock } from "@agentclientprotocol/sdk/experimental/v2/unstable"

import {
  HGW_ATTACHMENT_URI_SCHEME,
  formatArtifactUri,
} from "../../protocol/acp"
import type { PromptPart } from "../core/member"
import type { ServerResentAttachment } from "../core/runtime"

/**
 * An inline image, audio clip or embedded file, each of which a client may send
 * only to an agent advertising its prompt capability, which the gateway never
 * does. Text and resource links are what every ACP agent takes: a link to a
 * batch the browser staged over REST is appended by its stage, and any other
 * link reaches the runtime in the prompt's text. A type ACP has not defined is
 * neither, and is skipped.
 */
export function isUnadvertisedBlock(block: ContentBlock) {
  return (
    ContentBlock.isImage(block) ||
    ContentBlock.isAudio(block) ||
    ContentBlock.isResource(block)
  )
}

function isStagedLink(uri: string) {
  return uri.startsWith(HGW_ATTACHMENT_URI_SCHEME)
}

/**
 * A rewind's blocks without the links it resent. A rewind resends the blocks
 * of the message it replaces, whose files the turn re-attaches from the row it
 * replaces, so the only links it takes are those into the stage it names,
 * `hgw-attachment:<stageId>/…`: a stored file's own link, which history
 * shows, is one it resent.
 */
export function withoutResentLinks(
  prompt: readonly ContentBlock[],
  stageId: string | undefined
) {
  const staged =
    stageId === undefined
      ? undefined
      : `${HGW_ATTACHMENT_URI_SCHEME}${stageId}/`
  return prompt.filter(
    (block) =>
      !ContentBlock.isResourceLink(block) ||
      (staged !== undefined && block.uri.startsWith(staged))
  )
}

/**
 * A stored attachment's link, as history shows the message it belongs to:
 * `hgw-attachment:` and its encoded id, which names no stage, as the gateway
 * holds none of its bytes.
 */
export function storedAttachmentUri(attachmentId: string) {
  return `${HGW_ATTACHMENT_URI_SCHEME}${encodeURIComponent(attachmentId)}`
}

/**
 * ACP text blocks joined the way the normalized wire carries a turn, each
 * link the stage does not supply written as a Markdown link.
 */
export function promptText(prompt: readonly ContentBlock[]) {
  return prompt
    .flatMap((block) =>
      ContentBlock.isText(block)
        ? [block.text]
        : ContentBlock.isResourceLink(block) && !isStagedLink(block.uri)
          ? [`[${block.name}](${block.uri})`]
          : []
    )
    .join("\n")
}

/**
 * A prompt as the Channel carries it. Only the fields the browser itself
 * writes into a prompt are kept, so nothing else a sender put on a block
 * reaches anyone but the sender.
 */
export function promptParts(prompt: readonly ContentBlock[]): PromptPart[] {
  return prompt.flatMap((block): PromptPart[] => {
    if (ContentBlock.isText(block)) return [{ kind: "text", text: block.text }]
    if (
      block.type !== "resource_link" ||
      typeof block.uri !== "string" ||
      typeof block.name !== "string"
    )
      return []
    return [
      {
        kind: "attachment",
        uri: block.uri,
        name: block.name,
        ...(typeof block.mimeType === "string"
          ? { mimeType: block.mimeType }
          : {}),
      },
    ]
  })
}

/** The ACP blocks a prompt's parts are written back as. */
export function promptBlocks(prompt: readonly PromptPart[]): ContentBlock[] {
  return prompt.map((part): ContentBlock => {
    switch (part.kind) {
      case "text":
        return { type: "text", text: part.text }
      case "attachment":
        return {
          type: "resource_link",
          uri: part.uri,
          name: part.name,
          ...(part.mimeType === undefined ? {} : { mimeType: part.mimeType }),
        }
    }
  })
}

/**
 * A prompt as its viewers are shown it: each staged attachment the provider
 * already names an artifact for links to that artifact instead of the upload,
 * so the echo shows what the turn shows once it is history. `artifactIds`
 * follows the staged attachment parts' order.
 */
export function echoedParts(
  prompt: readonly PromptPart[],
  artifactIds: readonly (string | undefined)[]
): PromptPart[] {
  let index = 0
  return prompt.map((part) => {
    if (part.kind !== "attachment" || !isStagedLink(part.uri)) return part
    const artifactId = artifactIds[index++]
    return artifactId === undefined
      ? part
      : { ...part, uri: formatArtifactUri(artifactId) }
  })
}

/**
 * The attachments a rewind's runtime re-sent, as the parts its echo shows
 * after the prompt's own: an image as the Artifact its history replays as,
 * and a file by its name under an `hgw-attachment:` link no stage names, as
 * the gateway holds none of its bytes.
 */
export function resentParts(
  resent: readonly ServerResentAttachment[]
): PromptPart[] {
  return resent.map((attachment, index): PromptPart => {
    if (attachment.type === "image")
      return {
        kind: "attachment",
        uri: formatArtifactUri(attachment.artifactId),
        name: attachment.filename,
        ...(attachment.mimeType === undefined
          ? {}
          : { mimeType: attachment.mimeType }),
      }
    return {
      kind: "attachment",
      uri: `${HGW_ATTACHMENT_URI_SCHEME}resent-${index}`,
      name: attachment.name,
      ...(attachment.contentType === undefined
        ? {}
        : { mimeType: attachment.contentType }),
    }
  })
}
