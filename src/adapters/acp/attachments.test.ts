import { describe, expect, it } from "vitest"

import { withHistoryImageArtifacts } from "../../core/history-image-artifacts"
import type { HomeFile } from "./agents"
import { MAX_INLINE_TEXT_BYTES } from "./attachments"
import {
  FAKE_AGENT_ID,
  FAKE_FOLDER,
  fakeAgent,
  runtimeOn,
  scopeOf,
} from "./test-utils/fake-agent"

const base64 = (value: string | Uint8Array) =>
  Buffer.from(value).toString("base64")
const file = (filename: string, mimeType: string, data: string) => ({
  type: "file" as const,
  filename,
  dataUrl: `data:${mimeType};base64,${data}`,
})
const IMAGE = {
  type: "image" as const,
  filename: "dot.png",
  dataUrl: `data:image/png;base64,${base64("synthetic image")}`,
}
const PDF = file("the report.pdf", "application/pdf", base64("%PDF-synthetic"))
const NOTES = file("notes.txt", "text/plain", base64("Ada\nGrace"))
const ZIP = file(
  "data (1).zip",
  "application/zip",
  base64(Uint8Array.of(0, 255))
)
const LOG = file(
  "run.log",
  "text/plain",
  base64("a".repeat(MAX_INLINE_TEXT_BYTES + 1))
)

function attaching(options: Parameters<typeof fakeAgent>[0] = {}) {
  const agent = fakeAgent(options)
  const sessionId = agent.session()
  const written: { host: string; file: HomeFile }[] = []
  const runtime = runtimeOn(agent, {
    files: {
      async write(host, files) {
        written.push(...files.map((file) => ({ host, file })))
      },
    },
  })
  const served = withHistoryImageArtifacts(runtime)
  return {
    agent,
    runtime,
    written,
    sessionId,
    /** Runs one turn to its end. */
    async send(
      prompt: string,
      attachments?: Parameters<typeof runtime.stageAttachments>[2],
      rewindSourceId?: string
    ) {
      const stage =
        attachments &&
        (await runtime.stageAttachments(FAKE_AGENT_ID, sessionId, attachments))
      const handle = await runtime.turns.start(
        scopeOf(sessionId),
        {
          turnId: crypto.randomUUID(),
          messageId: crypto.randomUUID(),
          prompt,
          ...(rewindSourceId ? { rewindSourceId } : {}),
        },
        stage
      )
      if (agent.running()) await agent.finish()
      await handle.settled
      return handle
    },
    async lastMessage() {
      const page = await served.history(
        FAKE_AGENT_ID,
        scopeOf(sessionId).providerSessionId,
        50,
        0
      )
      const last = page.messages.at(-1)
      if (last?.role !== "user") throw new Error("No user message is last")
      return last
    },
    /** Drops the connection, so history comes from the agent's store. */
    reload() {
      agent.dropLink()
      agent.restoreLink()
    },
  }
}

describe("ACP attachments", () => {
  it("sends images, PDFs and short text in the prompt and other files as links into the home, shown alike live and stored", async () => {
    const test = attaching()
    try {
      await test.send("Review these", [IMAGE, PDF, NOTES, ZIP, LOG])

      const [image, pdf, notes, zip, log] = test.agent.prompts()[0]!.slice(1)
      expect(test.agent.prompts()[0]![0]).toEqual({
        type: "text",
        text: "Review these",
      })
      expect(image).toEqual({
        type: "image",
        mimeType: "image/png",
        data: base64("synthetic image"),
      })
      expect(pdf).toMatchObject({
        type: "resource",
        resource: {
          mimeType: "application/pdf",
          blob: base64("%PDF-synthetic"),
        },
      })
      expect(notes).toMatchObject({
        type: "resource",
        resource: { mimeType: "text/plain", text: "Ada\nGrace" },
      })
      expect(test.written).toEqual([
        {
          host: "10.0.0.7",
          file: {
            path: expect.stringMatching(/^\.harness-gw\/.*\/data \(1\)\.zip$/u),
            content: Uint8Array.of(0, 255),
          },
        },
        {
          host: "10.0.0.7",
          file: expect.objectContaining({
            path: expect.stringMatching(/\/run\.log$/u),
          }),
        },
      ])
      for (const [index, link] of [zip, log].entries())
        expect(decodeURI((link as { uri: string }).uri)).toBe(
          `file://${FAKE_FOLDER}/${test.written[index]!.file.path}`
        )

      const live = await test.lastMessage()
      expect(live.content).toEqual([
        { type: "text", text: "Review these" },
        expect.objectContaining({ type: "data", name: "hgw.artifact" }),
      ])
      expect(
        live.attachments?.map(({ name, contentType }) => [name, contentType])
      ).toEqual([
        ["the report.pdf", "application/pdf"],
        ["notes.txt", "text/plain"],
        ["data (1).zip", undefined],
        ["run.log", undefined],
      ])

      test.reload()
      expect(await test.lastMessage()).toEqual({
        ...live,
        createdAt: expect.any(String),
      })
    } finally {
      await test.runtime.close()
    }
  })

  it("writes every attachment into the home for an agent that takes links alone", async () => {
    const test = attaching({ prompt: {} })
    try {
      await test.send("", [IMAGE, PDF, NOTES])
      expect(test.agent.prompts()[0]!.map(({ type }) => type)).toEqual([
        "resource_link",
        "resource_link",
        "resource_link",
      ])
      expect(test.written).toHaveLength(3)
    } finally {
      await test.runtime.close()
    }
  })

  it("refuses to retry a message whose attachments it cannot send again, live and stored", async () => {
    const test = attaching()
    try {
      await test.send("With a PDF", [PDF])
      const { id } = await test.lastMessage()
      await test.send("With a PDF", undefined, id)
      test.reload()
      await test.send("With a PDF", undefined, id)
      expect(test.agent.prompts()).toHaveLength(1)
      expect(await test.lastMessage()).toMatchObject({ id })
    } finally {
      await test.runtime.close()
    }
  })

  it("refuses an image of a type Claude does not take, and a name that is a path", async () => {
    const { runtime, sessionId } = attaching()
    try {
      for (const refused of [
        { ...IMAGE, dataUrl: "data:image/tiff;base64,AAAA" },
        { ...NOTES, filename: "../notes.txt" },
      ])
        await expect(
          runtime.stageAttachments(FAKE_AGENT_ID, sessionId, [refused])
        ).rejects.toMatchObject({ kind: "invalid_request" })
    } finally {
      await runtime.close()
    }
  })
})
