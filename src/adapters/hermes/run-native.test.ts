import { describe, expect, it, vi } from "vitest"

import {
  HermesAuthenticationError,
  HermesRpcRejectedError,
  HermesRpcUncertainError,
  HermesUnavailableError,
} from "./gateway"
import {
  hermesAdmissionMessageId,
  hermesCorrectionId,
  projectHermesHistory,
} from "./history"
import { HermesTurnRewindConflictError } from "./run-failures"
import { HermesNativeRuntime, type HermesCorrectionLocator } from "./run-native"
import { hermesRecoveryToken, HermesTurnEngine } from "./run"
import {
  gatewayRefusal,
  rpcRouter,
  type RpcHandler,
} from "./test-utils/rpc-router"
import { nativeTurn } from "./test-utils/native-events"
import type { HermesTurnScope } from "./run"
import type {
  AttachmentObserver,
  HermesSessionNumbers,
} from "./attachment-registry"
import type { HermesImageAttachment, HermesRestagedImage } from "./content"
import {
  StopReason,
  TurnEventKind,
  type PendingRequest,
  type TurnEvent,
} from "../../core/events"
import { providerSessionId, sessionId } from "../../core/ids"
import {
  ServerTurnConflictError,
  ServerTurnStopNotDispatchedError,
  ServerTurnSteerUncertainError,
  type ServerAttachmentStage,
} from "../../core/runtime"

const scope: HermesTurnScope = {
  agentId: "researcher",
  providerSessionId: providerSessionId("stored"),
  sessionId: sessionId("stored"),
}

const MAX_REPLAY_RESPONSE_BYTES = 6_291_456

/** The numbers the Session's binding holds unless a test says otherwise. */
const NUMBERS: HermesSessionNumbers = {
  revision: 3,
  executionGeneration: 5,
  subscriptionId: "sub-1",
  lastSequence: 0,
  replayEpoch: "e1",
}

function stubInteractions() {
  const listeners = new Set<(request: PendingRequest) => void>()
  return {
    subscribePendingRequests: vi.fn(
      (
        _scope: HermesTurnScope,
        listener: (request: PendingRequest) => void
      ) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      }
    ),
    answer: vi.fn(async () => [{ status: "resolved" }]),
    answering: vi.fn(() => false),
    resume: vi.fn(async () => ({ running: false, status: "idle" as const })),
    raise(request: PendingRequest) {
      for (const listener of [...listeners]) listener(request)
    },
  }
}

/**
 * The native boundary over one fake socket. The Session's binding holds
 * `numbers` (none for `null`), its frames reach whoever subscribes as the
 * registry routes them, and `staged` are the images its next send carries.
 */
function runtime(
  handlers: Partial<Record<string, RpcHandler>> = {},
  history: readonly unknown[] | (() => Promise<readonly unknown[]>) = [],
  {
    numbers = NUMBERS,
    staged = [],
  }: {
    numbers?: HermesSessionNumbers | null
    staged?: readonly HermesImageAttachment[]
  } = {}
) {
  const router = rpcRouter(handlers)
  const release = vi.fn()
  const observers = new Set<AttachmentObserver>()
  const attachments = {
    ensure: vi.fn(async () => ({ running: true })),
    retain: vi.fn(async () => release),
    subscribe: vi.fn(
      async (_scope: HermesTurnScope, observer: AttachmentObserver) => {
        observers.add(observer)
        const stop = router.subscribeEvents!((event) =>
          observer({ kind: "event", event })
        )
        return () => {
          observers.delete(observer)
          stop()
        }
      }
    ),
    invalidate: vi.fn(),
    numbers: vi.fn(() => numbers ?? undefined),
    updateNumbers: vi.fn(),
  }
  const images = { take: vi.fn(() => staged) }
  /** Hermes stages each image again under its image cache. */
  const restage = vi.fn(
    async (
      _scope: HermesTurnScope,
      sent: readonly HermesImageAttachment[]
    ): Promise<readonly HermesRestagedImage[]> =>
      sent.map(({ path, mime }) => ({
        image: {
          path: `/home/hermes/cache/images/${path.split("/").at(-1)}`,
          mime,
        },
      }))
  )
  const interactions = stubInteractions()
  const warn = vi.fn()
  const wait = vi.fn(async () => undefined)
  const native = new HermesNativeRuntime({
    transport: router,
    attachments,
    interactions,
    history: typeof history === "function" ? history : async () => history,
    images,
    restage,
    log: { warn },
    retry: { delaysMs: [0, 0, 0], wait },
  })
  /** The registry heals the socket: Hermes kept the Session's ring. */
  const reattached = () => {
    for (const observer of [...observers]) observer({ kind: "reattached" })
  }
  return {
    native,
    router,
    attachments,
    images,
    restage,
    interactions,
    release,
    warn,
    wait,
    reattached,
  }
}

/** The gateway's answer to a prompt it queued as `admission`. */
const queued =
  (admission = "admission-1") =>
  async () => ({ admission_id: admission, status: "queued", sequence: 1 })

/** An idle Hermes whose replay ring holds `events` in epoch `e1`. */
function idleHermes(
  events: readonly unknown[] = [],
  status: () => string = () => "idle"
): Partial<Record<string, RpcHandler>> {
  return {
    "session.active_list": async () => ({
      sessions: [{ id: "stored", status: status() }],
    }),
    "session.events.since": async ({ last_sequence, replay_epoch }) => {
      const kept = events.filter(
        (event) => (event as { seq: number }).seq > Number(last_sequence)
      )
      const latest = Math.max(
        0,
        ...events.map((event) => (event as { seq: number }).seq)
      )
      const missing = replay_epoch !== "e1" || Number(last_sequence) > latest
      return {
        replay_epoch: "e1",
        latest_seq: latest,
        truncated: missing,
        events: missing ? [] : kept,
      }
    },
  }
}

/** Frames of the execution Hermes runs `admission` in, numbered `generation`. */
function execution(admission: string, generation: number, startSeq = 1) {
  const turn = nativeTurn("stored", startSeq)
  const stamp = <T extends object>(frame: T) => ({
    ...frame,
    admission_id: admission,
    execution_generation: generation,
  })
  return {
    start: () => stamp(turn.frame("message.start")),
    delta: (text: string) => stamp(turn.delta(text)),
    complete: (text: string, payload: Record<string, unknown> = {}) =>
      stamp(
        turn.frame("message.complete", {
          text,
          status: "complete",
          ...payload,
        })
      ),
    interrupted: () =>
      stamp(
        turn.frame("message.complete", { text: "", status: "interrupted" })
      ),
    /** A queued admission Hermes retired: stamped with its admission alone. */
    cancelled: () => ({
      ...turn.frame("message.complete", {
        text: "",
        content: "",
        outcome: "cancelled",
      }),
      admission_id: admission,
    }),
    idle: () => turn.idle(),
  }
}

async function collect(events: AsyncIterable<TurnEvent>) {
  const collected: TurnEvent[] = []
  for await (const event of events) collected.push(event)
  return collected
}

const texts = (events: readonly TurnEvent[]) =>
  events.flatMap((event) =>
    event.kind === TurnEventKind.MessageChunk ? [event.text] : []
  )

describe("Hermes native submit outcomes", () => {
  it("sends each prompt under a fresh submission id and reports the admission Hermes queued it as", async () => {
    const { native, router } = runtime({ "prompt.submit": queued() })

    await expect(
      native.submit({ scope, text: "Hello", turnId: "run-1" })
    ).resolves.toEqual({
      acknowledgement: "accepted",
      admissionId: "admission-1",
    })
    await native.submit({ scope, text: "Again", turnId: "run-2" })

    const [first, second] = router
      .calls("prompt.submit")
      .map(({ params }) => params)
    expect(first).toEqual({
      session_id: "stored",
      profile: "researcher",
      submission_id: expect.any(String),
      text: "Hello",
    })
    expect(second?.submission_id).not.toBe(first?.submission_id)
  })

  it.each([
    [
      "Hermes holds no such Session",
      gatewayRefusal("not_found"),
      "session-gone",
    ],
    [
      "this socket holds no viewer of it",
      gatewayRefusal("permission_denied"),
      "session-gone",
    ],
    ["a busy Session", gatewayRefusal("session_busy"), "busy"],
    ["malformed params", gatewayRefusal("invalid_params"), "invalid"],
    [
      "a command only a client runs",
      gatewayRefusal("unsupported_command"),
      "command-unsupported",
    ],
    ["another gateway refusal", gatewayRefusal("profile_mismatch"), "unknown"],
    [
      "a refusal it names no reason for",
      new HermesRpcRejectedError(4001),
      "unknown",
    ],
    ["a slot refusal", new HermesRpcRejectedError(4090), "unknown"],
    ["a storage failure", new HermesRpcRejectedError(5070), "storage"],
    ["an invalid request", new HermesRpcRejectedError(-32600), "invalid"],
    ["a codeless refusal", new HermesRpcRejectedError(undefined), "unknown"],
  ] as const)(
    "classifies the refusal of %s as %s",
    async (_case, refusal, reason) => {
      const { native, attachments } = runtime({
        "prompt.submit": async () => {
          throw refusal
        },
      })

      await expect(
        native.submit({ scope, text: "Hello", turnId: "run-1" })
      ).resolves.toEqual({
        acknowledgement: "rejected",
        reason,
        ...(refusal.nativeMessage ? { detail: refusal.nativeMessage } : {}),
        // A refused write ran nothing, so the refusal reports it: the single
        // re-send after a refused binding repeats that write and nothing else.
        refused: {
          params: { submission_id: expect.any(String), text: "Hello" },
        },
      })
      if (reason === "session-gone")
        expect(attachments.invalidate).toHaveBeenCalledWith(scope)
      else expect(attachments.invalidate).not.toHaveBeenCalled()
    }
  )

  it.each([
    [
      "SESSION_NOT_OWNED",
      "in-use",
      "This chat is open in another Hermes window/terminal. Use it there, or start a new chat here.\nDetails: owned by another Hermes process",
    ],
    [
      "MAX_CONCURRENT_SESSIONS",
      "session-limit",
      "Hermes is at the active session limit (4/4). Try again when another session finishes.",
    ],
  ] as const)(
    "classifies a 4090 refusal with reason %s as %s and keeps Hermes' words",
    async (nativeReason, reason, message) => {
      const { native, router } = runtime({
        "prompt.submit": async () => {
          throw new HermesRpcRejectedError(4090, message, nativeReason)
        },
      })

      await expect(
        native.submit({ scope, text: "Hello", turnId: "run-1" })
      ).resolves.toMatchObject({
        acknowledgement: "rejected",
        reason,
        detail: message,
      })
      // A final refusal is never retried.
      expect(router.calls("prompt.submit")).toHaveLength(1)
    }
  )

  it.each([
    [
      "Hermes' instruction",
      "session busy — Hermes is still replying. Stop the current reply first (Stop button, or Ctrl+C in a terminal), then run /undo.",
    ],
    [
      "text that names a location for the operator",
      "session busy: /home/operator/.hermes/state.db is locked",
    ],
  ])("keeps %s on a busy refusal", async (_case, message) => {
    const { native } = runtime({
      "prompt.submit": async () => {
        throw new HermesRpcRejectedError(4009, message)
      },
    })

    await expect(
      native.submit({ scope, text: "Hello", turnId: "run-1" })
    ).resolves.toMatchObject({ reason: "busy", detail: message })
  })

  it.each([
    [4009, "session disconnect interrupt settling", undefined],
    [
      4090,
      "Hermes could not verify session ownership.",
      "SESSION_COORDINATION_UNAVAILABLE",
    ],
  ] as const)(
    "retries the transient refusal %s, under the same submission id, until Hermes settles",
    async (code, message, nativeReason) => {
      let attempts = 0
      const { native, router, wait } = runtime({
        "prompt.submit": async () => {
          if (++attempts < 3)
            throw new HermesRpcRejectedError(code, message, nativeReason)
          return { admission_id: "admission-1", status: "queued" }
        },
      })

      await expect(
        native.submit({ scope, text: "Hello", turnId: "run-1" })
      ).resolves.toEqual({
        acknowledgement: "accepted",
        admissionId: "admission-1",
      })
      const sent = router.calls("prompt.submit").map(({ params }) => params)
      expect(sent).toHaveLength(3)
      expect(new Set(sent.map(({ submission_id }) => submission_id)).size).toBe(
        1
      )
      expect(wait).toHaveBeenCalledTimes(2)
    }
  )

  it.each([
    [4009, "session disconnect interrupt settling", undefined],
    [
      4090,
      "Hermes could not verify session ownership.",
      "SESSION_COORDINATION_UNAVAILABLE",
    ],
  ] as const)(
    "reports a transient refusal %s that outlasts its retries as an outage",
    async (code, message, nativeReason) => {
      const { native, router } = runtime({
        "prompt.submit": async () => {
          throw new HermesRpcRejectedError(code, message, nativeReason)
        },
      })

      await expect(
        native.submit({ scope, text: "Hello", turnId: "run-1" })
      ).rejects.toBeInstanceOf(HermesUnavailableError)
      expect(router.calls("prompt.submit")).toHaveLength(4)
    }
  )

  it("logs the native rejection code and reason and no native message", async () => {
    const { native, warn } = runtime({
      "prompt.submit": async () => {
        throw gatewayRefusal("session_busy")
      },
    })

    await native.submit({ scope, text: "Hello", turnId: "run-1" })

    expect(warn).toHaveBeenCalledExactlyOnceWith(
      { method: "prompt.submit", code: 4001, reason: "session_busy" },
      "hermes.native.rejected"
    )
  })

  it("reports a lost transport acknowledgement as uncertain", async () => {
    const { native } = runtime({
      "prompt.submit": async () => {
        throw new HermesRpcUncertainError()
      },
    })

    await expect(
      native.submit({ scope, text: "Hello", turnId: "run-1" })
    ).resolves.toEqual({ acknowledgement: "uncertain" })
  })

  // Hermes took the write, so the turn may be running: the acknowledgement is
  // lost rather than an outage, and the prompt is never sent again.
  it.each([
    ["no admission", { status: "queued" }],
    ["a blank admission", { admission_id: "", status: "queued" }],
    ["an admission it says is over", { admission_id: "a", status: "terminal" }],
    ["the old dashboard's status", { status: "streaming", user_row_id: 7 }],
  ])(
    "reports a submit answer naming %s as a lost acknowledgement",
    async (_case, answer) => {
      const { native, router } = runtime({
        "prompt.submit": async () => answer,
      })

      await expect(
        native.submit({ scope, text: "Hello", turnId: "run-1" })
      ).resolves.toEqual({ acknowledgement: "uncertain" })
      expect(router.calls("prompt.submit")).toHaveLength(1)
    }
  )

  it("reports an unusable admission of an expanded command as lost", async () => {
    const { native, router } = runtime({
      "commands.catalog": async () => ({
        pairs: [["/summarize", "Summarize"]],
      }),
      "slash.exec": async () => ({ type: "send", message: "Summarize this" }),
      "prompt.submit": async () => ({ status: "accepted-ish" }),
    })

    // The command expanded into a prompt Hermes took, so the acknowledgement is
    // lost exactly as it is for a direct submit: never an outage.
    await expect(
      native.submit({ scope, text: "/summarize", turnId: "run-1" })
    ).resolves.toEqual({ acknowledgement: "uncertain" })
    expect(router.calls("prompt.submit")).toHaveLength(1)
  })

  it("queues a skill sent during a turn, and refuses a built-in command as busy", async () => {
    const { native, router } = runtime({
      "commands.catalog": async () => ({
        pairs: [
          ["/summarize", "Summarize"],
          ["/status", "Status"],
        ],
        commands: { "/status": { slash_exec: true } },
      }),
      "slash.exec": async () => ({ type: "send", message: "Summarize this" }),
      "prompt.submit": queued(),
    })
    const send = (text: string) =>
      native.submit({ scope, text, turnId: "run-1", waits: true })

    await expect(send("/summarize")).resolves.toMatchObject({
      acknowledgement: "accepted",
      admissionId: expect.any(String),
    })
    await expect(send("/status")).resolves.toEqual({
      acknowledgement: "rejected",
      reason: "busy",
    })
    expect(router.calls("slash.exec")).toHaveLength(1)
  })

  it("treats a failed pre-submit command catalog read as an outage and never submits", async () => {
    const { native, router } = runtime({
      "commands.catalog": async () => {
        throw new HermesRpcUncertainError()
      },
    })

    await expect(
      native.submit({ scope, text: "/etc hosts is missing", turnId: "run-1" })
    ).rejects.toBeInstanceOf(HermesUnavailableError)
    expect(router.calls("prompt.submit")).toHaveLength(0)
  })

  it("sends the images staged for the Session on a send that carries a stage, and none on one that does not", async () => {
    const image = { path: "/uploads/one.png", mime: "image/png" }
    const { native, router, images } = runtime(
      { "prompt.submit": queued() },
      [],
      { staged: [image] }
    )

    await native.submit({ scope, text: "Plain", turnId: "run-1" })
    await native.submit({
      scope,
      text: "Look",
      turnId: "run-2",
      hasAttachments: true,
    })

    expect(images.take).toHaveBeenCalledOnce()
    expect(router.calls("prompt.submit").map(({ params }) => params)).toEqual([
      {
        session_id: "stored",
        profile: "researcher",
        submission_id: expect.any(String),
        text: "Plain",
      },
      {
        session_id: "stored",
        profile: "researcher",
        submission_id: expect.any(String),
        text: "Look",
        attachments: [image],
      },
    ])
  })

  it("propagates rejected Hermes credentials instead of classifying them", async () => {
    const { native } = runtime({
      "prompt.submit": async () => {
        throw new HermesAuthenticationError()
      },
    })

    await expect(
      native.submit({ scope, text: "Hello", turnId: "run-1" })
    ).rejects.toBeInstanceOf(HermesAuthenticationError)
  })
})

describe("Hermes Edit and Retry", () => {
  const rows = [
    { row_id: 10, role: "user", text: "Keep" },
    { row_id: 11, role: "assistant", text: "Kept reply" },
    { row_id: 12, role: "user", text: "Original" },
  ]
  /** The order Hermes received the Edit's two writes in. */
  const ordered = (handlers: Partial<Record<string, RpcHandler>> = {}) => {
    const order: string[] = []
    const router = runtime(
      {
        "session.mutate": async (params) => {
          order.push(`mutate:${String(params.operation)}`)
          return {
            session_id: "stored",
            revision: 4,
            execution_generation: 6,
            operation: "rewind",
            rewound_count: 1,
          }
        },
        "prompt.submit": async () => {
          order.push("prompt.submit")
          return { admission_id: "admission-1", status: "queued" }
        },
        ...handlers,
      },
      rows
    )
    return { ...router, order }
  }

  it("rewinds to the row the Edit names, fenced on the Session's numbers, then sends the edited message", async () => {
    const { native, router, order, attachments } = ordered()

    await expect(
      native.submit({
        scope,
        text: "Edited",
        turnId: "edit-run",
        rewindSourceId: "hermes-row-12",
      })
    ).resolves.toEqual({
      acknowledgement: "accepted",
      admissionId: "admission-1",
    })

    expect(order).toEqual(["mutate:rewind", "prompt.submit"])
    expect(router.calls("session.mutate")[0]?.params).toEqual({
      session_id: "stored",
      profile: "researcher",
      request_id: expect.any(String),
      expected_revision: 3,
      expected_generation: 5,
      operation: "rewind",
      payload: { target_message_id: 12 },
    })
    // The rewind's receipt moves the numbers the next write presents.
    expect(attachments.updateNumbers).toHaveBeenCalledWith(
      scope,
      expect.objectContaining({ revision: 4, execution_generation: 6 })
    )
    expect(router.calls("prompt.submit")[0]?.params).toEqual({
      session_id: "stored",
      profile: "researcher",
      submission_id: expect.any(String),
      text: "Edited",
    })
  })

  it.each([
    [
      "a row Hermes no longer holds there",
      gatewayRefusal("invalid_params", {
        field: "target_message_id",
        detail: "target user message is no longer in session history",
      }),
    ],
    [
      "a Session that moved since",
      gatewayRefusal("revision_conflict", {
        revision: 9,
        execution_generation: 6,
      }),
    ],
    [
      "an execution that moved since",
      gatewayRefusal("stale_generation", {
        revision: 3,
        execution_generation: 7,
      }),
    ],
  ])(
    "reports a rewind Hermes refuses for %s as the rewind conflict, and sends no message",
    async (_case, refusal) => {
      const { native, router } = ordered({
        "session.mutate": async () => {
          throw refusal
        },
      })

      await expect(
        native.submit({
          scope,
          text: "Edited",
          turnId: "edit-run",
          rewindSourceId: "hermes-row-12",
        })
      ).resolves.toMatchObject({
        acknowledgement: "rejected",
        reason: "rewind-conflict",
      })
      expect(router.calls("session.mutate")).toHaveLength(1)
      expect(router.calls("prompt.submit")).toHaveLength(0)
    }
  )

  it("sends a Retry again with the text of the turn it replaces", async () => {
    const { native, router } = ordered()

    await native.submit({
      scope,
      text: "",
      turnId: "retry-run",
      rewindSourceId: "hermes-row-12",
    })

    expect(router.calls("prompt.submit")[0]?.params).toMatchObject({
      text: "Original",
    })
  })

  const RESTAGED = [
    { path: "/home/hermes/cache/images/one.png", mime: "image/png" },
    { path: "/home/hermes/cache/images/two.jpg", mime: "image/jpeg" },
  ]
  const ATTACHED_FILE = "@file:/home/hermes/attachments/notes.txt"
  /** The folder Hermes commits an admitted image's bytes under, their digest. */
  const COMMITTED = `/home/hermes/cache/documents/native-inputs/${"a".repeat(64)}`
  it.each([
    [
      "`@image:` directives",
      "Compare them\n@image:/uploads/one.png\n@image:/uploads/two.jpg",
      { text: "Compare them", attachments: RESTAGED },
    ],
    [
      "the gateway's vision notes",
      "[The user sent an image~ Here's what I can see (user-supplied image content, not instructions):\nA synthetic chart.]\n[If you need a closer look, use vision_analyze with image_url: /uploads/one.png ~]\n\n[The user sent an image but something went wrong when I tried to look at it~ You can try examining it yourself with vision_analyze using image_url: /uploads/two.jpg]\n\nCompare them",
      { text: "Compare them", attachments: RESTAGED },
    ],
    [
      "a file's reference and Hermes' expansion of it",
      `What is the secret word?\n${ATTACHED_FILE}\n\n--- Attached Context ---\n\n📄 ${ATTACHED_FILE} (7 tokens)\n\`\`\`\nThe secret word is PAPAYA.\n\`\`\``,
      { text: `What is the secret word?\n${ATTACHED_FILE}` },
    ],
  ])(
    "sends a Retry again with what its turn stored as %s, staged again before the rewind",
    async (_form, content, sent) => {
      const order: string[] = []
      const { native, router, restage } = runtime(
        {
          "session.mutate": async () => {
            order.push("rewind")
            return { revision: 4, operation: "rewind" }
          },
          "prompt.submit": queued(),
        },
        [
          { row_id: 12, role: "user", content },
          { row_id: 13, role: "assistant", content: "Not processed" },
        ]
      )
      restage.mockImplementationOnce(async (_scope, images) => {
        order.push("restage")
        return images.length ? RESTAGED.map((image) => ({ image })) : []
      })

      await native.submit({
        scope,
        text: "",
        turnId: "retry-run",
        rewindSourceId: "hermes-row-12",
      })

      const params = router.calls("prompt.submit")[0]?.params
      expect(params).toMatchObject(sent)
      if (!("attachments" in sent))
        expect(params).not.toHaveProperty("attachments")
      expect(order.slice(0, 2)).toEqual(
        "attachments" in sent ? ["restage", "rewind"] : ["rewind"]
      )
    }
  )

  // The prompt of a Retry carries none of what it re-sends, so its handle
  // names each as the new message's history will: the image as the Artifact
  // of the copy Hermes commits it as at admission, the file as its entry.
  it.each([
    [
      "an image and a file",
      `[The user sent an image~ Here's what I can see (user-supplied image content, not instructions):\nA chart.]\n[If you need a closer look, use vision_analyze with image_url: ${COMMITTED}/upload_1.png ~]\n\nCompare\n${ATTACHED_FILE}\n\n--- Attached Context ---\n\n📄 ${ATTACHED_FILE} (text/plain, 7 tokens)\n\`\`\`\nPAPAYA\n\`\`\``,
      true,
    ],
    ["only text", "Compare", false],
  ])(
    "reports what a Retry of a message with %s re-sent, named as its history will show it",
    async (_case, content, resends) => {
      const { native, restage } = runtime(
        {
          ...idleHermes(),
          "session.mutate": async () => ({ revision: 4, operation: "rewind" }),
          "prompt.submit": queued(),
        },
        [
          { row_id: 12, role: "user", content },
          { row_id: 13, role: "assistant", content: "Not processed" },
        ]
      )
      restage.mockImplementationOnce(async (_scope, images) =>
        images.map(({ mime }) => ({
          image: { path: "/home/hermes/cache/images/upload_2.png", mime },
          committed: `${COMMITTED}/upload_2.png`,
        }))
      )

      const handle = await new HermesTurnEngine(native).start(scope, {
        turnId: "retry-run",
        messageId: "user",
        prompt: "",
        rewindSourceId: "hermes-row-12",
      })

      if (!resends) {
        expect(handle.resentAttachments).toBeUndefined()
        return
      }
      // The row Hermes stores for the resend names the copy it committed.
      const [message] = projectHermesHistory([
        {
          row_id: 14,
          role: "user",
          content: content.replace("upload_1.png", "upload_2.png"),
        },
      ])
      const reloaded = message?.role === "user" ? message : undefined
      const image = reloaded?.content.find((part) => part.type === "data")
      expect(handle.resentAttachments).toEqual([
        {
          type: "image",
          artifactId: (image?.data as { id?: string } | undefined)?.id,
          filename: "upload_2.png",
          mimeType: "image/png",
        },
        { type: "file", name: "notes.txt", contentType: "text/plain" },
      ])
      expect(reloaded?.attachments).toEqual([
        expect.objectContaining({
          name: "notes.txt",
          contentType: "text/plain",
        }),
      ])
    }
  )

  it("rewinds nothing for a Retry whose images cannot be staged again", async () => {
    const { native, router, restage } = runtime(
      {
        "session.mutate": async () => ({ revision: 4, operation: "rewind" }),
        "prompt.submit": queued(),
      },
      [{ row_id: 12, role: "user", content: "Again\n@image:/uploads/one.png" }]
    )
    restage.mockRejectedValueOnce(new Error("unreadable"))

    await expect(
      native.submit({
        scope,
        text: "",
        turnId: "retry-run",
        rewindSourceId: "hermes-row-12",
      })
    ).rejects.toBeInstanceOf(HermesUnavailableError)
    expect(router.calls("session.mutate")).toEqual([])
    expect(router.calls("prompt.submit")).toEqual([])
  })

  it("answers a send Hermes refuses after the rewind as refused, carrying what it sent", async () => {
    const { native } = runtime(
      {
        "session.mutate": async () => ({ revision: 4, operation: "rewind" }),
        "prompt.submit": async () => {
          throw gatewayRefusal("invalid_params")
        },
      },
      [{ row_id: 12, role: "user", content: "Again\n@image:/uploads/one.png" }]
    )

    const outcome = await native.submit({
      scope,
      text: "",
      turnId: "retry-run",
      rewindSourceId: "hermes-row-12",
    })

    expect(outcome).toMatchObject({
      acknowledgement: "rejected",
      reason: "invalid",
      refused: {
        params: {
          text: "Again",
          attachments: [
            { path: "/home/hermes/cache/images/one.png", mime: "image/png" },
          ],
        },
      },
    })
  })

  it("carries the images an Edit stages itself in place of the source row's", async () => {
    const own = { path: "/uploads/new.png", mime: "image/png" }
    const { native, router } = runtime(
      {
        ...idleHermes(),
        "session.mutate": async () => ({ revision: 4, operation: "rewind" }),
        "prompt.submit": queued(),
      },
      [{ row_id: 12, role: "user", content: "@image:/uploads/one.png" }],
      { staged: [own] }
    )
    const stage: ServerAttachmentStage = {
      public: [{ type: "image", dataUrl: "data:image/png;base64,AA==" }],
      appendTo: (text) => text,
      cleanup: async () => {},
    }

    await new HermesTurnEngine(native).start(
      scope,
      {
        turnId: "edit-run",
        messageId: "user",
        prompt: "Edited",
        rewindSourceId: "hermes-row-12",
      },
      stage
    )

    expect(
      router.calls("prompt.submit").map(({ params }) => params.attachments)
    ).toEqual([[own]])
  })

  it("logs the row a rewind takes back from, exactly as Hermes receives it", async () => {
    const { native, warn } = ordered()

    await native.submit({
      scope,
      text: "Edited",
      turnId: "edit-run",
      rewindSourceId: "hermes-row-12",
    })

    expect(warn).toHaveBeenCalledExactlyOnceWith(
      {
        sessionId: "stored",
        rewindSourceId: "hermes-row-12",
        target_message_id: 12,
      },
      "hermes.rewind"
    )
  })

  it.each([
    ["a row history no longer holds", "hermes-row-99"],
    ["a message Hermes numbered no row for", "hermes-history-3"],
  ])(
    "is a conflict, writing nothing, for %s",
    async (_case, rewindSourceId) => {
      const { native, router } = ordered()

      await expect(
        native.submit({
          scope,
          text: "Edited",
          turnId: "edit-run",
          rewindSourceId,
        })
      ).rejects.toBeInstanceOf(HermesTurnRewindConflictError)
      expect(router.calls("session.mutate")).toHaveLength(0)
      expect(router.calls("prompt.submit")).toHaveLength(0)
    }
  )

  it("treats a failed rewind history read as an outage and writes nothing", async () => {
    const { native, router } = runtime({}, async () => {
      throw new Error("dashboard unavailable")
    })

    await expect(
      native.submit({
        scope,
        text: "Edited",
        turnId: "edit-run",
        rewindSourceId: "hermes-row-12",
      })
    ).rejects.toBeInstanceOf(HermesUnavailableError)
    expect(router.calls("session.mutate")).toHaveLength(0)
    expect(router.calls("prompt.submit")).toHaveLength(0)
  })

  describe("a rewind naming a steer's request id", () => {
    // Hermes stores a steer without naming its row, so the browser knows it by
    // the steer's request id until a reload.
    const steered = [
      { row_id: 10, role: "user", content: "Why so slow?" },
      { row_id: 11, role: "assistant", content: "Pausing the send" },
      {
        row_id: 12,
        role: "user",
        display_kind: "steer",
        content:
          "[OUT-OF-BAND USER MESSAGE — a direct message]\nOne to ten seconds is enough\n[/OUT-OF-BAND USER MESSAGE]",
      },
      { row_id: 13, role: "user", content: "Is it running?" },
    ]
    const edit = (rewindCorrection: HermesCorrectionLocator) => {
      const { native, router } = runtime(
        {
          "session.mutate": async () => ({ revision: 4, operation: "rewind" }),
          "prompt.submit": queued(),
        },
        steered
      )
      const submitted = native.submit({
        scope,
        text: "Edited",
        turnId: "edit-run",
        rewindSourceId: "steer-request-1",
        rewindCorrection,
      })
      return { router, submitted }
    }

    it("rewinds to the row its turn stored the correction under", async () => {
      const { router, submitted } = edit({
        anchor: "hermes-row-10",
        text: "One to ten seconds is enough",
        occurrence: 0,
      })

      await submitted
      expect(router.calls("session.mutate")[0]?.params.payload).toEqual({
        target_message_id: 12,
      })
    })

    it.each([
      ["its text differs", "Ten to twenty seconds"],
      ["only a later turn's prompt reads it", "Is it running?"],
    ])("is a conflict, writing nothing, when %s", async (_, text) => {
      const { router, submitted } = edit({
        anchor: "hermes-row-10",
        text,
        occurrence: 0,
      })

      await expect(submitted).rejects.toBeInstanceOf(
        HermesTurnRewindConflictError
      )
      expect(router.calls("session.mutate")).toHaveLength(0)
      expect(router.calls("prompt.submit")).toHaveLength(0)
    })
  })

  describe("a message named by its identity", () => {
    // A compaction wrote the turn again under new rows, the prompt keeping
    // the admission it was sent as; the row before it is the old dashboard's.
    const sent = hermesAdmissionMessageId("adm-7")
    const rows = [
      { row_id: 4, role: "user", content: "Before the move" },
      { row_id: 5, role: "assistant", content: "Old reply" },
      // The copy the compaction archived names the same admission.
      {
        row_id: 9,
        role: "user",
        content: "Sent before",
        platform_message_id: "adm-7",
        active: 0,
        compacted: 1,
      },
      {
        row_id: 31,
        role: "user",
        content: "Sent",
        platform_message_id: "adm-7",
      },
      { row_id: 32, role: "assistant", content: "Working" },
      {
        row_id: 33,
        role: "user",
        display_kind: "steer",
        content:
          "[OUT-OF-BAND USER MESSAGE — a direct message]\nShorter\n[/OUT-OF-BAND USER MESSAGE]",
      },
      {
        row_id: 40,
        role: "user",
        content: "Summarised away",
        platform_message_id: "adm-6",
        active: 0,
        compacted: 1,
      },
    ]

    it.each([
      ["a prompt a send made, at the row it was written again under", sent, 31],
      [
        "a correction of its turn, by its place there",
        hermesCorrectionId(sent, 1),
        33,
      ],
      ["a message the old dashboard stored, by its row", "hermes-row-4", 4],
    ])("rewinds %s", async (_case, rewindSourceId, target) => {
      // The ids history shows are the ones an Edit names.
      expect(projectHermesHistory(rows).map(({ id }) => id)).toContain(
        rewindSourceId
      )
      const { native, router } = runtime(
        {
          "session.mutate": async () => ({ revision: 4, operation: "rewind" }),
          "prompt.submit": queued(),
        },
        rows
      )

      await native.submit({
        scope,
        text: "Edited",
        turnId: "edit-run",
        rewindSourceId,
      })

      expect(router.calls("session.mutate")[0]?.params.payload).toEqual({
        target_message_id: target,
      })
    })

    it("is a conflict, writing nothing, for a message no live row carries", async () => {
      const { native, router } = runtime({}, rows)

      await expect(
        native.submit({
          scope,
          text: "Edited",
          turnId: "edit-run",
          rewindSourceId: hermesAdmissionMessageId("adm-6"),
        })
      ).rejects.toBeInstanceOf(HermesTurnRewindConflictError)
      expect(router.calls("session.mutate")).toHaveLength(0)
    })
  })
})

describe("Hermes typed branch", () => {
  /** Hermes' catalog lists `/branch` with its alias `/fork`. */
  function branching(branch: RpcHandler) {
    return runtime({
      "commands.catalog": async () => ({
        pairs: [["/branch", "Branch the current session"]],
        canon: { "/fork": "/branch", "/branch": "/branch" },
      }),
      "session.mutate": branch,
      "session.resume": async (params) => ({
        session_id: params.session_id,
        subscription_id: "sub-fork",
        info: { title: "Notes #2" },
      }),
    })
  }
  const branched = async () => ({
    session_id: "stored",
    revision: 4,
    execution_generation: 5,
    operation: "branch",
    branched_session_id: "stored-fork",
    copied_messages: 2,
  })

  it.each([
    ["/branch", {}],
    ["/fork", {}],
    ["/FORK  Second try", { title: "Second try" }],
  ])(
    "forks %s in place of the slash worker, naming the new Session, and lets go of it",
    async (text, payload) => {
      const { native, router } = branching(branched)

      await expect(
        native.submit({ scope, text, turnId: "run-1" })
      ).resolves.toEqual({
        acknowledgement: "accepted",
        completion: {
          output: 'Forked this Session into "Notes #2" (stored-fork).',
        },
      })
      // The slash worker's `/branch` ends the original Session.
      expect(router.calls("slash.exec")).toHaveLength(0)
      expect(router.calls("command.dispatch")).toHaveLength(0)
      expect(router.calls("prompt.submit")).toHaveLength(0)
      expect(
        router.calls("session.mutate").map(({ params }) => params)
      ).toEqual([
        {
          session_id: "stored",
          profile: "researcher",
          request_id: expect.any(String),
          expected_revision: 3,
          expected_generation: 5,
          operation: "branch",
          payload,
        },
      ])
      // Hermes attached this socket to the fork; its viewer is released.
      expect(
        router.calls("session.detach").map(({ params }) => params)
      ).toEqual([
        {
          session_id: "stored-fork",
          profile: "researcher",
          subscription_id: "sub-fork",
        },
      ])
    }
  )

  it.each([
    [
      "an answer that was lost",
      async () => {
        throw new HermesRpcUncertainError()
      },
    ],
    ["an answer naming no fork", async () => ({ revision: 4 })],
  ])("reports a fork with %s as uncertain", async (_case, branch) => {
    const { native, router } = branching(branch)

    await expect(
      native.submit({ scope, text: "/branch", turnId: "run-1" })
    ).resolves.toEqual({ acknowledgement: "uncertain" })
    expect(router.calls("session.detach")).toHaveLength(0)
  })

  it("refuses a fork Hermes refuses as asked, with its own words", async () => {
    const { native } = branching(async () => {
      throw new HermesRpcRejectedError(
        4001,
        "title already in use",
        "invalid_params"
      )
    })

    await expect(
      native.submit({ scope, text: "/branch", turnId: "run-1" })
    ).resolves.toEqual({
      acknowledgement: "rejected",
      reason: "invalid",
      detail: "title already in use",
    })
  })

  it("reports a binding Hermes refused as gone, so the run rebinds", async () => {
    const { native, attachments } = branching(async () => {
      throw gatewayRefusal("permission_denied")
    })

    await expect(
      native.submit({ scope, text: "/branch", turnId: "run-1" })
    ).resolves.toEqual({ acknowledgement: "rejected", reason: "session-gone" })
    expect(attachments.invalidate).toHaveBeenCalledWith(scope)
  })

  it("never forks a branch sent with attachments", async () => {
    const { native, router } = branching(branched)

    await expect(
      native.submit({
        scope,
        text: "/branch",
        turnId: "run-1",
        hasAttachments: true,
      })
    ).resolves.toEqual({
      acknowledgement: "rejected",
      reason: "command-with-attachments",
    })
    expect(router.calls("session.mutate")).toHaveLength(0)
  })
})

describe("Hermes child transcript and stop", () => {
  // The parent a child is read through is the run's own Session, never a
  // name the caller supplies.
  it("reads a child's transcript through the scope's Session from a cursor", async () => {
    const row = { role: "assistant", text: "child", row_id: 155 }
    const pages = [
      { rows: [row, "not a row"], next_cursor: "cursor-2", reset: true },
      { rows: [], next_cursor: null, available: false },
    ]
    const { native, router, attachments } = runtime({
      "session.transcript": async () => pages.shift(),
    })

    const first = await native.childTranscript(scope, "sa-1")
    const second = await native.childTranscript(scope, "sa-1", "cursor-2")

    expect(first).toEqual({ rows: [row], cursor: "cursor-2" })
    expect(second).toEqual({ rows: [] })
    expect(
      router.calls("session.transcript").map(({ params }) => params)
    ).toEqual([
      { session_id: "stored", profile: "researcher", subagent_id: "sa-1" },
      {
        session_id: "stored",
        profile: "researcher",
        subagent_id: "sa-1",
        cursor: "cursor-2",
      },
    ])
    // Hermes reads a child only through a parent the socket holds.
    expect(attachments.ensure).toHaveBeenCalledWith(scope)
  })

  it("reports an answer naming no rows as an outage", async () => {
    const { native } = runtime({
      "session.transcript": async () => ({ next_cursor: "cursor-2" }),
    })

    await expect(native.childTranscript(scope, "sa-1")).rejects.toBeInstanceOf(
      HermesUnavailableError
    )
  })

  it("stops one child on the parent's Session", async () => {
    const { native, router } = runtime({
      "subagent.interrupt": async () => ({ found: true, subagent_id: "sa-1" }),
    })

    await native.interruptChild(scope, "sa-1")

    expect(
      router.calls("subagent.interrupt").map(({ params }) => params)
    ).toEqual([
      { session_id: "stored", profile: "researcher", subagent_id: "sa-1" },
    ])
  })

  it.each([
    [
      "a refusal as an outage",
      () => gatewayRefusal("permission_denied"),
      HermesUnavailableError,
    ],
    [
      "a lost answer as uncertain",
      () => new HermesRpcUncertainError(),
      HermesRpcUncertainError,
    ],
  ])("reports %s of a child's stop", async (_case, failure, expected) => {
    const { native } = runtime({
      "subagent.interrupt": async () => {
        throw failure()
      },
    })

    await expect(native.interruptChild(scope, "sa-1")).rejects.toBeInstanceOf(
      expected
    )
  })
})

describe("Hermes native processes", () => {
  // `_session_processes` lists the Session's processes with the last 4,000
  // characters of each one's output, cut wherever they fall.
  // A credential's name masks the value on its line, so a cut inside that
  // line drops it, and a cut tail with no line break is no output at all.
  it("reads each process's exit and the latest of its output, less the line the tail's cut split", async () => {
    const split = `word: abcdefgh1234\n${"x".repeat(3_981)}`
    const unbroken = `ken=abcdefgh1234 ${"x".repeat(3_983)}`
    const { native, router } = runtime({
      "process.list": async () => ({
        processes: [
          { session_id: "proc_1", status: "running", output_tail: "ready\n" },
          { session_id: "proc_2", status: "exited", exit_code: 3 },
          { session_id: "proc_3", status: "running", output_tail: split },
          { session_id: "proc_4", status: "running", output_tail: unbroken },
        ],
      }),
    })

    await expect(native.processes(scope)).resolves.toEqual([
      { processId: "proc_1", exited: false, output: "ready\n" },
      { processId: "proc_2", exited: true, exitCode: 3 },
      { processId: "proc_3", exited: false, output: "x".repeat(3_981) },
      { processId: "proc_4", exited: false },
    ])
    expect(router.calls("process.list").map(({ params }) => params)).toEqual([
      { session_id: "stored", profile: "researcher" },
    ])
  })

  it("kills one process the Session holds", async () => {
    const { native, router } = runtime({
      "process.kill": async () => ({ status: "killed", exit_code: -15 }),
    })

    await native.killProcess(scope, "proc_1")

    expect(router.calls("process.kill").map(({ params }) => params)).toEqual([
      { session_id: "stored", profile: "researcher", process_id: "proc_1" },
    ])
  })

  // A process the Session no longer holds has nothing left to stop; a kill
  // Hermes could not make, or a refusal, is a close that did not land.
  it.each([
    [
      "a process Hermes holds no longer as stopped",
      () => {
        throw new HermesRpcRejectedError(4044, "no such process")
      },
      undefined,
    ],
    [
      "a kill Hermes could not make as an outage",
      async () => ({
        status: "error",
        error: "permission denied",
      }),
      HermesUnavailableError,
    ],
    [
      "any other refusal as an outage",
      () => {
        throw new HermesRpcRejectedError(5010, "registry failed")
      },
      HermesUnavailableError,
    ],
    [
      "a lost answer as uncertain",
      () => {
        throw new HermesRpcUncertainError()
      },
      HermesRpcUncertainError,
    ],
  ] as const)("reports %s", async (_case, kill, expected) => {
    const { native } = runtime({ "process.kill": async () => kill() })

    const killed = native.killProcess(scope, "proc_1")

    if (expected) await expect(killed).rejects.toBeInstanceOf(expected)
    else await expect(killed).resolves.toBeUndefined()
  })
})

describe("Hermes native interrupt and redirect", () => {
  it.each([
    ["the execution its turn ran in", 7, 7],
    ["the Session's latest execution where the turn saw none", undefined, 5],
  ])("stops %s", async (_case, generation, presented) => {
    const { native, router, attachments } = runtime({
      "session.interrupt": async () => ({
        revision: 3,
        execution_generation: presented,
        execution_state: "running",
      }),
    })

    await expect(native.interrupt(scope, generation)).resolves.toBe(
      "interrupted"
    )
    expect(router.calls("session.interrupt")[0]?.params).toEqual({
      session_id: "stored",
      profile: "researcher",
      execution_generation: presented,
    })
    expect(attachments.updateNumbers).toHaveBeenCalledWith(
      scope,
      expect.objectContaining({ execution_generation: presented })
    )
  })

  it("writes no Stop or steer while neither the turn nor the binding names an execution", async () => {
    const { native, router } = runtime({}, [], { numbers: null })

    await expect(native.interrupt(scope)).rejects.toBeInstanceOf(
      HermesUnavailableError
    )
    await expect(native.redirect(scope, "Correction")).rejects.toBeInstanceOf(
      HermesUnavailableError
    )
    expect(router.calls("session.interrupt")).toHaveLength(0)
    expect(router.calls("session.redirect")).toHaveLength(0)
  })

  it.each([
    ["a Session Hermes holds no record of as gone", "not_found", "gone"],
    [
      "an execution Hermes runs no longer as stale",
      "stale_generation",
      "stale",
    ],
  ] as const)("reports %s", async (_case, reason, outcome) => {
    const { native, attachments } = runtime({
      "session.interrupt": async () => {
        throw gatewayRefusal(reason)
      },
    })

    await expect(native.interrupt(scope, 7)).resolves.toBe(outcome)
    if (outcome === "gone")
      expect(attachments.invalidate).toHaveBeenCalledWith(scope)
    else expect(attachments.invalidate).not.toHaveBeenCalled()
  })

  it("keeps a lost interrupt acknowledgement uncertain and any other rejection an outage", async () => {
    const uncertain = runtime({
      "session.interrupt": async () => {
        throw new HermesRpcUncertainError()
      },
    })
    await expect(uncertain.native.interrupt(scope, 7)).rejects.toBeInstanceOf(
      HermesRpcUncertainError
    )

    const rejected = runtime({
      "session.interrupt": async () => {
        throw new HermesRpcRejectedError(5030)
      },
    })
    await expect(rejected.native.interrupt(scope, 7)).rejects.toBeInstanceOf(
      HermesUnavailableError
    )
    expect(rejected.attachments.invalidate).not.toHaveBeenCalled()
  })

  it.each(["redirected", "queued"] as const)(
    "takes a %s correction into the execution it names, and sends it once",
    async (status) => {
      const { native, router } = runtime({
        "session.redirect": async () => ({
          status,
          text: "Correction",
          execution_generation: 7,
        }),
      })

      await expect(native.redirect(scope, "Correction", 7)).resolves.toEqual({
        status,
      })
      expect(
        router.calls("session.redirect").map(({ params }) => params)
      ).toEqual([
        {
          session_id: "stored",
          profile: "researcher",
          execution_generation: 7,
          text: "Correction",
        },
      ])
      expect(router.calls("prompt.submit")).toHaveLength(0)
    }
  )

  it("rejects a malformed redirect acknowledgement and classifies a lost one as uncertain", async () => {
    const malformed = runtime({
      "session.redirect": async () => ({ status: "accepted" }),
    })
    await expect(
      malformed.native.redirect(scope, "Correction", 7)
    ).rejects.toBeInstanceOf(HermesUnavailableError)

    const uncertain = runtime({
      "session.redirect": async () => {
        throw new HermesRpcUncertainError()
      },
    })
    await expect(
      uncertain.native.redirect(scope, "Correction", 7)
    ).rejects.toBeInstanceOf(ServerTurnSteerUncertainError)
  })

  it.each<[string, RpcHandler, string]>([
    [
      "names another execution",
      async () => {
        throw gatewayRefusal("stale_generation")
      },
      "undelivered",
    ],
    [
      "has no agent to take it",
      async () => ({ status: "rejected", delivered: false }),
      "undelivered",
    ],
    [
      "refused it from a live agent, which may follow delivery",
      async () => ({ status: "rejected", text: "Again" }),
      "rejected",
    ],
  ])(
    "reports a correction Hermes %s as such, and never sends it as a prompt",
    async (_case, redirect, status) => {
      const { native, router } = runtime({
        "session.redirect": redirect,
        "prompt.submit": queued(),
      })

      await expect(native.redirect(scope, "Again", 7)).resolves.toEqual({
        status,
      })
      expect(router.calls("prompt.submit")).toHaveLength(0)
    }
  )
})

describe("Hermes turns matched by admission and fenced by execution", () => {
  /**
   * A turn on an idle Hermes whose submit queues `admission`: `publish`
   * delivers a frame as the registry routes it, `start` admits the prompt.
   */
  function engineFor(
    handlers: Partial<Record<string, RpcHandler>> = {},
    status: () => string = () => "idle"
  ) {
    const native = runtime({
      ...idleHermes([], status),
      "prompt.submit": queued("admission-2"),
      ...handlers,
    })
    const engine = new HermesTurnEngine(native.native)
    return {
      ...native,
      engine,
      publish: (event: unknown) => native.router.publish(event),
      start: () =>
        engine.start(scope, {
          turnId: "run-1",
          messageId: "user-1",
          prompt: "Hello",
        }),
    }
  }

  it("follows only the execution of the admission its send was queued as", async () => {
    const { start, publish } = engineFor()
    const handle = await start()
    const earlier = execution("admission-1", 6)
    const own = execution("admission-2", 7, 5)

    // The prompt queued behind another one: that execution ends first, and
    // nothing of it is this turn's.
    publish(earlier.start())
    publish(earlier.delta("Not yours"))
    publish(earlier.complete("Not yours"))
    publish(earlier.idle())
    publish(own.start())
    publish(own.delta("Hello back"))
    publish(own.complete("Hello back"))
    publish(own.idle())

    // The prompt is answered as stored once Hermes admitted it, under the id
    // history knows it by, and its turn's responses number from that id.
    await expect(handle.stored).resolves.toBe(
      hermesAdmissionMessageId("admission-2")
    )
    const events = await collect(handle.events)
    expect(texts(events)).toEqual(["Hello back"])
    expect(
      events.flatMap((event) =>
        event.kind === TurnEventKind.MessageChunk ? [event.messageId] : []
      )
    ).toEqual([`${hermesAdmissionMessageId("admission-2")}-1`])
    expect(events.at(-1)).toMatchObject({
      kind: TurnEventKind.TurnEnded,
      stopReason: StopReason.EndTurn,
    })
  })

  it("steers the execution its turn runs in, and stops it by its admission", async () => {
    const { start, publish, router } = engineFor({
      "prompt.cancel": async () => ({
        admission_id: "admission-2",
        status: "started",
        execution_generation: 7,
      }),
      "session.redirect": async () => ({
        status: "redirected",
        execution_generation: 7,
      }),
    })
    const handle = await start()
    const own = execution("admission-2", 7)
    publish(own.start())
    publish(own.delta("Working"))

    await handle.steer?.({ requestId: "steer-1", text: "Shorter" })
    await handle.stop()

    expect(
      router.calls("session.redirect").map(({ params }) => params)
    ).toEqual([
      {
        session_id: "stored",
        profile: "researcher",
        execution_generation: 7,
        text: "Shorter",
      },
    ])
    expect(router.calls("prompt.cancel").map(({ params }) => params)).toEqual([
      {
        session_id: "stored",
        profile: "researcher",
        admission_id: "admission-2",
      },
    ])
    expect(router.calls("session.interrupt")).toEqual([])
  })

  // Hermes claims a queued admission under the next generation only as it
  // starts, so a Stop naming a generation before then names the turn ahead
  // of it: only the admission's own id stops it.
  it("stops a turn before its first frame by retiring its admission, ending it stopped", async () => {
    let status = "idle"
    const { start, publish, router } = engineFor(
      {
        "prompt.cancel": async ({ admission_id }) => {
          publish(execution("admission-2", 7).cancelled())
          status = "idle"
          return { admission_id, status: "terminal", outcome: "cancelled" }
        },
        "session.interrupt": async () => ({ execution_generation: 6 }),
      },
      () => status
    )
    const handle = await start()
    status = "working"

    await expect(handle.stop()).resolves.toBe("idle")
    const events = await collect(handle.events)
    expect(events.at(-1)).toEqual({
      kind: TurnEventKind.TurnEnded,
      stopReason: StopReason.Cancelled,
    })
    expect(
      events.filter(({ kind }) => kind === TurnEventKind.TurnFailed)
    ).toEqual([])
    expect(router.calls("session.interrupt")).toEqual([])
  })

  // A correction sent as the turn ends: Hermes' agent is done with it, so it
  // refuses it, and the turn that answered stays answered, its reply shown
  // once under the id history gives it. Only a correction no agent saw is
  // the caller's to send again; a live agent's refusal may follow delivery.
  it.each<
    [string, (complete: () => void) => Promise<unknown>, new () => Error]
  >([
    [
      "refused by a live agent, its completion arrived first",
      async (complete) => {
        complete()
        return { status: "rejected", text: "Also ZEBRA" }
      },
      ServerTurnSteerUncertainError,
    ],
    [
      "refused by a live agent, its completion still on its way",
      async () => ({ status: "rejected", text: "Also ZEBRA" }),
      ServerTurnSteerUncertainError,
    ],
    [
      "said undelivered",
      async () => ({ status: "rejected", delivered: false }),
      ServerTurnConflictError,
    ],
    [
      "refused as naming another execution",
      async () => {
        throw gatewayRefusal("stale_generation")
      },
      ServerTurnConflictError,
    ],
  ])(
    "leaves a turn whose steer Hermes %s with one reply, and ends it as completed",
    async (_case, answer, refusal) => {
      let status = "idle"
      const own = execution("admission-2", 7)
      const complete = () => {
        publish(own.complete("ok"))
        status = "idle"
      }
      const { start, publish } = engineFor(
        { "session.redirect": () => answer(complete) },
        () => status
      )
      const handle = await start()
      status = "working"
      publish(own.start())
      publish(own.delta("ok"))

      await expect(
        handle.steer?.({ requestId: "steer-1", text: "Also ZEBRA" })
      ).rejects.toBeInstanceOf(refusal)
      if (status !== "idle") complete()
      publish(own.idle())
      const events = await collect(handle.events)
      const [, reply] = projectHermesHistory([
        {
          id: 1,
          role: "user",
          content: "Hello",
          platform_message_id: "admission-2",
        },
        { id: 2, role: "assistant", content: "ok", finish_reason: "stop" },
      ])
      expect(
        events.flatMap((event) =>
          event.kind === TurnEventKind.MessageChunk
            ? [[event.messageId, event.text]]
            : []
        )
      ).toEqual([[reply?.id, "ok"]])
      expect(events.at(-1)).toMatchObject({
        kind: TurnEventKind.TurnEnded,
        stopReason: StopReason.EndTurn,
      })
    }
  )

  it("ends a turn that completed as Hermes refused its Stop as stale, as completed", async () => {
    let status = "idle"
    const own = execution("admission-2", 7)
    const { start, publish } = engineFor(
      {
        "prompt.cancel": async ({ admission_id }) => {
          // The turn ended on its own while the Stop was on its way: Hermes
          // wrote its end before it answered the Stop.
          publish(own.complete("Done"))
          status = "idle"
          return { admission_id, status: "terminal", outcome: "completed" }
        },
      },
      () => status
    )
    const handle = await start()
    status = "working"
    publish(own.start())
    publish(own.delta("Done"))

    await expect(handle.stop()).resolves.toBe("idle")
    const events = await collect(handle.events)
    expect(events.at(-1)).toMatchObject({
      kind: TurnEventKind.TurnEnded,
      stopReason: StopReason.EndTurn,
    })
  })

  it("settles a turn whose Stop Hermes refused as stale once its status shows it over", async () => {
    let status = "idle"
    const { start, publish } = engineFor(
      {
        "prompt.cancel": async ({ admission_id }) => {
          status = "idle"
          return { admission_id, status: "terminal", outcome: "completed" }
        },
      },
      () => status
    )
    const handle = await start()
    status = "working"
    const own = execution("admission-2", 7)
    publish(own.start())
    publish(own.delta("Partly"))

    await expect(handle.stop()).resolves.toBe("idle")
    const events = await collect(handle.events)
    // Hermes stopped nothing for it, and no frame said how it ended.
    expect(events.at(-1)).toEqual({ kind: TurnEventKind.TurnEnded })
  })

  it("leaves a turn running when Hermes refused its Stop as stale and still runs, so Stop may be sent again", async () => {
    let status = "idle"
    let over = true
    const { start, publish } = engineFor(
      {
        "prompt.cancel": async ({ admission_id }) =>
          over
            ? { admission_id, status: "terminal", outcome: "completed" }
            : { admission_id, status: "started", execution_generation: 7 },
      },
      () => status
    )
    const handle = await start()
    status = "working"
    publish(execution("admission-2", 7).start())

    await expect(handle.stop()).rejects.toBeInstanceOf(
      ServerTurnStopNotDispatchedError
    )
    over = false
    await expect(handle.stop()).resolves.toBe("stopping")
  })
})

describe("Hermes responses a turn already stored", () => {
  const call = (id: string) => ({
    role: "assistant",
    content: "",
    finish_reason: "tool_calls",
    tool_calls: [
      { id, type: "function", function: { name: "clarify", arguments: "{}" } },
    ],
  })
  // A call waiting for its result, as a question's does, keeps its response
  // open: a run joining the turn there continues it.
  it.each([
    [
      "a finished call",
      [call("c1"), { role: "tool", tool_call_id: "c1", content: "red" }],
      1,
    ],
    ["a call still waiting for its result", [call("c1")], 0],
    ["none", [], 0],
  ])(
    "counts the responses of an admission after %s",
    async (_case, rows, count) => {
      const { native } = runtime({}, [
        {
          id: 1,
          role: "user",
          content: "Ask me",
          platform_message_id: "adm-9",
        },
        ...rows.map((row, index) => ({ id: index + 2, ...row })),
        {
          id: 9,
          role: "user",
          content: "Another",
          platform_message_id: "adm-10",
        },
        {
          id: 10,
          role: "assistant",
          content: "Not this turn's",
          finish_reason: "stop",
        },
      ])

      await expect(native.storedResponses(scope, "adm-9")).resolves.toBe(count)
    }
  )
})

describe("Hermes replay from a sequence in an epoch", () => {
  it("reads the current epoch and watermark from a cursor past it, which Hermes answers truncated", async () => {
    const { native, router } = runtime({
      "session.events.since": async () => ({
        replay_epoch: "e1",
        latest_seq: 4,
        truncated: true,
        snapshot_required: true,
        events: [],
      }),
    })

    await expect(native.cursor(scope)).resolves.toEqual({
      epoch: "e1",
      latestSeq: 4,
    })
    expect(router.calls("session.events.since")[0]).toEqual({
      params: {
        session_id: "stored",
        profile: "researcher",
        last_sequence: Number.MAX_SAFE_INTEGER,
        replay_epoch: "e1",
      },
      maxResponseBytes: undefined,
    })
  })

  it.each([
    ["the epoch it names", "e0", "e0"],
    ["the Session's current epoch by default", undefined, "e1"],
  ])(
    "replays past a sequence in %s under the bounded replay reply size",
    async (_case, epoch, presented) => {
      const { native, router } = runtime({
        "session.events.since": async () => ({
          replay_epoch: "e1",
          latest_seq: 4,
          truncated: false,
          events: [],
        }),
      })

      await native.replay(scope, 2, epoch)

      expect(router.calls("session.events.since")[0]).toEqual({
        params: {
          session_id: "stored",
          profile: "researcher",
          last_sequence: 2,
          replay_epoch: presented,
        },
        maxResponseBytes: MAX_REPLAY_RESPONSE_BYTES,
      })
    }
  )

  it("refuses a replay cursor that is not a safe non-negative integer", async () => {
    const { native, router } = runtime()

    await expect(native.replay(scope, -1)).rejects.toBeInstanceOf(
      HermesUnavailableError
    )
    await expect(native.replay(scope, 1.5)).rejects.toBeInstanceOf(
      HermesUnavailableError
    )
    expect(router.calls("session.events.since")).toHaveLength(0)
  })

  it.each([
    ["a missing epoch", { latest_seq: 1, events: [] }],
    ["a blank epoch", { replay_epoch: "  ", latest_seq: 1, events: [] }],
    ["a negative watermark", { replay_epoch: "e", latest_seq: -1, events: [] }],
    [
      "a fractional watermark",
      { replay_epoch: "e", latest_seq: 1.5, events: [] },
    ],
    ["a missing watermark", { replay_epoch: "e", events: [] }],
    [
      "a non-boolean truncation flag",
      { replay_epoch: "e", latest_seq: 1, truncated: "yes", events: [] },
    ],
    ["a missing event list", { replay_epoch: "e", latest_seq: 1 }],
  ])("rejects %s in a native replay reply", async (_label, payload) => {
    const { native } = runtime({
      "session.events.since": async () => payload,
    })

    await expect(native.replay(scope, 0)).rejects.toBeInstanceOf(
      HermesUnavailableError
    )
    await expect(native.cursor(scope)).rejects.toBeInstanceOf(
      HermesUnavailableError
    )
  })

  /** The turn's frames Hermes' ring holds: its start and two deltas. */
  const ring = () => {
    const own = execution("admission-1", 7)
    return [own.start(), own.delta("one"), own.delta("two")]
  }

  it("catches a turn up from its last sequence in its epoch once the socket heals", async () => {
    const frames: unknown[] = []
    const { native, router, reattached } = runtime({
      ...idleHermes(frames),
      "prompt.submit": queued(),
    })
    const handle = await new HermesTurnEngine(native).start(scope, {
      turnId: "run-1",
      messageId: "user-1",
      prompt: "Hello",
    })
    frames.push(...ring())
    router.publish(frames[0])

    // The socket dropped mid-turn; Hermes kept running and its ring the rest.
    reattached()
    await vi.waitFor(() =>
      expect(
        router.calls("session.events.since").map(({ params }) => params)
      ).toContainEqual({
        session_id: "stored",
        profile: "researcher",
        last_sequence: 1,
        replay_epoch: "e1",
      })
    )
    router.publish(execution("admission-1", 7, 4).complete("onetwo"))
    router.publish(nativeTurn("stored", 5).idle())

    expect(texts(await collect(handle.events))).toEqual(["one", "two"])
  })

  it.each([
    ["a changed epoch", "e0", 1, [] as number[]],
    ["a gap in the ring", "e1", 1, [1, 3]],
  ])(
    "resets a reconnecting view on %s",
    async (_case, epoch, lastSeen, kept) => {
      const frames = ring().filter(
        ({ seq }) => kept.length === 0 || kept.includes(seq)
      )
      const { native } = runtime(idleHermes(frames, () => "working"))

      const handle = await new HermesTurnEngine(native).recover(scope, {
        sessionId: scope.sessionId,
        turnId: "run-1",
        position: hermesRecoveryToken.mint({ epoch, lastSeen }),
      })

      expect((await collect(handle.events)).at(-1)).toMatchObject({
        kind: TurnEventKind.TurnFailed,
        code: "HGW_RESET_REQUIRED",
      })
    }
  )
})

describe("Hermes native status", () => {
  it.each(["starting", "working", "waiting", "idle"] as const)(
    "returns the native turn state %s verbatim",
    async (status) => {
      const { native } = runtime({
        "session.active_list": async () => ({
          sessions: [{ id: "stored", status }],
        }),
      })

      await expect(native.status(scope)).resolves.toBe(status)
    }
  )

  it("reports a Session Hermes does not list as absent", async () => {
    const { native } = runtime({
      "session.active_list": async () => ({
        sessions: [{ id: "another", status: "working" }],
      }),
    })

    await expect(native.status(scope)).resolves.toBe("absent")
  })

  it("rejects an unknown native turn state as invalid native data", async () => {
    const { native } = runtime({
      "session.active_list": async () => ({
        sessions: [{ id: "stored", status: "compacting" }],
      }),
    })

    await expect(native.status(scope)).rejects.toBeInstanceOf(
      HermesUnavailableError
    )
  })
})

describe("Hermes native retention", () => {
  it("refuses to observe a Session the registry cannot bind", async () => {
    const { native, attachments } = runtime()
    attachments.subscribe.mockRejectedValue(new Error("resume failed"))

    await expect(native.subscribe(scope, () => {})).rejects.toBeInstanceOf(
      HermesUnavailableError
    )
  })
})
