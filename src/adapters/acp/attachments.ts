import type {
  ContentBlock,
  PromptCapabilities,
} from "@agentclientprotocol/sdk/experimental/v2/unstable"

import type {
  SessionAttachmentStageRequest,
  SessionMessage,
} from "../../../protocol"
import type { ServerAttachmentStage } from "../../core/runtime"
import type { HomeFile } from "./agents"

const MAX_BYTES = 25 * 1024 * 1024
/**
 * The most a prompt carries itself: an agent on the ACP SDK ends its
 * connection at a message past 32 MiB, and base64 adds a third.
 */
const MAX_INLINE_BYTES = 20 * 1024 * 1024
/** The longest text a prompt carries itself, as all of it is model context. */
export const MAX_INLINE_TEXT_BYTES = 100 * 1024
const IMAGE_MIME_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"]
const MIME = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/iu
/** Where an Agent's home keeps the files a prompt does not carry itself. */
const FOLDER = ".harness-gw/attachments"

/** What a Session accepts; `attachmentInputs` holds a request to it. */
export const ATTACHMENTS = {
  status: "available",
  scope: "session",
  inputs: ["image", "file"],
  imageMimeTypes: IMAGE_MIME_TYPES,
  fileMimeTypes: "valid-type/subtype",
  maxMimeTypeBytes: 256,
  maxFilenameBytes: 255,
  maxCount: 16,
  maxImageBytes: MAX_BYTES,
  maxFileBytes: MAX_BYTES,
  maxTotalBytes: MAX_BYTES,
} as const

type Attachment = SessionAttachmentStageRequest["attachments"][number]
type Input = { name: string; mimeType: string; data: string; bytes: number }

/** Whether history may show the name and a file may be written under it. */
function safeName(name: string) {
  return (
    Buffer.byteLength(name) <= ATTACHMENTS.maxFilenameBytes &&
    !/[\\/\p{Cc}]|^\.{0,2}$/u.test(name)
  )
}

/** A stage request's attachments, or nothing when any of them is refused. */
export function attachmentInputs(attachments: readonly Attachment[]) {
  const inputs: Input[] = []
  for (const attachment of attachments) {
    const [, type = "", data = ""] =
      /^data:([^;,]+);base64,([a-z0-9+/]+={0,2})$/iu.exec(attachment.dataUrl) ??
      []
    const mimeType =
      (attachment.type === "file" ? attachment.mimeType : undefined) ?? type
    const name = attachment.filename ?? "attachment"
    if (
      !data ||
      data.length % 4 !== 0 ||
      !MIME.test(mimeType) ||
      !safeName(name) ||
      (attachment.type === "image" && !IMAGE_MIME_TYPES.includes(type))
    )
      return undefined
    inputs.push({
      name,
      mimeType,
      data,
      bytes: Buffer.byteLength(data, "base64"),
    })
  }
  const total = inputs.reduce((sum, { bytes }) => sum + bytes, 0)
  return total <= MAX_BYTES ? inputs : undefined
}

/** Attachments held until the turn they are for starts. */
export class AcpAttachmentStage implements ServerAttachmentStage {
  readonly public: ServerAttachmentStage["public"]

  constructor(
    attachments: readonly Attachment[],
    inputs: readonly Input[],
    /** The prompt's blocks for them, once the files among them are written. */
    readonly blocks: (signal?: AbortSignal) => Promise<ContentBlock[]>
  ) {
    this.public = attachments.map((attachment, index) =>
      attachment.type === "image"
        ? attachment
        : {
            type: "file",
            mimeType: inputs[index]!.mimeType,
            ...(attachment.filename ? { filename: attachment.filename } : {}),
          }
    )
  }

  appendTo(text: string) {
    return text
  }

  async cleanup() {}
}

/** A prompt as the agent takes it: its text, then what `stage` attaches. */
export async function promptBlocks(
  prompt: string,
  stage: ServerAttachmentStage | undefined,
  signal?: AbortSignal
): Promise<ContentBlock[]> {
  if (stage && !(stage instanceof AcpAttachmentStage))
    throw new Error("The attachment stage is not the acp runtime's")
  const attached = (await stage?.blocks(signal)) ?? []
  // A prompt of attachments alone has no text, and Claude takes no empty one.
  return prompt.trim()
    ? [{ type: "text", text: prompt }, ...attached]
    : attached
}

/** The bytes as text, when they are UTF-8 text. */
function textOf(data: string) {
  try {
    const bytes = Buffer.from(data, "base64")
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
    return text.includes("\0") ? undefined : text
  } catch {
    return undefined
  }
}

/**
 * The block that carries the attachment inside the prompt, if an agent of
 * `capabilities` takes one. Claude Code stores a file's block as its URI
 * alone, so the URI names the file for history (`attachedFile`).
 */
function inlineBlock(
  { name, mimeType, data, bytes }: Input,
  capabilities: PromptCapabilities | null | undefined
): ContentBlock | undefined {
  if (capabilities?.image && IMAGE_MIME_TYPES.includes(mimeType))
    return { type: "image", data, mimeType }
  if (!capabilities?.embeddedContext) return undefined
  const uri = `attachment:${encodeURIComponent(name)}?type=${encodeURIComponent(mimeType)}`
  if (mimeType === "application/pdf")
    return { type: "resource", resource: { uri, mimeType, blob: data } }
  const text = bytes <= MAX_INLINE_TEXT_BYTES ? textOf(data) : undefined
  return text === undefined
    ? undefined
    : { type: "resource", resource: { uri, mimeType, text } }
}

/**
 * The attachments as an agent of `capabilities` takes them: inside the prompt,
 * else as a link to one of `files`, to be written into its home at `home`.
 */
export function promptAttachments(
  inputs: readonly Input[],
  capabilities: PromptCapabilities | null | undefined,
  home: string
): { blocks: ContentBlock[]; files: HomeFile[] } {
  const files: HomeFile[] = []
  let inlined = 0
  const blocks = inputs.map((input): ContentBlock => {
    const { name, mimeType, data, bytes } = input
    const block = inlineBlock(input, capabilities)
    if (block && inlined + bytes <= MAX_INLINE_BYTES) {
      inlined += bytes
      return block
    }
    const path = `${FOLDER}/${crypto.randomUUID()}/${name}`
    files.push({ path, content: Uint8Array.from(Buffer.from(data, "base64")) })
    const encoded = `${home}/${path}`.split("/").map(encodeURIComponent)
    const uri = `file://${encoded.join("/")}`
    return { type: "resource_link", uri, name, mimeType }
  })
  return { blocks, files }
}

const INLINE_URI = /^attachment:([^?\s]+)\?type=([^\s]+)$/u
const HOME_URI =
  /^file:\/\/\S*\/\.harness-gw\/attachments\/[^/\s]+\/([^/\s]+)$/u

/**
 * The file a user message's block attached, by the URI in it: the block as it
 * was sent, or the text Claude Code stores for it, where a `file:` link reads
 * `[@name](uri)`.
 */
function attachedFile(block: ContentBlock) {
  const { uri, resource, text } = block as {
    uri?: string
    resource?: { uri: string }
    text?: string
  }
  const link = /^\[@[^\n]*?\]\((file:\/\/\S+)\)$/u.exec(text ?? "")?.[1]
  const named = resource?.uri ?? uri ?? link ?? text ?? ""
  const [, encoded, type] = INLINE_URI.exec(named) ?? HOME_URI.exec(named) ?? []
  if (!encoded) return undefined
  try {
    const name = decodeURIComponent(encoded)
    const contentType = type && decodeURIComponent(type)
    if (!safeName(name) || (contentType && !MIME.test(contentType)))
      return undefined
    return { name, ...(contentType ? { contentType } : {}) }
  } catch {
    // Text the person typed may look like a link and not decode.
    return undefined
  }
}

/** Whether the block is an attached text, as Claude Code stores it apart. */
function isAttachedText(block: ContentBlock) {
  const { text = "" } = block as { text?: string }
  return /^\s*<context ref="attachment:[^"\n]+">\n/u.test(text)
}

/** Adds what the block attached to a user message; false when it did not. */
export function attach(message: SessionMessage, block: ContentBlock) {
  if (block.type === "image") {
    const { mimeType, data } = block as { mimeType: string; data: string }
    const image = `data:${mimeType};base64,${data}`
    if (data) message.content.push({ type: "image", image })
    return true
  }
  const file = attachedFile(block)
  if (!file) return isAttachedText(block)
  const attachments = (message.attachments ??= [])
  attachments.push({
    id: `${message.id}:attachment:${attachments.length}`,
    type: "file",
    ...file,
    status: { type: "complete" },
    content: [],
  })
  return true
}
