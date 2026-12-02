import { expect, it, vi } from "vitest"
import { TurnEventKind } from "../../core/events"
import { providerSessionId, sessionId } from "../../core/ids"
import type { ServerAttachmentStage, SessionScope } from "../../core/runtime"
import { HermesServerAdapter } from "./adapter"
import { nativeSlashCommands } from "./slash-commands"
import { HermesNativeRuntime } from "./run-native"
import {
  HermesRpcRejectedError,
  HermesUnavailableError,
  type HermesRpcTransport,
} from "./gateway"
import { rpcRouter } from "./test-utils/rpc-router"

const scope: SessionScope = {
  agentId: "writer",
  providerSessionId: providerSessionId("stored"),
  sessionId: sessionId("stored"),
}

/**
 * The native run boundary over one transport: command routing is a submit-time
 * decision, so these cases drive it exactly as `run.ts` does.
 */
function nativeFor(request: HermesRpcTransport["request"]) {
  return new HermesNativeRuntime({
    transport: { request },
    attachments: {
      ensure: async () => ({ liveSessionId: "live", running: false }),
      retain: async () => () => {},
      subscribeLive: async () => () => {},
      invalidate: () => {},
    },
    interactions: {
      subscribePendingRequests: () => () => undefined,
      answer: async () => [{ status: "resolved" }],
      answering: () => false,
      resume: async () => ({ running: false, status: "idle" }),
    },
    history: async () => [],
  })
}

it("projects native slash catalog names in order without duplicate or malformed entries", async () => {
  const router = rpcRouter({
    "session.resume": async () => ({ session_id: "live", running: false }),
    "commands.catalog": async () => ({
      pairs: [
        ["/help", "Help"],
        ["/skill", "Skill"],
        ["/help", "Duplicate"],
        ["/bad name", "Invalid"],
      ],
    }),
  })
  const adapter = new HermesServerAdapter({
    ...router,
    http: async () => ({ id: "stored", profile: "writer", title: "Work" }),
  })
  await expect(adapter.slashCommands("writer", "stored")).resolves.toEqual([
    { name: "help", description: "Help" },
    { name: "skill", description: "Skill" },
  ])
  const catalogCall = router.calls("commands.catalog")[0]
  expect(catalogCall?.params).toEqual({ session_id: "live", profile: "writer" })
  expect(catalogCall?.maxResponseBytes).toEqual(expect.any(Number))
})

it("includes skill commands that follow the first 256 catalog entries", async () => {
  const pairs = [
    ...Array.from({ length: 256 }, (_, index) => [
      `/native-${index}`,
      `Native ${index}`,
    ]),
    ["/writing-plans", "Write an implementation plan"],
  ]
  const transport = {
    request: vi.fn(async () => ({ pairs })),
  }

  await expect(nativeSlashCommands(transport, {})).resolves.toContainEqual({
    name: "writing-plans",
    description: "Write an implementation plan",
  })
})

/**
 * A catalog as current Hermes writes it: beside the pairs, each command's
 * surface by its name and aliases, and the TUI's own extras in their category.
 * A skill has no entry.
 */
const PAIRS = [
  ["/help", "Help"],
  ["/redraw", "Redraw the screen"],
  ["/approve", "Approve a request"],
  ["/insights", "Usage insights"],
  ["/login", "Log in"],
  ["/voice", "Voice mode"],
  ["/model", "Switch model"],
  ["/quit", "Quit"],
  ["/density", "Toggle compact display"],
  ["/writing-plans", "Write an implementation plan"],
  ["/compress", "Compress context"],
]
const CANON = {
  "/help": "/help",
  "/h": "/help",
  "/compress": "/compress",
  "/compact": "/compress",
  "/redraw": "/redraw",
  "/model": "/model",
  "/quit": "/quit",
  "/exit": "/quit",
  "/density": "/density",
}
const surface = (desktop: string | null) => ({ argument_mode: null, desktop })
const DISPOSED_CATALOG = {
  pairs: PAIRS,
  canon: CANON,
  commands: {
    "/help": surface(null),
    "/h": surface(null),
    "/compress": surface(null),
    "/compact": surface(null),
    "/redraw": surface("terminal"),
    "/approve": surface("messaging"),
    "/insights": surface("advanced"),
    "/login": surface("settings"),
    "/voice": surface("composer-voice"),
    "/model": surface("hidden"),
    // No entry for the alias `/exit`: it is dropped through `canon` alone.
    "/quit": surface("terminal"),
  },
  categories: [
    { name: "Info", pairs: [["/help", "Help"]] },
    { name: "TUI", pairs: [["/density", "Toggle compact display"]] },
  ],
}
/** The same catalog as an older Hermes writes it, saying nothing of surfaces. */
const OLDER_CATALOG = { pairs: PAIRS, canon: CANON }

it.each([
  [
    "with each command's surface",
    DISPOSED_CATALOG,
    ["help", "insights", "writing-plans", "compress", "compact"],
  ],
  [
    "without surfaces, as an older Hermes",
    OLDER_CATALOG,
    [...PAIRS.map(([name]) => name!.slice(1)), "compact"],
  ],
])(
  "lists only the commands AOS runs from a catalog %s",
  async (_, catalog, names) => {
    const commands = await nativeSlashCommands(
      { request: async () => catalog },
      {}
    )

    expect(commands.map(({ name }) => name)).toEqual(names)
  }
)

it("lists /compact after /compress under its description, and no other alias", async () => {
  const commands = await nativeSlashCommands(
    { request: async () => DISPOSED_CATALOG },
    {}
  )

  expect(commands.slice(-2)).toEqual([
    { name: "compress", description: "Compress context" },
    { name: "compact", description: "Compress context" },
  ])
  expect(commands.map(({ name }) => name)).not.toContain("h")
})

it("keeps the capability response usable when the native catalog is unavailable", async () => {
  const adapter = new HermesServerAdapter({
    request: vi.fn(async () => {
      throw new Error("catalog offline")
    }),
  })

  await expect(
    adapter.workspaceCapabilities("writer", "stored")
  ).resolves.toMatchObject({
    workspace: {
      slashCommands: {
        status: "unavailable",
        reason: "command-catalog-unavailable",
      },
      models: { status: "available" },
    },
  })
})

it("reports a malformed catalog as an outage instead of a refused command", async () => {
  const request = vi.fn(async (method: string) => {
    if (method === "commands.catalog") return { commands: [] }
    throw new Error("unexpected RPC")
  })

  await expect(
    nativeFor(request).submit("live", {
      scope,
      text: "/help",
      turnId: "run",
    })
  ).rejects.toBeInstanceOf(HermesUnavailableError)
  expect(request).toHaveBeenCalledOnce()
})

it("routes an exact native command to slash.exec and exposes synchronous text", async () => {
  const request = vi.fn(async (method: string) => {
    if (method === "commands.catalog") return { pairs: [["/help", "Help"]] }
    if (method === "slash.exec") return { output: "<script>text only</script>" }
    throw new Error("unexpected RPC")
  })
  await expect(
    nativeFor(request).submit("live", {
      scope,
      text: "/help details",
      turnId: "run",
    })
  ).resolves.toEqual({
    acknowledgement: "accepted",
    status: "streaming",
    completion: { output: "<script>text only</script>" },
  })
  expect(request).toHaveBeenCalledWith(
    "slash.exec",
    { command: "help details", session_id: "live" },
    { maxResponseBytes: expect.any(Number) }
  )
  expect(
    request.mock.calls.some(([method]) => method === "prompt.submit")
  ).toBe(false)
})

it("preserves native prefill results for commands such as undo", async () => {
  const request = vi.fn(async (method: string) => {
    if (method === "commands.catalog") return { pairs: [["/undo", "Undo"]] }
    if (method === "slash.exec")
      return {
        type: "prefill",
        message: "Earlier question",
        notice: "Undid 1 turn.",
      }
    throw new Error("unexpected RPC")
  })

  await expect(
    nativeFor(request).submit("live", {
      scope,
      text: "/undo",
      turnId: "run",
    })
  ).resolves.toEqual({
    acknowledgement: "accepted",
    status: "streaming",
    completion: {
      output: "Undid 1 turn.",
      composerPrefill: "Earlier question",
    },
  })
})

it("recognizes typed commands from the full native catalog", async () => {
  const pairs = Array.from({ length: 257 }, (_, index) => [
    `/command-${index}`,
    `Command ${index}`,
  ])
  const request = vi.fn(async (method: string) => {
    if (method === "commands.catalog") return { pairs }
    if (method === "slash.exec") return { output: "Last command" }
    throw new Error("unexpected RPC")
  })

  await expect(
    nativeFor(request).submit("live", {
      scope,
      text: "/command-256",
      turnId: "run",
    })
  ).resolves.toEqual({
    acknowledgement: "accepted",
    status: "streaming",
    completion: { output: "Last command" },
  })
  expect(
    request.mock.calls.some(([method]) => method === "prompt.submit")
  ).toBe(false)
})

it.each([
  ["/q now", "quit now"],
  ["/Help", "help"],
])(
  "routes Hermes canonical aliases and case-folded commands: %s",
  async (text, command) => {
    const request = vi.fn(async (method: string) => {
      if (method === "commands.catalog")
        return {
          pairs: [
            ["/help", "Help"],
            ["/quit", "Quit"],
          ],
          canon: {
            "/help": "/help",
            "/quit": "/quit",
            "/q": "/quit",
          },
        }
      if (method === "slash.exec") return { output: "Done" }
      throw new Error("unexpected RPC")
    })

    await nativeFor(request).submit("live", {
      scope,
      text,
      turnId: "run",
    })

    expect(request).toHaveBeenCalledWith(
      "slash.exec",
      { command, session_id: "live" },
      { maxResponseBytes: expect.any(Number) }
    )
    expect(
      request.mock.calls.some(([method]) => method === "prompt.submit")
    ).toBe(false)
  }
)

it.each([
  ["a hidden command", DISPOSED_CATALOG, "/model fast", "model fast"],
  ["an advanced command", DISPOSED_CATALOG, "/insights", "insights"],
  [
    "a terminal command, from an older catalog",
    OLDER_CATALOG,
    "/redraw",
    "redraw",
  ],
  ["a terminal command", DISPOSED_CATALOG, "/redraw", undefined],
  ["a terminal command's alias", DISPOSED_CATALOG, "/exit", undefined],
  ["a TUI-only command", DISPOSED_CATALOG, "/density", undefined],
])("runs %s typed only if AOS takes it", async (_, catalog, text, command) => {
  const request = vi.fn(async (method: string) => {
    if (method === "commands.catalog") return catalog
    if (method === "slash.exec") return { output: "Done" }
    throw new Error("unexpected RPC")
  })

  const outcome = await nativeFor(request).submit("live", {
    scope,
    text,
    turnId: "run",
  })

  if (command === undefined) {
    expect(outcome).toEqual({
      acknowledgement: "rejected",
      reason: "command-unsupported",
    })
    expect(request.mock.calls.map(([method]) => method)).toEqual([
      "commands.catalog",
    ])
  } else {
    expect(outcome).toMatchObject({ acknowledgement: "accepted" })
    expect(request).toHaveBeenCalledWith(
      "slash.exec",
      { command, session_id: "live" },
      { maxResponseBytes: expect.any(Number) }
    )
  }
})

it("keeps commands whose native descriptions exceed the public limit", async () => {
  const commands = await nativeSlashCommands(
    {
      request: async () => ({ pairs: [["/long", "x".repeat(5_000)]] }),
    },
    { session_id: "live", profile: "writer" }
  )

  expect(commands).toEqual([{ name: "long", description: "x".repeat(4_096) }])
})

it.each(["/unknown", "/constructor", " /help", "/helpful", "normal text"])(
  "sends unmatched text normally: %s",
  async (text) => {
    const request = vi.fn(async (method: string) =>
      method === "commands.catalog"
        ? { pairs: [["/help", "Help"]], canon: { "/help": "/help" } }
        : { status: "streaming" }
    )
    await nativeFor(request).submit("live", { scope, text, turnId: "run" })
    expect(request).toHaveBeenCalledWith(
      "prompt.submit",
      { session_id: "live", text },
      { signal: undefined }
    )
    expect(request.mock.calls.some(([method]) => method === "slash.exec")).toBe(
      false
    )
  }
)

it.each([-32601, 4018])(
  "uses command.dispatch only after explicit native unsupported code %s",
  async (code) => {
    const request = vi.fn(async (method: string) => {
      if (method === "commands.catalog") return { pairs: [["/skill", "Skill"]] }
      if (method === "slash.exec") throw new HermesRpcRejectedError(code)
      if (method === "command.dispatch")
        return { type: "skill", name: "skill", message: "Expanded skill" }
      return { status: "streaming" }
    })
    await expect(
      nativeFor(request).submit("live", {
        scope,
        text: "/skill arguments",
        turnId: "run",
      })
    ).resolves.toEqual({ acknowledgement: "accepted", status: "streaming" })
    expect(request).toHaveBeenCalledWith(
      "command.dispatch",
      { session_id: "live", name: "skill", arg: "arguments" },
      { maxResponseBytes: expect.any(Number) }
    )
    expect(request).toHaveBeenCalledWith(
      "prompt.submit",
      { session_id: "live", text: "Expanded skill" },
      { signal: undefined }
    )
  }
)

it.each([
  [new HermesRpcRejectedError(5030), "rejected"],
  [new Error("uncertain connection"), "throws"],
] as const)(
  "never retries execution failure through another dispatch or chat: %s",
  async (failure, outcome) => {
    const request = vi.fn(async (method: string) => {
      if (method === "commands.catalog") return { pairs: [["/help", "Help"]] }
      throw failure
    })
    const submission = nativeFor(request).submit("live", {
      scope,
      text: "/help",
      turnId: "run",
    })
    if (outcome === "rejected")
      await expect(submission).resolves.toEqual({
        acknowledgement: "rejected",
        reason: "unknown",
      })
    else await expect(submission).rejects.toThrow()
    expect(request.mock.calls.map(([method]) => method)).toEqual([
      "commands.catalog",
      "slash.exec",
    ])
  }
)

it("follows native aliases and completes outputless synchronous commands", async () => {
  const request = vi.fn(
    async (method: string, params: Readonly<Record<string, unknown>>) => {
      if (method === "commands.catalog") return { pairs: [["/help", "Help"]] }
      if (params.command === "help info")
        return { type: "alias", target: "/status more" }
      return { type: "exec" }
    }
  )
  await expect(
    nativeFor(request).submit("live", {
      scope,
      text: "/help info",
      turnId: "run",
    })
  ).resolves.toEqual({
    acknowledgement: "accepted",
    status: "streaming",
    completion: { output: "" },
  })
  expect(request).toHaveBeenCalledWith(
    "slash.exec",
    { session_id: "live", command: "status more info" },
    { maxResponseBytes: expect.any(Number) }
  )
})

it("rejects recognized commands with attachments before any write and sends unknown ones normally", async () => {
  const router = rpcRouter({
    "commands.catalog": async () => ({ pairs: [["/help", "Help"]] }),
    "session.events.since": async () => ({
      epoch: "epoch-1",
      last_seen: 0,
      truncated: false,
      events: [],
    }),
    "session.active_list": async () => ({ sessions: [] }),
    "prompt.submit": async () => ({ status: "streaming" }),
  })
  const adapter = new HermesServerAdapter(router)
  const stage: ServerAttachmentStage = {
    public: [{ type: "image", dataUrl: "data:image/png;base64,AA==" }],
    appendTo: (text) => text,
    cleanup: async () => {},
  }

  const refused = await adapter.turns.start(
    scope,
    { turnId: "one", messageId: "user-one", prompt: "/help" },
    stage
  )
  const events = []
  for await (const event of refused.events) events.push(event)
  expect(events.at(-1)).toMatchObject({
    kind: TurnEventKind.TurnFailed,
    code: "HGW_COMMAND_WITH_ATTACHMENTS",
  })
  await adapter.turns.start(
    scope,
    { turnId: "two", messageId: "user-two", prompt: "/unknown" },
    stage
  )

  // The recognized command never ran; the unknown one is an ordinary prompt.
  expect(router.calls("slash.exec")).toHaveLength(0)
  expect(router.calls("prompt.submit").map(({ params }) => params)).toEqual([
    { session_id: "live-secret", text: "/unknown" },
  ])
})

it("re-sends only the expansion when Hermes rejects the command's own submit as gone", async () => {
  let resumes = 0
  let rejected = false
  const router = rpcRouter({
    "session.resume": async () => {
      resumes += 1
      return { session_id: `live-${resumes}`, running: false }
    },
    "commands.catalog": async () => ({ pairs: [["/skill", "Skill"]] }),
    "slash.exec": async () => ({
      type: "skill",
      name: "skill",
      message: "Expanded skill",
    }),
    "session.events.since": async () => ({
      epoch: "epoch-1",
      last_seen: 0,
      truncated: false,
      events: [],
    }),
    "session.active_list": async () => ({ sessions: [] }),
    "prompt.submit": async () => {
      if (rejected) return { status: "streaming" }
      rejected = true
      throw new HermesRpcRejectedError(4001)
    },
  })
  const adapter = new HermesServerAdapter(router)

  await adapter.turns.start(scope, {
    turnId: "run-1",
    messageId: "user",
    prompt: "/skill arguments",
  })

  // The command ran once; only the write Hermes refused is repeated, against
  // the rebound live Session.
  expect(router.calls("commands.catalog")).toHaveLength(1)
  expect(router.calls("slash.exec")).toHaveLength(1)
  expect(router.calls("prompt.submit").map(({ params }) => params)).toEqual([
    { session_id: "live-1", text: "Expanded skill" },
    { session_id: "live-2", text: "Expanded skill" },
  ])
})
