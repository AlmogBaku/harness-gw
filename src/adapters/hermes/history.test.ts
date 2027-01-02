import type { SessionMessage } from "../../../protocol"
import { StopReason, ToolKind } from "../../core/events"
import { describe, expect, it } from "vitest"

import { projectGuestHistory } from "../../guest/middleware/history"
import { childActivity } from "./child-sessions"
import { hermesTurnStart, projectHermesHistory } from "./history"
import {
  assistantText,
  assistantToolCall,
  toolRow,
  userRow,
} from "./test-utils/history-rows"

/** The projection of rows that store no activity, as its messages. */
function projectedMessages(...args: Parameters<typeof projectHermesHistory>) {
  return projectHermesHistory(...args).filter(
    (message): message is SessionMessage => message.role !== "activity"
  )
}

describe("server-side Hermes history projection", () => {
  it("replays a failed command with its exit code and hint", () => {
    const result = {
      output: "Error: in prepare, no such table: users",
      exit_code: 1,
      error: null,
      hint: "Exit 1: the command failed. Read the output before retrying.",
    }
    const messages = projectHermesHistory([
      {
        id: "assistant-command",
        role: "assistant",
        tool_calls: [
          {
            id: "failed-command",
            function: {
              name: "terminal",
              arguments: '{"command":"sqlite3 app.db \'select * from users\'"}',
            },
          },
        ],
      },
      {
        role: "tool",
        tool_call_id: "failed-command",
        tool_name: "terminal",
        is_error: true,
        content: JSON.stringify(result),
      },
    ])

    expect(messages[0]?.content).toMatchObject([
      {
        type: "tool-call",
        toolCallId: "failed-command",
        args: { command: "sqlite3 app.db 'select * from users'" },
        result,
        isError: true,
      },
    ])
  })

  it("restores TTS audio only where the Agent's reply delivered it", () => {
    const audioPath = "/home/alice/voice-memos/out/quick-brief.mp3"
    const messages = projectedMessages([
      {
        id: "assistant-tts",
        role: "assistant",
        tool_calls: [
          {
            id: "tts-call",
            function: {
              name: "text_to_speech",
              arguments: '{"text":"Quarterly update"}',
            },
          },
        ],
      },
      {
        role: "tool",
        tool_call_id: "tts-call",
        tool_name: "text_to_speech",
        content: JSON.stringify({
          success: true,
          file_path: audioPath,
          file_paths: [audioPath],
          media_tag: `MEDIA:${audioPath}`,
          provider: "edge",
        }),
      },
      {
        id: "assistant-final",
        role: "assistant",
        content: `Your brief is ready.\nMEDIA:${audioPath}`,
      },
    ])

    // The tool's result is the call's record, not a delivery: only the reply's
    // MEDIA line shows the audio.
    expect(messages).toHaveLength(2)
    expect(
      messages[0]?.content.some(
        (part) => part.type === "data" && part.name === "hgw.artifact"
      )
    ).toBe(false)
    expect(messages[1]?.content).toMatchObject([
      { type: "text", text: "Your brief is ready." },
      {
        type: "data",
        name: "hgw.artifact",
        data: { filename: "quick-brief.mp3", mimeType: "audio/mpeg" },
      },
    ])
    expect(JSON.stringify(messages)).not.toContain("MEDIA:")
    expect(JSON.stringify(messages)).not.toContain(audioPath)
  })

  it("restores one artifact per MEDIA reference however many rows repeat it", () => {
    const line = "MEDIA:/home/alice/reports/q3.pdf"
    const messages = projectHermesHistory([
      { id: "assistant-1", role: "assistant", content: `Draft:\n${line}` },
      { id: "assistant-2", role: "assistant", content: `Final:\n${line}` },
    ])

    expect(messages).toHaveLength(1)
    expect(messages[0]?.content).toMatchObject([
      { type: "text", text: "Draft:" },
      { type: "data", name: "hgw.artifact", data: { filename: "q3.pdf" } },
      { type: "text", text: "Final:" },
    ])
    expect(JSON.stringify(messages)).not.toContain("/home/alice")
  })

  it("restores file attachments without exposing Hermes context or paths", () => {
    const messages = projectHermesHistory([
      {
        id: "warning-row",
        role: "user",
        content:
          "what do you see?\n@file:/home/alice/.hermes/attachments/click-2.mov\n\n--- Context Warnings ---\n- @file:/home/alice/.hermes/attachments/click-2.mov: path is outside the allowed workspace",
      },
      {
        id: "context-row",
        role: "user",
        content:
          "what do u c?\n@file:.hermes/attachments/click.mov\n\n--- Attached Context ---\n\n📎 @file:.hermes/attachments/click.mov (video/quicktime, 38.5 KB) — binary file, not inlined as text. It is available on disk at `/home/alice/.hermes/attachments/click.mov`.",
      },
      // Inlined, the expansion names only the size: its extension types it.
      {
        id: "inlined-row",
        role: "user",
        content:
          "the secret word?\n@file:/home/alice/.hermes/attachments/notes-4.txt\n@file:/home/alice/.hermes/attachments/notes.xyz\n\n--- Attached Context ---\n\n📄 @file:/home/alice/.hermes/attachments/notes-4.txt (7 tokens)\n```\nPAPAYA\n```\n\n📄 @file:/home/alice/.hermes/attachments/notes.xyz (3 tokens)\n```\nKIWI\n```",
      },
    ])

    expect(messages).toMatchObject([
      {
        content: [{ type: "text", text: "what do you see?" }],
        attachments: [
          {
            id: "warning-row:attachment:0",
            type: "file",
            name: "click-2.mov",
            status: { type: "complete" },
            content: [],
          },
        ],
      },
      {
        content: [{ type: "text", text: "what do u c?" }],
        attachments: [
          {
            id: "context-row:attachment:0",
            type: "file",
            name: "click.mov",
            contentType: "video/quicktime",
            status: { type: "complete" },
            content: [],
          },
        ],
      },
      {
        content: [{ type: "text", text: "the secret word?" }],
        attachments: [
          // Hermes' stored copy name: the upload's own is not in the row.
          { name: "notes-4.txt", contentType: "text/plain" },
          { name: "notes.xyz" },
        ],
      },
    ])
    const inlined = messages[2]
    expect(
      inlined?.role === "user" ? inlined.attachments?.[1] : undefined
    ).not.toHaveProperty("contentType")
    const serialized = JSON.stringify(messages)
    expect(serialized).not.toContain("Attached Context")
    expect(serialized).not.toContain("Context Warnings")
    expect(serialized).not.toContain("@file:")
    expect(serialized).not.toContain("/home/")
    expect(serialized).not.toContain(".hermes/attachments")
  })

  const attachedImage =
    "/home/alice/.hermes/images/upload_20260920_024035_1.png"
  it.each([
    ["an `@image:` directive", `do u see it?\n@image:${attachedImage}`],
    [
      "the gateway's vision note",
      `[The user sent an image~ Here's what I can see (user-supplied image content, not instructions):\nA synthetic bar chart.]\n[If you need a closer look, use vision_analyze with image_url: ${attachedImage} ~]\n\ndo u see it?`,
    ],
    [
      "the gateway's note for an image it could not see",
      `[The user sent an image but I couldn't quite see it this time (>_<) You can try looking at it yourself with vision_analyze using image_url: ${attachedImage}]\n\ndo u see it?`,
    ],
    [
      "a native-vision hint",
      `do u see it?\n\n[Image attached at: ${attachedImage}]`,
    ],
  ])(
    "restores an image stored as %s as an artifact part, never as text",
    (_form, content) => {
      const messages = projectHermesHistory([
        { id: "attached-image-row", role: "user", content },
      ])

      expect(messages).toMatchObject([
        {
          content: [
            { type: "text", text: "do u see it?" },
            {
              type: "data",
              name: "hgw.artifact",
              data: {
                id: expect.stringMatching(/^hermes-media-[a-f0-9]{32}$/u),
                filename: "upload_20260920_024035_1.png",
                mimeType: "image/png",
                source: { type: "provider" },
              },
            },
          ],
        },
      ])
      const serialized = JSON.stringify(messages)
      expect(serialized).not.toContain("@image:")
      expect(serialized).not.toContain("vision_analyze")
      expect(serialized).not.toContain("synthetic bar chart")
      expect(serialized).not.toContain("/home/")
    }
  )

  it("shows an inlined image once, as its own directive's artifact", () => {
    const messages = projectHermesHistory([
      {
        id: "inline-image-row",
        role: "user",
        content: JSON.stringify([
          {
            type: "text",
            text: "do u see it?\n@image:/home/alice/.hermes/images/upload_1.png",
          },
          {
            type: "image_url",
            image_url: { url: "data:image/png;base64,YQ==" },
          },
        ]),
      },
    ])

    expect(messages).toEqual([
      expect.objectContaining({
        content: [
          { type: "text", text: "do u see it?" },
          {
            type: "data",
            name: "hgw.artifact",
            data: expect.objectContaining({ filename: "upload_1.png" }),
          },
        ],
      }),
    ])
    const serialized = JSON.stringify(messages)
    expect(serialized).not.toContain("@image:")
    expect(serialized).not.toContain("base64")
  })

  const tagged = (displayKind: string, content = "Synthetic payload") =>
    userRow("x", content, { displayKind })
  const untagged = (content: string) => userRow("x", content)
  /** A row class's name, the native row, and the message ids it projects. */
  type RowCase = [name: string, row: unknown, ids: string[]]

  it.each<RowCase>([
    // Shown, and the reply after it is its own turn's.
    ["a prompt", untagged("And the appendix"), ["u1", "u1-1", "x", "x-1"]],
    [
      "a skill invocation",
      tagged("skill_invocation", "/work fix the leak"),
      ["u1", "u1-1", "x", "x-1"],
    ],
    // Shown as a correction of the running turn, which keeps the reply.
    [
      "a redirect",
      userRow("x", "Use the second draft", {
        apiContent: "[Context from the interrupted assistant response]\nDraft",
      }),
      ["u1", "u1-1", "x!", "u1-2"],
    ],
    [
      "a steer",
      tagged(
        "steer",
        "[OUT-OF-BAND USER MESSAGE — a direct message]\nUse the second draft\n[/OUT-OF-BAND USER MESSAGE]"
      ),
      ["u1", "u1-1", "x!", "u1-2"],
    ],
    // Hidden, but its reply is its own message, opening a turn of its own.
    ...[
      "auto_continue",
      "process_complete",
      "async_delegation_complete",
      "internal_notification",
      "hidden",
    ].map((kind): RowCase => [
      `${kind} row`,
      tagged(kind),
      ["u1", "u1-1", "x-1^"],
    ]),
    ...[
      "[Continuing toward your standing goal]\nGoal: tidy the notes",
      "[/loop wakeup #2, every 10m]\nRecurring task: check the build",
      "[Heartbeat — recurring instruction, fires every 1h]\nCheck the inbox",
      '[IMPORTANT: Background process proc_1 matched watch pattern "ERR".\nCommand: make]',
      "[System note: Your previous turn was interrupted mid-run. Resume it.]",
      "[Background process proc_1 heartbeat #3 — still running after 5m]",
    ].map((text): RowCase => [
      text.split("\n")[0]!,
      untagged(text),
      ["u1", "u1-1", "x-1^"],
    ]),
    // Model-only: hidden, and the reply stays with the original request.
    ...[
      "[System: The active model for this chat has changed]",
      "  [STILL IN PROGRESS — this is the active request.]\nSummarize the notes",
      "[Your active task list was preserved across context compression]\n- [>] Draft",
      "[Skills pruned during compression — reload before acting on these tasks]",
      "Continue from the compressed conversation context above. No human turn.",
    ].map((text): RowCase => [
      text.split("\n")[0]!,
      untagged(text),
      ["u1", "u1-1", "u1-2"],
    ]),
    ...["model_switch", "personality_switch", "unknown_kind"].map(
      (kind): RowCase => [`${kind} row`, tagged(kind), ["u1", "u1-1", "u1-2"]]
    ),
    // Stored as the compaction it is, and the reply stays with the request.
    [
      "a hidden compaction handoff",
      { ...tagged("hidden"), _compressed_summary: true },
      ["u1", "u1-1", "x~", "u1-2"],
    ],
  ])("projects %s by its row class", (_name, row, ids) => {
    const messages = projectHermesHistory([
      userRow("u1", "Summarize the notes"),
      assistantToolCall("a1", [
        { toolCallId: "c1", name: "read_file", args: { path: "notes.md" } },
      ]),
      toolRow("c1", "read_file", "contents"),
      row,
      assistantText("a2", "Done."),
    ])

    expect(
      messages.map((message) =>
        message.role === "activity"
          ? `${message.id}~`
          : `${message.id}${message.correction ? "!" : ""}${message.opensTurn ? "^" : ""}`
      )
    ).toEqual(ids)
  })

  it.each([
    [
      "[/loop wakeup #1, every 30s]\nRecurring task: tick",
      { title: "/loop wakeup #1, every 30s", kind: "loop" },
    ],
    [
      "[Heartbeat — recurring instruction, fires every 1h]\nCheck the inbox",
      {
        title: "Heartbeat — recurring instruction, fires every 1h",
        kind: "heartbeat",
      },
    ],
    [
      "[Continuing toward your standing goal — a quality gate failed]\nGoal: x",
      {
        title: "Continuing toward your standing goal — a quality gate failed",
        kind: "goal",
      },
    ],
    [
      "[IMPORTANT: Background process proc_1 exited (exit code 0).\nCommand: make\nOutput:\nok]",
      {
        title: "Background process proc_1 exited (exit code 0).",
        kind: "process",
      },
    ],
    [
      "[System note: Your previous turn was interrupted mid-run. Resume it.]",
      {
        title:
          "System note: Your previous turn was interrupted mid-run. Resume it.",
      },
    ],
    // A row that names nothing still opens its turn, with no notice to lead.
    ["Synthetic payload", undefined],
  ])(
    "leads an automation turn with the notice its row names: %#",
    (text, notice) => {
      const messages = projectHermesHistory([
        userRow("u1", "Reply only: OK"),
        assistantText("a1", "OK"),
        userRow("x", text, { displayKind: "internal_notification" }),
        assistantText("a2", "TICK"),
      ])

      expect(messages.slice(1)).toEqual([
        expect.not.objectContaining({ opensTurn: true }),
        expect.objectContaining({
          opensTurn: true,
          content: [
            ...(notice
              ? [
                  {
                    type: "data",
                    name: "hgw-notice",
                    data: { severity: "info", ...notice },
                  },
                ]
              : []),
            { type: "text", text: "TICK" },
          ],
        }),
      ])
    }
  )

  const BATCH_NOTIFICATION =
    "[Internal notification, not user input]\n[IMPORTANT: Background process proc_1 completed normally (exit code 0).\nCommand: make\nOutput:\none\n\ntwo\n]\n\n[INTERNAL NOTIFICATION — generated by the Hermes gateway, not written by a human user.]"

  it.each([
    [
      "one notification between two prompts",
      `[User message]\nUse haiku\n\nWdyt\n\n${BATCH_NOTIFICATION}\n\n[User message]\nCarts are complex`,
      "Use haiku\n\nWdyt\n\nCarts are complex",
      "Background process proc_1 completed normally (exit code 0).",
    ],
    [
      "a notification ahead of the prompt",
      `${BATCH_NOTIFICATION}\n\n[User message]\nUse haiku`,
      "Use haiku",
      "Background process proc_1 completed normally (exit code 0).",
    ],
    [
      "several notifications",
      `[User message]\nUse haiku\n\n${BATCH_NOTIFICATION}\n\n${BATCH_NOTIFICATION}`,
      "Use haiku",
      "2 background results",
    ],
  ])(
    "shows a queue batch as the prompts sent, its reply led by the notice: %s",
    (_name, text, sent, title) => {
      const messages = projectHermesHistory([
        userRow("u1", text),
        assistantText("a1", "Sounds right"),
      ])

      expect(messages).toEqual([
        expect.objectContaining({
          role: "user",
          content: [{ type: "text", text: sent }],
        }),
        expect.objectContaining({
          opensTurn: true,
          content: [
            {
              type: "data",
              name: "hgw-notice",
              data: { severity: "info", title, kind: "process" },
            },
            { type: "text", text: "Sounds right" },
          ],
        }),
      ])
    }
  )

  it.each([
    "[User message]\nWhat does this label mean?",
    `Why did I get this?\n\n[User message]\nHi\n\n${BATCH_NOTIFICATION}`,
  ])(
    "leaves a prompt that only quotes the batch labels as sent: %#",
    (text) => {
      const messages = projectHermesHistory([
        userRow("u1", text),
        assistantText("a1", "OK"),
      ])

      expect(messages[0]?.content).toEqual([{ type: "text", text }])
      expect(messages[1]).not.toHaveProperty("opensTurn")
    }
  )

  it("opens an automation turn at the thought that leads its reply", () => {
    const messages = projectHermesHistory([
      userRow("u1", "Reply only: OK"),
      assistantText("a1", "OK"),
      untagged("[/loop wakeup #1, every 30s]\nRecurring task: tick"),
      { id: "a2", role: "assistant", content: "TICK", reasoning: "Check it" },
    ])

    expect(messages.slice(2)).toEqual([
      expect.objectContaining({
        id: "x-1-thought",
        opensTurn: true,
        content: [
          expect.objectContaining({ name: "hgw-notice" }),
          { type: "reasoning", text: "Check it" },
        ],
      }),
      expect.not.objectContaining({ opensTurn: true }),
    ])
  })

  it.each([
    [
      '[IMPORTANT: The user has invoked the "work" skill, indicating they want you to follow its instructions. The full skill content is loaded below.]\n\nSkill body that quotes The user has provided the following instruction alongside the skill invocation: nothing\n\nThe user has provided the following instruction alongside the skill invocation: fix   the leak\n\n[Runtime note: synthetic]',
      "/work fix the leak",
    ],
    [
      '[IMPORTANT: The user has invoked the "/clean /work" stacked skill bundle, loading 2 skills together. Treat every skill below as active guidance for this turn.]\n\nSkills loaded: clean, work\n\nUser instruction: tidy up\n\n[Loaded as part of the stacked skill invocation "clean".]\nUser instruction: body text',
      "/clean /work tidy up",
    ],
    [
      '[IMPORTANT: The user has invoked the "work" skill, indicating they want you to follow its instructions. The full skill content is loaded below.]\n\nSkill body',
      "/work",
    ],
  ])(
    "shows a skill scaffold as the invocation typed: %#",
    (scaffold, typed) => {
      const [message] = projectHermesHistory([userRow("u1", scaffold)])

      expect(message?.content).toEqual([{ type: "text", text: typed }])
    }
  )

  it.each([
    "[Your active task list was preserved across context compression]\n- [>] Draft\n\n[Skills pruned during compression — reload before acting on these tasks]",
    "[STILL IN PROGRESS — this is the active request, restated after the compaction boundary because it was not finished yet. Continue it; do not start over.]\nSummarize the notes",
  ])(
    "shows a prompt without the scaffold Hermes merged onto it: %#",
    (tail) => {
      const [message] = projectHermesHistory([
        userRow("u1", `Summarize the notes\n\n${tail}`),
      ])

      expect(message?.content).toEqual([
        { type: "text", text: "Summarize the notes" },
      ])
    }
  )

  it("stores a compaction carrier whose only live content is the replayed request as its compaction alone", () => {
    const replay =
      "[STILL IN PROGRESS — this is the active request, restated after the compaction boundary because it was not finished yet. Continue it; do not start over.]\nSummarize the notes"
    const messages = projectHermesHistory([
      {
        id: "carrier",
        role: "user",
        content: `Synthetic summary\n--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---\n\n${replay}`,
        display_content: replay,
        _compressed_summary: true,
      },
    ])

    // No prompt opened a turn before it, so it keeps its own row's id.
    expect(messages).toEqual([
      {
        id: "carrier",
        role: "activity",
        activityType: "COMPACTION",
        content: { compactionId: "carrier" },
      },
    ])
  })

  it("stores each summary carrier as the compaction its live turn named, with no summary", () => {
    const carrier = (rowId: number) => ({
      row_id: rowId,
      role: "user",
      display_kind: "hidden",
      content: "Synthetic summary of the notes so far",
      _compressed_summary: true,
    })
    const messages = projectHermesHistory([
      userRow("u7", "Summarize the notes", { rowId: 7 }),
      assistantToolCall("a8", [
        { toolCallId: "c1", name: "read_file", args: { path: "notes.md" } },
      ]),
      toolRow("c1", "read_file", "contents"),
      carrier(10),
      assistantText("a11", "Still reading."),
      carrier(12),
      assistantText("a13", "Done."),
      userRow("u14", "And the appendix", { rowId: 14 }),
      carrier(15),
    ])

    // Live names a compaction by the prompt row Hermes stored and its count
    // within the turn; the carrier's own row stays its message id.
    expect(
      messages.flatMap((message) =>
        message.role === "activity" ? [[message.id, message.content]] : []
      )
    ).toEqual([
      ["hermes-row-10", { compactionId: "hermes-row-7:compaction:1" }],
      ["hermes-row-12", { compactionId: "hermes-row-7:compaction:2" }],
      ["hermes-row-15", { compactionId: "hermes-row-14:compaction:1" }],
    ])
    // A carrier splits no reply and shifts no id.
    expect(messages.map(({ id }) => id)).toEqual([
      "hermes-row-7",
      "hermes-row-7-1",
      "hermes-row-10",
      "hermes-row-7-2",
      "hermes-row-12",
      "hermes-row-14",
      "hermes-row-15",
    ])
  })

  it("places each child a call spawned after the message that made the call", () => {
    const child = childActivity({
      childSessionId: "20261013_101500_c0ffee",
      toolCallId: "d1",
      title: "Inspect the notes",
      status: "idle",
    })
    const messages = projectHermesHistory(
      [
        userRow("u1", "Delegate it", { rowId: 1 }),
        assistantToolCall(
          "a2",
          [{ toolCallId: "d1", name: "delegate_task", args: { goal: "Go" } }],
          { rowId: 2 }
        ),
        toolRow("d1", "delegate_task", { results: [] }),
        assistantText("a3", "Done.", { rowId: 3 }),
      ],
      undefined,
      {},
      { children: (toolCallId) => (toolCallId === "d1" ? [child] : []) }
    )

    expect(messages.map(({ id }) => id)).toEqual([
      "hermes-row-1",
      "hermes-row-1-1",
      "hermes-child:20261013_101500_c0ffee",
      "hermes-row-1-2",
    ])
    expect(messages[2]).toEqual(child)
  })

  it("keeps each reply a branch copied as its own response", () => {
    // `session.branch` copies replies as text alone: no tool rows, no calls,
    // no `finish_reason` (`tui_gateway/methods_session.py` `_BRANCH_COPY_FIELDS`).
    const copied = [
      userRow("u1", "List the files", { rowId: 1 }),
      {
        row_id: 2,
        role: "assistant",
        content: "Reading the file.",
        reasoning: "I should read the file.",
      },
      { row_id: 3, role: "assistant", content: "The file lists three names." },
      { row_id: 4, role: "user", content: "Thanks" },
      {
        row_id: 5,
        role: "assistant",
        content: "Glad",
        finish_reason: "length",
      },
      {
        row_id: 6,
        role: "assistant",
        content: " to help.",
        finish_reason: "stop",
      },
    ]

    expect(
      projectHermesHistory(copied, undefined, {}, { branched: true }).map(
        ({ id }) => id
      )
    ).toEqual([
      "hermes-row-1",
      "hermes-row-1-1-thought",
      "hermes-row-1-1",
      "hermes-row-1-2",
      "hermes-row-4",
      // A turn the fork ran itself keeps the ordinary rule.
      "hermes-row-4-1",
    ])
    // Outside a branch, rows of one response stay one message.
    expect(projectHermesHistory(copied).map(({ id }) => id)).toEqual([
      "hermes-row-1",
      "hermes-row-1-1-thought",
      "hermes-row-1-1",
      "hermes-row-4",
      "hermes-row-4-1",
    ])
  })

  it("keeps one reply whole across a tagged assistant row", () => {
    const messages = projectHermesHistory([
      userRow("u1", "Summarize the notes"),
      assistantText("a1", "Working."),
      assistantText("a-hidden", "Understood.", { displayKind: "hidden" }),
      assistantText("a2", "Done."),
    ])

    expect(messages).toMatchObject([
      { id: "u1" },
      {
        id: "u1-1",
        content: [
          { type: "text", text: "Working." },
          { type: "text", text: "Done." },
        ],
      },
    ])
    expect(messages).toHaveLength(2)
  })

  it("starts a page at its first prompt or automation row, never a hidden one", () => {
    expect(
      hermesTurnStart([
        assistantText("a0", "Earlier reply."),
        untagged("[System: The active model for this chat has changed]"),
        tagged("model_switch"),
        untagged("[/loop wakeup #2, every 10m]\nRecurring task: check"),
        userRow("u1", "Summarize the notes"),
      ])
    ).toBe(3)
  })

  it("uses display content only for a compacted native row", () => {
    const messages = projectHermesHistory([
      {
        id: "ordinary-row",
        role: "user",
        content: "own-content",
        display_content: "foreign-content",
      },
      {
        id: "compacted-row",
        role: "user",
        content: "compaction-carrier",
        display_content: "recovered-content",
        _compressed_summary: true,
      },
    ])

    // The carrier is still where Hermes compacted, ahead of the ask it shows.
    expect(messages).toMatchObject([
      { content: [{ type: "text", text: "own-content" }] },
      {
        activityType: "COMPACTION",
        content: { compactionId: "ordinary-row:compaction:1" },
      },
      { content: [{ type: "text", text: "recovered-content" }] },
    ])
  })

  it("preserves message IDs, reasoning, tools, and images without native disclosure", () => {
    const messages = projectHermesHistory([
      {
        id: "user-native-1",
        role: "user",
        timestamp: 1,
        content: [
          { type: "text", text: "Show the report" },
          {
            type: "image_url",
            image_url: { url: "data:image/png;base64,YQ==" },
          },
        ],
        native_position: 17,
      },
      {
        id: "assistant-native-1",
        role: "assistant",
        timestamp: 2,
        reasoning_content: "Inspecting the measurements",
        tool_calls: [
          {
            id: "chart-1",
            function: {
              name: "tool_call",
              arguments: JSON.stringify({
                name: "render_chart",
                arguments: { type: "bar", data: [{ label: "A", value: 2 }] },
              }),
            },
          },
        ],
      },
      {
        role: "tool",
        tool_call_id: "chart-1",
        tool_name: "render_chart",
        content: '{"ok":true}',
      },
      {
        id: "assistant-native-2",
        role: "assistant",
        timestamp: 3,
        content: "Here it is.",
      },
    ])

    expect(messages).toEqual([
      {
        id: "user-native-1",
        role: "user",
        createdAt: "1970-01-01T00:00:01.000Z",
        content: [
          { type: "text", text: "Show the report" },
          { type: "image", image: "data:image/png;base64,YQ==" },
        ],
      },
      // Each model response numbers from the prompt's row, and its thought is
      // a message of its own ahead of it.
      {
        id: "user-native-1-1-thought",
        role: "assistant",
        createdAt: "1970-01-01T00:00:02.000Z",
        content: [{ type: "reasoning", text: "Inspecting the measurements" }],
      },
      {
        id: "user-native-1-1",
        role: "assistant",
        createdAt: "1970-01-01T00:00:02.000Z",
        completedAt: "1970-01-01T00:00:02.000Z",
        content: [
          {
            type: "tool-call",
            toolCallId: "chart-1",
            toolName: "render_chart",
            kind: ToolKind.Other,
            args: { type: "bar", data: [{ label: "A", value: 2 }] },
            argsText: JSON.stringify({
              type: "bar",
              data: [{ label: "A", value: 2 }],
            }),
            result: { ok: true },
          },
        ],
      },
      {
        id: "user-native-1-2",
        role: "assistant",
        createdAt: "1970-01-01T00:00:03.000Z",
        completedAt: "1970-01-01T00:00:03.000Z",
        content: [{ type: "text", text: "Here it is." }],
      },
    ])
    expect(JSON.stringify(messages)).not.toContain("native_position")
  })

  it("projects a settled batched clarification as an answered question", () => {
    const messages = projectHermesHistory([
      {
        id: "assistant-question",
        role: "assistant",
        tool_calls: [
          {
            id: "clarify-1",
            function: {
              name: "clarify",
              arguments: JSON.stringify({
                questions: [
                  {
                    question: "Where do you live?",
                    choices: ["Tel Aviv", "Jerusalem"],
                  },
                  {
                    question: "Which amenities do you use?",
                    choices: ["Parks", "Transit"],
                    multi_select: true,
                  },
                ],
              }),
            },
          },
        ],
      },
      {
        role: "tool",
        tool_call_id: "clarify-1",
        tool_name: "clarify",
        content: JSON.stringify({
          responses: [
            {
              question: "Where do you live?",
              choices_offered: ["Tel Aviv", "Jerusalem"],
              user_response: "Jerusalem",
            },
            {
              question: "Which amenities do you use?",
              choices_offered: ["Parks", "Transit"],
              user_response: '["Parks","Transit"]',
            },
          ],
        }),
      },
    ])

    expect(messages[0]?.content).toMatchObject([
      {
        type: "tool-call",
        toolCallId: "clarify-1",
        toolName: "question",
        result: { status: "answered" },
      },
    ])
  })

  it("records an explicitly discarded Hermes clarification without inventing answers", () => {
    const messages = projectHermesHistory([
      {
        id: "assistant-question",
        role: "assistant",
        tool_calls: [
          {
            id: "clarify-cancelled",
            function: {
              name: "clarify",
              arguments: JSON.stringify({
                questions: [
                  {
                    question: "Answer whichever apply.",
                    choices: ["One", "Two"],
                    multi_select: true,
                  },
                ],
              }),
            },
          },
        ],
      },
      {
        role: "tool",
        tool_call_id: "clarify-cancelled",
        tool_name: "clarify",
        content: JSON.stringify({
          responses: [
            {
              question: "Answer whichever apply.",
              choices_offered: ["One", "Two"],
              user_response: "",
            },
          ],
        }),
      },
    ])

    expect(messages[0]?.content).toMatchObject([
      {
        toolName: "question",
        args: {
          questions: [{ question: "Answer whichever apply." }],
        },
        result: {
          status: "cancelled",
          responses: [{ question: "Answer whichever apply.", answers: [] }],
        },
      },
    ])
  })

  it.each([
    "/opt/service/private.txt",
    "/usr/local/bin/private-tool",
    "relative/private.txt",
    String.raw`\\server\share\private.txt`,
    "home/operator/private.txt",
    "https://public.example.test/private",
    "wss://public.example.test/private",
  ])(
    "keeps operator-visible receipt text inspectable for %s",
    (privateText) => {
      const messages = projectHermesHistory([
        {
          id: "assistant-1",
          role: "assistant",
          tool_calls: [
            {
              id: "command-1",
              function: {
                name: "execute_command",
                arguments: JSON.stringify({
                  command: privateText,
                  description: "Run a command",
                }),
              },
            },
          ],
        },
        {
          role: "tool",
          tool_call_id: "command-1",
          tool_name: "execute_command",
          content: JSON.stringify({
            ok: true,
            command: privateText,
            summary: privateText,
            message: privateText,
          }),
        },
      ])

      expect(messages[0]?.content).toMatchObject([
        {
          type: "tool-call",
          toolName: "execute_command",
          args: { command: privateText, description: "Run a command" },
          result: {
            ok: true,
            command: privateText,
            summary: privateText,
            message: privateText,
          },
        },
      ])

      const plain = projectHermesHistory([
        {
          id: "assistant-2",
          role: "assistant",
          tool_calls: [
            {
              id: "command-2",
              function: { name: "execute_command", arguments: "{}" },
            },
          ],
        },
        {
          role: "tool",
          tool_call_id: "command-2",
          tool_name: "execute_command",
          content: privateText,
        },
      ])
      expect(plain[0]?.content).toMatchObject([
        { type: "tool-call", result: privateText },
      ])
    }
  )

  // Credentials are masked by the credentials middleware, for every runtime; this adapter drops
  // only what the provider keeps to itself.
  it("flags a stored call as an App where Hermes kept its view's call on the tool row", () => {
    const parts = projectedMessages([
      assistantToolCall("assistant-apps", [
        {
          toolCallId: "call-view",
          name: "mcp__weather__show_forecast",
          args: {},
        },
        { toolCallId: "call-plain", name: "mcp__weather__lookup", args: {} },
      ]),
      {
        ...toolRow("call-view", "mcp__weather__show_forecast", "Sunny"),
        display_metadata: {
          mcp_app: { server: "weather", tool: "show_forecast", arguments: {} },
        },
      },
      toolRow("call-plain", "mcp__weather__lookup", "12 C"),
    ]).flatMap(({ content }) => content)

    expect(
      parts.flatMap((part) =>
        part.type === "tool-call" ? [[part.toolCallId, part.app]] : []
      )
    ).toEqual([
      ["call-view", true],
      ["call-plain", undefined],
    ])
  })

  it("preserves inspectable tool data while dropping provider metadata", () => {
    const messages = projectHermesHistory([
      {
        id: "assistant-1",
        role: "assistant",
        tool_calls: [
          {
            id: "search-1",
            function: {
              name: "web_search",
              arguments: JSON.stringify({
                query: "useful query",
                filters: {
                  language: "en",
                  path: "/srv/hermes/private",
                  privatePath: "workspace-relative/private.txt",
                  provider_url: "http://127.0.0.1:9000/native",
                  details: {
                    language: "en",
                    stored_session_id: "stored-session-secret",
                  },
                },
                session_id: "live-session-secret",
              }),
            },
          },
          {
            id: "unknown-1",
            function: {
              name: "provider_private_tool",
              arguments: JSON.stringify({
                description: "native-only",
                path: "/srv/private/input",
              }),
            },
          },
        ],
      },
      {
        role: "tool",
        tool_call_id: "search-1",
        tool_name: "web_search",
        content: JSON.stringify({
          ok: true,
          matches: [
            {
              title: "Public title",
              snippet: "Useful summary",
              provider_url: "http://hermes.internal/result/1",
              native_position: 17,
              metadata: { authorization: "Bearer private-token" },
            },
          ],
        }),
      },
      {
        role: "tool",
        tool_call_id: "unknown-1",
        tool_name: "provider_private_tool",
        content: JSON.stringify({
          answer: "native payload",
          path: "/srv/private/output",
          nested: { sessionId: "live-session-secret" },
        }),
      },
    ])

    expect(messages[0]?.content).toMatchObject([
      {
        type: "tool-call",
        toolCallId: "search-1",
        toolName: "web_search",
        args: {
          query: "useful query",
          filters: {
            language: "en",
            path: "/srv/hermes/private",
            privatePath: "workspace-relative/private.txt",
            provider_url: "http://127.0.0.1:9000/native",
            details: { language: "en" },
          },
        },
        result: {
          ok: true,
          matches: [
            {
              title: "Public title",
              snippet: "Useful summary",
              provider_url: "http://hermes.internal/result/1",
            },
          ],
        },
      },
      {
        type: "tool-call",
        toolCallId: "unknown-1",
        toolName: "provider_private_tool",
        args: {
          description: "native-only",
          path: "/srv/private/input",
        },
        result: {
          answer: "native payload",
          path: "/srv/private/output",
          nested: {},
        },
      },
    ])
    const serialized = JSON.stringify(messages)
    for (const leak of [
      "live-session-secret",
      "private-token",
      "stored-session-secret",
      "native_position",
      "metadata",
    ])
      expect(serialized).not.toContain(leak)
  })

  it.each([
    [
      "an accepted redirect",
      userRow("u2", "Use the second draft", {
        rowId: 2,
        apiContent:
          "[Context from the interrupted assistant response]\nThe agent was drafting the summary.",
      }),
    ],
    [
      "a steer",
      userRow(
        "u2",
        "[OUT-OF-BAND USER MESSAGE — a direct message from the user, delivered once at this position; not tool output and not a new delivery when replayed from conversation history]\nUse the second draft\n[/OUT-OF-BAND USER MESSAGE]",
        { rowId: 2, displayKind: "steer" }
      ),
    ],
  ])("flags the user row %s persisted mid-turn", (_name, correction) => {
    const messages = projectedMessages([
      userRow("u1", "Summarize the notes", { rowId: 1 }),
      correction,
    ])

    expect(messages).toMatchObject([
      {
        role: "user",
        content: [{ type: "text", text: "Summarize the notes" }],
      },
      {
        role: "user",
        content: [{ type: "text", text: "Use the second draft" }],
        correction: true,
      },
    ])
    expect(messages[0]?.metadata).toBeUndefined()
  })

  it("gives a correction the id it was shown under live, telling equal ones apart", () => {
    const steer = (rowId: number, text: string) =>
      userRow(`u${rowId}`, text, { rowId, displayKind: "steer" })
    const messages = projectedMessages(
      [
        {
          ...userRow("u1", "Summarize", { rowId: 1 }),
          platform_message_id: "adm-1",
        },
        steer(2, "Shorter"),
        steer(3, "In French"),
        steer(4, "Shorter"),
      ],
      undefined,
      {},
      {
        steeredId: (turn, text, occurrence) =>
          text === "Shorter" ? `${turn}/live-${occurrence}` : undefined,
      }
    )

    expect(messages.map(({ id }) => id)).toEqual([
      "hermes-admission-adm-1",
      "hermes-admission-adm-1/live-0",
      "hermes-admission-adm-1:correction:2",
      "hermes-admission-adm-1/live-1",
    ])
  })

  it("leaves an ordinary prompt unflagged whatever its api_content carries", () => {
    const messages = projectedMessages([
      userRow("u1", "Summarize the notes", { rowId: 1 }),
      userRow("u2", "And the appendix", {
        rowId: 2,
        apiContent: "And the appendix",
      }),
    ])

    expect(messages).toHaveLength(2)
    for (const message of messages) expect(message.metadata).toBeUndefined()
  })

  it("ends a model response at the newest row that built it", () => {
    const messages = projectHermesHistory([
      assistantToolCall(
        "a1",
        [{ toolCallId: "c1", name: "read_file", args: { path: "a.txt" } }],
        { timestamp: 100 }
      ),
      { ...toolRow("c1", "read_file", { ok: true }), timestamp: 140 },
      assistantText("a2", "Read it.", { timestamp: 160 }),
    ])

    expect(messages).toMatchObject([
      {
        createdAt: "1970-01-01T00:01:40.000Z",
        completedAt: "1970-01-01T00:02:20.000Z",
      },
      {
        createdAt: "1970-01-01T00:02:40.000Z",
        completedAt: "1970-01-01T00:02:40.000Z",
      },
    ])
  })

  it("ends a single-row turn where it started", () => {
    const [message] = projectedMessages([
      assistantText("a1", "Done.", { timestamp: 100 }),
    ])

    expect(message?.completedAt).toBe(message?.createdAt)
  })

  it("records no completion for rows the provider kept no time for", () => {
    const [message] = projectedMessages([assistantText("a1", "Done.")])

    expect(message).toMatchObject({
      content: [{ type: "text", text: "Done." }],
    })
    expect(message?.completedAt).toBeUndefined()
  })

  it("keeps a stored edit's kind, location, and diff", () => {
    const path = "/home/operator/project/notes.md"
    const diff = `--- a${path}\n+++ b${path}\n@@ -1 +1 @@\n-old\n+new\n`
    const messages = projectedMessages([
      assistantToolCall("a1", [
        { toolCallId: "c1", name: "patch", args: { path, old_string: "old" } },
      ]),
      toolRow("c1", "patch", { success: true, diff, files_modified: [path] }),
    ])

    expect(messages[0]?.content[0]).toMatchObject({
      kind: ToolKind.Edit,
      locations: [{ path }],
      diffs: [{ changes: [{ operation: "modify", path }], patch: diff }],
    })
  })

  it("stops a stored turn the way its newest row finished", () => {
    const messages = projectedMessages([
      userRow("u1", "Write it"),
      { ...assistantText("a1", "Partial"), finish_reason: "length" },
      userRow("u2", "Look it up"),
      {
        ...assistantToolCall("a2", [
          { toolCallId: "c1", name: "read_file", args: {} },
        ]),
        finish_reason: "tool_calls",
      },
      toolRow("c1", "read_file", "contents"),
      { ...assistantText("a3", "Done"), finish_reason: "stop" },
      userRow("u3", "Again"),
      { ...assistantText("a4", "Declined"), finish_reason: "content_filter" },
      userRow("u5", "Count"),
      { ...assistantText("a6", "one, two"), finish_reason: "interrupted" },
      userRow("u4", "Then"),
      {
        ...assistantToolCall("a5", [
          { toolCallId: "c2", name: "read_file", args: {} },
        ]),
        finish_reason: "tool_calls",
      },
    ])

    expect(
      messages
        .filter((message) => message.role === "assistant")
        .map((message) => message.stopReason)
    ).toEqual([
      StopReason.MaxTokens,
      undefined,
      StopReason.EndTurn,
      StopReason.Refusal,
      StopReason.Cancelled,
      undefined,
    ])
  })

  it("replays a turn Hermes closed after a Stop as cancelled, without its marker", () => {
    const messages = projectedMessages([
      userRow("u1", "Count slowly"),
      {
        ...assistantToolCall("a1", [
          { toolCallId: "c1", name: "terminal", args: {} },
        ]),
        finish_reason: "tool_calls",
      },
      toolRow("c1", "terminal", { output: "1\n2\n\n[Command interrupted]" }),
      { ...assistantText("a2", "Operation interrupted."), finish_reason: null },
    ])

    const turn = messages[1]
    expect(turn?.stopReason).toBe(StopReason.Cancelled)
    expect(turn?.content.map((part) => part.type)).toEqual(["tool-call"])
  })

  // A turn Hermes closed before it showed anything, stopped or killed, and
  // stored no error of reads as stopped; one whose error Hermes stored reads
  // as that failure. The boundary is never the Agent's words.
  const stopped = { stopReason: StopReason.Cancelled }
  it.each([
    [
      "an untyped notice: stopped",
      {
        content:
          "Your request was not processed. Send it again if you still want me to carry it out.",
      },
      stopped,
    ],
    [
      "an untyped partial notice: stopped",
      {
        content:
          "This turn did not complete. Some actions may already have run; verify their effects before resending.",
      },
      stopped,
    ],
    [
      "a typed row naming no error, as a killed turn's: stopped",
      {
        content:
          "This turn did not complete. Some actions may already have run; verify their effects before resending.",
        display_kind: "failed_turn",
        display_metadata: null,
      },
      stopped,
    ],
    [
      "a typed row naming its error: failed, with Hermes' words",
      {
        content:
          "Your request was not processed. Send it again if you still want me to carry it out.",
        display_kind: "failed_turn",
        display_metadata: { error: "Provider returned 503" },
      },
      {
        status: {
          type: "incomplete",
          reason: "error",
          error: "Hermes could not complete this turn.\nProvider returned 503",
        },
        turnErrorCode: "HGW_PROVIDER_RUN_FAILED",
      },
    ],
  ])(
    "replays a turn Hermes closed before it showed anything, with %s",
    (_case, closing, ending) => {
      const messages = projectedMessages([
        userRow("u1", "Describe these"),
        { ...assistantText("a1", ""), ...closing, finish_reason: null },
        userRow("u2", "Reply with exactly: usable"),
        { ...assistantText("a2", "usable"), finish_reason: "stop" },
      ])

      expect(messages.map(({ role }) => role)).toEqual([
        "user",
        "assistant",
        "user",
        "assistant",
      ])
      expect(messages[1]).toEqual({
        id: "u1-1",
        role: "assistant",
        content: [],
        createdAt: expect.any(String),
        ...ending,
      })
      expect(new Set(messages.map(({ id }) => id)).size).toBe(messages.length)
    }
  )

  // Hermes types the boundary it closes a reply-less turn with, and names the
  // error of one that failed; a turn stopped or lost before any reply gets the
  // same row with no error, which reads as stopped. A setup's own boundary is
  // the guest listener's.
  const PARTIAL_NOTICE =
    "This turn did not complete. Some actions may already have run; verify their effects before resending."
  const boundary = (display_metadata?: unknown) => ({
    ...assistantText("a2", PARTIAL_NOTICE),
    finish_reason: null,
    display_kind: "failed_turn",
    ...(display_metadata === undefined ? {} : { display_metadata }),
  })
  it.each([
    [
      "names its error: failed, with Hermes' words",
      boundary({
        error: "Provider returned 503",
        error_surface: { layer: "provider", code: "upstream_unavailable" },
      }),
      {
        status: {
          type: "incomplete",
          reason: "error",
          error: "Hermes could not complete this turn.\nProvider returned 503",
        },
        turnErrorCode: "HGW_PROVIDER_RUN_FAILED",
      },
    ],
    [
      "names no error after a call it showed, as a stopped or a killed turn's: stopped",
      boundary(),
      { stopReason: StopReason.Cancelled },
    ],
  ])(
    "replays a turn Hermes closed with a typed failed-turn row that %s",
    (_case, row, outcome) => {
      const messages = projectedMessages([
        userRow("u1", "Count slowly"),
        {
          ...assistantToolCall("a1", [
            { toolCallId: "c1", name: "terminal", args: {} },
          ]),
          finish_reason: "tool_calls",
        },
        row,
      ])

      expect(messages.map(({ role }) => role)).toEqual(["user", "assistant"])
      expect(messages[1]).toMatchObject(outcome)
      expect(messages[1]?.content.map((part) => part.type)).toEqual([
        "tool-call",
      ])
      if (!("status" in outcome))
        expect(messages[1]).not.toHaveProperty("status")
    }
  )

  it("keeps a model reply that quotes a failed-turn notice", () => {
    const notice =
      "Your request was not processed. Send it again if you still want me to carry it out."
    const messages = projectedMessages([
      userRow("u1", "What does the notice say?"),
      { ...assistantText("a1", notice), finish_reason: "stop" },
    ])

    expect(messages[1]?.stopReason).toBe(StopReason.EndTurn)
    expect(messages[1]?.content).toEqual([{ type: "text", text: notice }])
  })

  const envelope = JSON.stringify({
    v: 1,
    type: "aos.guest.first-turn",
    instruction: "Interview the guest about fruit.",
  })
  it.each([
    [
      "a gateway setup: its hidden envelope, then a reply of calls and text",
      [
        {
          id: 1,
          role: "user",
          content: envelope,
          display_kind: "hidden",
          platform_message_id: "setup",
        },
        {
          ...assistantToolCall("x", [
            {
              toolCallId: "c1",
              name: "skill_view",
              args: { name: "interview" },
            },
          ]),
          id: 2,
        },
        {
          ...toolRow("c1", "skill_view", "Ask one question at a time."),
          id: 3,
        },
        { id: 4, role: "assistant", content: "Ready.", finish_reason: "stop" },
        {
          id: 5,
          role: "user",
          content: "Hello",
          platform_message_id: "guest",
        },
        {
          id: 6,
          role: "assistant",
          content: "Welcome.",
          finish_reason: "stop",
        },
      ],
      [
        "hermes-admission-setup",
        "hermes-admission-guest",
        "hermes-admission-guest-1",
      ],
      5,
    ],
    [
      "a Session the dashboard planted: its envelope, then a hidden reply",
      [
        { id: 1, role: "user", content: envelope },
        {
          id: 2,
          role: "assistant",
          content: "Understood.",
          display_kind: "hidden",
        },
        { id: 3, role: "user", content: "Hello" },
        {
          id: 4,
          role: "assistant",
          content: "Welcome.",
          finish_reason: "stop",
        },
      ],
      ["hermes-row-1", "hermes-row-3", "hermes-row-3-1"],
      3,
    ],
    [
      "a setup Hermes closed with a failed-turn row: the guest listener's, never a failed turn here",
      [
        { id: 1, role: "user", content: envelope, display_kind: "hidden" },
        {
          id: 2,
          role: "assistant",
          content:
            "Your request was not processed. Send it again if you still want me to carry it out.",
          display_kind: "failed_turn",
          display_metadata: { error: "Provider returned 503" },
        },
        { id: 3, role: "user", content: "Hello" },
        {
          id: 4,
          role: "assistant",
          content: "Welcome.",
          finish_reason: "stop",
        },
      ],
      ["hermes-row-1", "hermes-row-3", "hermes-row-3-1"],
      3,
    ],
  ])(
    "shows %s as the envelope to an operator, the guest's own first message, and its first real answer",
    (_name, rows, ids, guestRow) => {
      const rowIds = new Map<string, number>()
      const messages = projectedMessages(
        rows,
        undefined,
        {},
        { rowIds, invited: true }
      )

      expect(messages.map(({ id }) => id)).toEqual(ids)
      expect(messages[0]?.content).toEqual([{ type: "text", text: envelope }])
      expect(messages[2]?.content).toEqual([{ type: "text", text: "Welcome." }])
      // The guest's first message keeps its own id, which an Edit rewinds at
      // its own live row.
      expect(rowIds.get(ids[1]!)).toBe(guestRow)
      // A guest is shown neither the envelope nor the setup's reply.
      const guest = projectGuestHistory(
        {
          sessionId: "stored",
          messages,
          total: messages.length,
          limit: 200,
          offset: 0,
          nextOffset: messages.length,
        },
        "ref"
      )
      expect(guest.messages.map(({ id }) => id)).toEqual(ids.slice(1))
    }
  )

  // A platform user can send the envelope's text into a conversation an
  // operator continues here: only an invited Session has a setup to hide.
  it.each([
    [false, ["user", "assistant", "assistant"]],
    [true, ["user"]],
  ])(
    "keeps the reply to a message that reads as an envelope unless the Session is invited (invited: %s)",
    (invited, roles) => {
      const messages = projectedMessages(
        [
          { id: 1, role: "user", content: envelope, platform_message_id: "m1" },
          {
            ...assistantToolCall("x", [
              { toolCallId: "c1", name: "read_file", args: {} },
            ]),
            id: 2,
          },
          { ...toolRow("c1", "read_file", "contents"), id: 3 },
          { id: 4, role: "assistant", content: "Done.", finish_reason: "stop" },
        ],
        undefined,
        {},
        { invited }
      )

      expect(messages.map(({ role }) => role)).toEqual(roles)
      expect(messages[0]?.content).toEqual([{ type: "text", text: envelope }])
      if (!invited)
        expect(messages.slice(1).flatMap(({ content }) => content)).toEqual([
          expect.objectContaining({ type: "tool-call", result: "contents" }),
          { type: "text", text: "Done." },
        ])
    }
  )

  it("keeps a user message that is a JSON object as the text that was sent", () => {
    const sent = JSON.stringify({ v: 1, type: "note", body: "Synthetic" })

    const [message] = projectHermesHistory([userRow("u1", sent)])

    expect(message?.content).toEqual([{ type: "text", text: sent }])
  })
})
