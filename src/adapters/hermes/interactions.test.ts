import { describe, expect, it, vi } from "vitest"

import { PendingRequestKind } from "../../core/events"
import type { HermesLog } from "./gateway"
import {
  HERMES_INTERACTION_LIMITS,
  HermesInteractions,
  type HermesInteractionScope,
} from "./interactions"
import {
  gatewayRefusal,
  gatewaySession,
  rpcRouter,
} from "./test-utils/rpc-router"

const STORED = "stored-1"
const EPOCH = "e1"
const GENERATION = 3

const scope: HermesInteractionScope = {
  agentId: "research",
  providerSessionId: STORED,
  sessionId: STORED,
}
const other: HermesInteractionScope = {
  agentId: "research",
  providerSessionId: "stored-2",
  sessionId: "stored-2",
}

type Kind = "clarify" | "approval"

/** The choices Hermes offers an ordinary approval (`PendingControls.register`). */
const APPROVAL_CHOICES = ["once", "deny", "session", "always"]

/**
 * One answering surface over a Hermes gateway that holds the prompts of the
 * Sessions it serves, as `PendingControls` does: `raise` opens one with its
 * request event, a resume answer lists the open ones in `prompts`, and a
 * respond call settles one, publishing its settle event. `scope` and `other`
 * are bound, as their resumes bound them; `resumed` stands in for the adapter
 * handing every resume answer to `reconcile`.
 */
function harness(
  options: {
    running?: boolean
    log?: HermesLog
    answerRetryMs?: number
    answerCard?: () => Promise<unknown>
  } = {}
) {
  const open = new Map<string, Array<Record<string, unknown>>>()
  let seq = 0
  let raised = 0
  const openOf = (sessionId: string) => open.get(sessionId) ?? []
  const publish = (
    sessionId: string,
    type: string,
    payload: Record<string, unknown>
  ) =>
    router.publish({
      type,
      session_id: sessionId,
      seq: ++seq,
      replay_epoch: EPOCH,
      payload,
    })
  const drop = (sessionId: string, promptId: string) => {
    const prompt = openOf(sessionId).find(
      ({ prompt_id }) => prompt_id === promptId
    )
    open.set(
      sessionId,
      openOf(sessionId).filter((listed) => listed !== prompt)
    )
    return prompt
  }
  const settle = (sessionId: string, promptId: string) => {
    const prompt = drop(sessionId, promptId)
    if (!prompt) return false
    publish(sessionId, `${String(prompt.kind)}.settled`, {
      prompt_id: promptId,
      execution_generation: prompt.execution_generation,
    })
    return true
  }
  const respond = vi.fn(async (params: Readonly<Record<string, unknown>>) => ({
    status: settle(String(params.session_id), String(params.prompt_id))
      ? "resolved"
      : "already_resolved",
    prompt_id: params.prompt_id,
  }))
  const router = rpcRouter({
    "clarify.respond": respond,
    "approval.respond": respond,
    ...(options.answerCard ? { "connection.respond": options.answerCard } : {}),
  })
  const bound = new Map([
    [STORED, scope],
    [other.providerSessionId, other],
  ])
  const resumed = (
    target: HermesInteractionScope,
    fields: Record<string, unknown> = {}
  ) => {
    bound.set(target.providerSessionId, target)
    interactions.reconcile(
      target,
      gatewaySession(target.providerSessionId, {
        running: options.running ?? false,
        last_sequence: seq,
        replay_epoch: EPOCH,
        prompts: openOf(target.providerSessionId),
        ...fields,
      })
    )
  }
  // As the registry: a refresh, or a Session not bound on this socket, is
  // resumed; a bound one answers from its binding.
  const ensure = vi.fn(
    async (
      target: HermesInteractionScope,
      resume: { refresh?: boolean } = {}
    ) => {
      if (resume.refresh || !bound.has(target.providerSessionId))
        resumed(target)
      return { running: options.running ?? false }
    }
  )
  const release = vi.fn()
  const retain = vi.fn(async () => release)
  const updateNumbers = vi.fn()
  const invalidate = vi.fn((target: HermesInteractionScope) =>
    bound.delete(target.providerSessionId)
  )
  const interactions = new HermesInteractions(
    {
      subscribeRequests: (handler) => router.subscribeRequests!(handler),
      subscribeEvents: (listener) => router.subscribeEvents!(listener),
      connected: () => router.connected!(),
      request: (method, params) => router.request(method, params),
    },
    {
      ensure,
      retain,
      scopeFor: (sessionId: string) => bound.get(sessionId),
      updateNumbers,
      invalidate,
    },
    {
      ...(options.log ? { log: options.log } : {}),
      ...(options.answerRetryMs
        ? { answerRetryMs: options.answerRetryMs }
        : {}),
    }
  )
  const prompt = (kind: Kind, fields: Record<string, unknown>) => ({
    kind,
    prompt_id: `prompt-${++raised}`,
    execution_generation: GENERATION,
    ...(kind === "clarify"
      ? { choices: [], multi_select: false }
      : { choices: APPROVAL_CHOICES }),
    timeout_s: 60,
    ...fields,
  })
  const opened = (
    target: HermesInteractionScope,
    value: Record<string, unknown>
  ) =>
    open.set(target.providerSessionId, [
      ...openOf(target.providerSessionId),
      value,
    ])
  return {
    router,
    interactions,
    respond,
    ensure,
    retain,
    release,
    updateNumbers,
    invalidate,
    /** The calls a respond method received, as their params. */
    responses: (kind: Kind) =>
      router.calls(`${kind}.respond`).map(({ params }) => params),
    /** The sequence of the last frame Hermes published. */
    sequence: () => seq,
    /** Hermes opens a prompt and publishes its request event. */
    raise(
      kind: Kind,
      fields: Record<string, unknown>,
      target: HermesInteractionScope = scope
    ) {
      const value = prompt(kind, fields)
      opened(target, value)
      publish(target.providerSessionId, `${kind}.request`, value)
      return value.prompt_id
    },
    /** Hermes opens a prompt while this socket is away: no event reaches it. */
    raiseUnseen(kind: Kind, fields: Record<string, unknown>) {
      const value = prompt(kind, fields)
      opened(scope, value)
      return value.prompt_id
    },
    /** Another viewer answers the prompt, or Hermes stops waiting on it. */
    settle: (promptId: string, target: HermesInteractionScope = scope) =>
      settle(target.providerSessionId, promptId),
    /** Hermes ends the prompt while this socket is away. */
    drop: (promptId: string) => drop(STORED, promptId),
    /** A resume answer no `resume()` asked for, as a heal's rebind. */
    heal: (fields: Record<string, unknown> = {}) => resumed(scope, fields),
  }
}

/** A `manage_connections` card as Hermes opens it (`request_payload`). */
function connectionCard(
  target: Record<string, unknown> = {},
  targets: unknown[] = [
    {
      name: "my-mac",
      kind: "mcp",
      action: "enable",
      state: "pending",
      resolved: false,
      launch: { kind: "remote", target: "http://my-mac:4180/mcp" },
      ...target,
    },
  ]
) {
  return {
    op_id: "op-1",
    seq: 0,
    deadline_at: 1_800_000_600,
    timeout_seconds: 600,
    targets,
  }
}

describe("HermesInteractions connection cards", () => {
  function cardHarness() {
    const answer = vi.fn(async (): Promise<unknown> => ({
      status: "ok",
      settled: true,
    }))
    const held = harness({ running: true, answerCard: answer })
    const notified = vi.fn()
    held.interactions.subscribePendingRequests(scope, notified)
    const publish = (type: string, payload: Record<string, unknown>) =>
      held.router.publish({
        type,
        session_id: STORED,
        seq: 1,
        replay_epoch: EPOCH,
        payload,
      })
    return {
      ...held,
      answer,
      notified,
      publish,
      answers: () =>
        held.router.calls("connection.respond").map(({ params }) => params),
    }
  }

  const named = {
    owner: { type: "session", session_id: STORED },
    op_id: "op-1",
    profile: scope.agentId,
  }

  it.each([
    { reply: "once", status: "approved" },
    { reply: "deny", status: "skipped" },
  ])(
    "asks to turn on an MCP server as an approval, and answers $reply as $status",
    async ({ reply, status }) => {
      const { interactions, publish, notified, answers } = cardHarness()

      publish("connection.request", connectionCard())

      const request = {
        requestId: "op-1",
        kind: PendingRequestKind.Permission,
        message: "Connects to: http://my-mac:4180/mcp",
        responseSchema: {
          type: "string",
          enum: ["once", "deny"],
          title: "Turn on MCP server: my-mac",
        },
      }
      expect(notified).toHaveBeenCalledExactlyOnceWith(request)
      expect(answers()).toEqual([])
      await expect(
        interactions.respond(scope, {
          requestId: "op-1",
          status: "resolved",
          payload: reply,
        })
      ).resolves.toEqual({ status: "resolved" })
      expect(answers()).toEqual([
        {
          ...named,
          result: {
            targets: [{ name: "my-mac", status }],
            settled_by: "continue",
          },
        },
      ])
    }
  )

  it("shows all a local MCP server would run before it is added", () => {
    const { interactions, publish } = cardHarness()

    publish(
      "connection.request",
      connectionCard({
        action: "install",
        launch: {
          kind: "stdio",
          target: "npx evil --now",
          cwd: "/srv",
          env: ["TOKEN"],
          previous_target: "npx good",
        },
      })
    )

    expect(interactions.pending(scope)).toMatchObject([
      {
        message:
          "Runs: npx evil --now\nInstead of: npx good\nIn: /srv\nWith the variables: TOKEN",
        responseSchema: { title: "Add MCP server: my-mac" },
      },
    ])
  })

  it.each([
    { card: "a sign-in", value: connectionCard({ action: "authorize" }) },
    {
      card: "an API key",
      value: connectionCard({
        action: "install",
        required_env: [{ name: "KEY", required: true, secret: true }],
      }),
    },
    { card: "an app", value: connectionCard({ kind: "connector" }) },
    { card: "an app to choose", value: connectionCard({}, []) },
    {
      card: "a launch it cannot show",
      value: connectionCard({ launch: { kind: "stdio", target: 7 } }),
    },
  ])("declines $card at once and asks no one", ({ value }) => {
    const { interactions, publish, notified, answers } = cardHarness()

    publish("connection.request", value)

    expect(answers()).toEqual([
      { ...named, result: { targets: [], settled_by: "continue" } },
    ])
    expect(interactions.pending(scope)).toEqual([])
    expect(notified).not.toHaveBeenCalled()
  })

  it("asks again after a reload until the card settles, and never while Hermes carries the answer out", () => {
    const { interactions, publish, heal, answers } = cardHarness()
    const ids = () =>
      interactions.pending(scope).map(({ requestId }) => requestId)

    heal({ pending_connection: connectionCard({ state: "initiated" }) })
    expect(ids()).toEqual([])
    heal({ pending_connection: connectionCard() })
    heal({ pending_connection: connectionCard() })
    expect(ids()).toEqual(["op-1"])
    publish("connection.update", { ...connectionCard(), settled: false })
    expect(ids()).toEqual(["op-1"])
    publish("connection.update", { ...connectionCard(), settled: true })
    expect(ids()).toEqual([])
    expect(answers()).toEqual([])
  })

  it("expires a card Hermes settled before the answer reached it", async () => {
    const { interactions, publish, answer } = cardHarness()
    publish("connection.request", connectionCard())
    answer.mockRejectedValueOnce(gatewayRefusal("UNKNOWN_OPERATION"))

    await expect(
      interactions.respond(scope, {
        requestId: "op-1",
        status: "resolved",
        payload: "once",
      })
    ).resolves.toEqual({ status: "expired" })
    expect(interactions.pending(scope)).toEqual([])
  })
})

describe("HermesInteractions prompts", () => {
  it("presents a clarify.request event as the question interrupt and answers it once with clarify.respond on the prompt's own generation", async () => {
    const { interactions, raise, responses, updateNumbers } = harness()
    const notified = vi.fn()
    interactions.subscribePendingRequests(scope, notified)

    const id = raise("clarify", {
      question: "Which region?",
      choices: ["eu", "us"],
    })

    const [request] = interactions.pending(scope)
    expect(request).toEqual({
      requestId: id,
      kind: PendingRequestKind.Elicitation,
      message: "Which region?",
      questions: [
        {
          text: "Which region?",
          choices: ["eu", "us"],
          multiple: false,
          custom: true,
        },
      ],
    })
    expect(notified).toHaveBeenCalledExactlyOnceWith(request)

    await expect(
      interactions.respond(scope, {
        requestId: id,
        status: "resolved",
        payload: { answers: [["eu"]] },
      })
    ).resolves.toEqual({ status: "resolved" })

    expect(responses("clarify")).toEqual([
      {
        session_id: STORED,
        profile: scope.agentId,
        execution_generation: GENERATION,
        prompt_id: id,
        answer: "eu",
      },
    ])
    // The receipt moves the Session's numbers like any write's.
    expect(updateNumbers).toHaveBeenCalledWith(scope, {
      status: "resolved",
      prompt_id: id,
    })
    expect(interactions.pending(scope)).toEqual([])
    expect(notified).toHaveBeenCalledOnce()
  })

  it("expires a question another viewer answered, and reports it to a later response without answering it", async () => {
    const { interactions, raise, settle, responses } = harness()
    const id = raise("clarify", { question: "Which region?" })

    settle(id)

    expect(interactions.pending(scope)).toEqual([])
    await expect(
      interactions.respond(scope, {
        requestId: id,
        status: "resolved",
        payload: { answers: [["eu"]] },
      })
    ).resolves.toEqual({ status: "expired" })
    expect(responses("clarify")).toEqual([])
  })

  it("re-reads prompts on every resume: one still listed stays shown once, one first listed there is raised once, and one no longer listed expires", async () => {
    const { interactions, raise, raiseUnseen, drop, heal } = harness()
    const notified = vi.fn()
    interactions.subscribePendingRequests(scope, notified)
    const kept = raise("clarify", { question: "Which region?" })
    const ended = raise("approval", { command: "deploy" })

    // While the socket was away, Hermes ended one prompt and opened another;
    // the heal's resume lists what is open now.
    drop(ended)
    const missed = raiseUnseen("clarify", { question: "Which checks?" })
    heal()

    expect(
      interactions.pending(scope).map(({ requestId }) => requestId)
    ).toEqual([kept, missed])
    expect(notified.mock.calls.map(([request]) => request.requestId)).toEqual([
      kept,
      ended,
      missed,
    ])

    heal()
    expect(interactions.pending(scope)).toHaveLength(2)
    expect(notified).toHaveBeenCalledTimes(3)
    await expect(
      interactions.respond(scope, {
        requestId: ended,
        status: "resolved",
        payload: "once",
      })
    ).resolves.toEqual({ status: "expired" })
  })

  it("rebuilds pending prompts from a resume's listing, hands them to its caller alone, and answers none", async () => {
    const { interactions, raiseUnseen, responses } = harness({ running: true })
    const id = raiseUnseen("approval", {
      command: "restart deployment",
      choices: ["once", "deny"],
    })
    const notified = vi.fn()
    interactions.subscribePendingRequests(scope, notified)

    await expect(interactions.resume(scope)).resolves.toEqual({
      running: true,
      status: "waiting-for-input",
      requests: [
        {
          requestId: id,
          kind: PendingRequestKind.Permission,
          message: "restart deployment",
          responseSchema: { type: "string", enum: ["once", "deny"] },
        },
      ],
    })
    await interactions.resume(scope)

    expect(interactions.pending(scope)).toHaveLength(1)
    expect(notified).not.toHaveBeenCalled()
    expect(responses("approval")).toEqual([])
  })

  it("keeps a prompt raised after the snapshot a resume answered with, and expires one that snapshot left out", () => {
    const { interactions, raise, heal, sequence } = harness()
    raise("clarify", { question: "Which region?" })
    const raisedAt = sequence()

    heal({ prompts: [], last_sequence: raisedAt - 1 })
    expect(interactions.pending(scope)).toHaveLength(1)

    heal({ prompts: [], last_sequence: raisedAt })
    expect(interactions.pending(scope)).toEqual([])
  })

  it("presents an approval carrying a file-edit proposal as an approval, with its path and the start of its text, and answers it with approval.respond", async () => {
    const { interactions, raise, responses } = harness()
    const path = "/srv/research/notes.txt"
    const text = "Quarterly figures\n".repeat(400)

    const id = raise("approval", {
      command: `Edit ${path}`,
      description: "Approve proposed file change",
      choices: ["once", "deny"],
      edit: {
        tool_name: "write_file",
        path,
        old_text: null,
        new_text: text,
        arguments: { path, content: text },
        paths: [],
      },
    })

    const preview = text.slice(0, HERMES_INTERACTION_LIMITS.maxEditPreviewChars)
    expect(interactions.pending(scope)).toEqual([
      {
        requestId: id,
        kind: PendingRequestKind.Permission,
        message: `Approve proposed file change\n\n${preview}…`,
        responseSchema: {
          type: "string",
          enum: ["once", "deny"],
          title: `Edit ${path}`,
        },
      },
    ])
    await expect(
      interactions.respond(scope, {
        requestId: id,
        status: "resolved",
        payload: "once",
      })
    ).resolves.toEqual({ status: "resolved" })
    expect(responses("approval")).toEqual([
      {
        session_id: STORED,
        profile: scope.agentId,
        execution_generation: GENERATION,
        prompt_id: id,
        choice: "once",
      },
    ])
  })

  it("answers a multi-select question with every selected value, typed text, and each value once, as Hermes parses it", async () => {
    const { interactions, raise, responses } = harness()
    const id = raise("clarify", {
      question: "Which checks?",
      choices: ["smoke", "e2e", "unit"],
      multi_select: true,
    })

    expect(interactions.pending(scope)[0]?.questions).toEqual([
      {
        text: "Which checks?",
        choices: ["smoke", "e2e", "unit"],
        multiple: true,
        custom: true,
      },
    ])
    await interactions.respond(scope, {
      requestId: id,
      status: "resolved",
      payload: { answers: [["smoke", "e2e", "soak", "smoke"]] },
    })

    // `tools/clarify_tool.py` `_clean_answer` reads a multi-select answer as
    // a JSON array.
    expect(responses("clarify")[0]?.answer).toBe('["smoke","e2e","soak"]')
  })

  it("uses Hermes' own cancellation: an empty answer skips a question and deny refuses an approval", async () => {
    const { interactions, raise, responses } = harness()
    const question = raise("clarify", { question: "Which region?" })
    const approval = raise("approval", { command: "rm -rf /srv/scratch" })

    for (const requestId of [question, approval])
      await expect(
        interactions.respond(scope, { requestId, status: "cancelled" })
      ).resolves.toEqual({ status: "resolved" })

    expect(responses("clarify")[0]?.answer).toBe("")
    expect(responses("approval")[0]?.choice).toBe("deny")
  })

  it("offers an approval's known choices once each, and answers with the choice alone", async () => {
    const { interactions, raise, responses } = harness()
    const id = raise("approval", {
      command: "deploy production",
      choices: ["once", "deny", "always", "later", "once"],
    })

    expect(interactions.pending(scope)[0]).toEqual({
      requestId: id,
      kind: PendingRequestKind.Permission,
      message: "deploy production",
      responseSchema: { type: "string", enum: ["once", "deny", "always"] },
    })
    await interactions.respond(scope, {
      requestId: id,
      status: "resolved",
      payload: "always",
    })
    expect(responses("approval")).toEqual([
      {
        session_id: STORED,
        profile: scope.agentId,
        execution_generation: GENERATION,
        prompt_id: id,
        choice: "always",
      },
    ])
  })

  it("explains an approval with its description and names it with its command", () => {
    const { interactions, raise } = harness()
    raise("approval", {
      command: "<write to AGENTS.md>",
      description: "Write to protected agent-instruction file(s): AGENTS.md.",
      choices: ["once", "deny"],
    })

    expect(interactions.pending(scope)[0]).toMatchObject({
      message: "Write to protected agent-instruction file(s): AGENTS.md.",
      responseSchema: { title: "<write to AGENTS.md>" },
    })
  })

  // The credentials middleware masks what a member is shown; the operator
  // answers and approves what Hermes wrote.
  it("shows a question and an approval in the words Hermes wrote", () => {
    const token = ["token", "abcdefgh1234"].join("=")
    const { interactions, raise } = harness()
    raise("clarify", {
      question: `Use ${token} or the other one?`,
      choices: [token, "neither"],
    })
    raise("approval", {
      command: `deploy --${token}`,
      description: `Run deploy --${token}`,
      choices: ["once", "deny"],
    })

    expect(interactions.pending(scope)).toMatchObject([
      {
        message: `Use ${token} or the other one?`,
        questions: [
          {
            text: `Use ${token} or the other one?`,
            choices: [token, "neither"],
          },
        ],
      },
      {
        message: `Run deploy --${token}`,
        responseSchema: { title: `deploy --${token}` },
      },
    ])
  })

  it("holds a server request AOS cannot answer instead of cancelling it, a question or approval among them", () => {
    const { router, interactions } = harness()

    for (const method of ["sudo", "clarify", "approval"]) {
      const id = router.requests.deliver(method, {
        session_id: STORED,
        question: "Which region?",
        command: "sudo apt install",
      })
      // Hermes raised this prompt on a Session the gateway may share with its
      // own renderer, and `-32601` would cancel it there: the gateway claims
      // the request, answers nothing, and presents nothing.
      expect(router.requests.refusal(id)).toBeUndefined()
    }
    expect(router.requests.frames()).toEqual([])
    expect(interactions.pending(scope)).toEqual([])
  })

  it("leaves a prompt past the pending cap unshown and unanswered", () => {
    const { interactions, raise, responses } = harness()
    for (
      let index = 0;
      index < HERMES_INTERACTION_LIMITS.maxPending;
      index += 1
    )
      raise("clarify", { question: `Which region ${index}?` })

    raise("clarify", { question: "Which region now?" })

    expect(interactions.pending(scope)).toHaveLength(
      HERMES_INTERACTION_LIMITS.maxPending
    )
    expect(responses("clarify")).toEqual([])
  })

  it("holds back a malformed or oversized prompt, answers nothing, and tells the turn it waits on it once", async () => {
    const warn = vi.fn()
    const { interactions, raise, responses } = harness({ log: { warn } })
    const held = vi.fn()
    interactions.subscribePendingRequests(scope, vi.fn(), held)

    raise("clarify", { question: { path: "/etc/shadow" } })
    raise("clarify", {
      question: "x".repeat(HERMES_INTERACTION_LIMITS.maxNativePayloadBytes),
    })
    // A command that cannot be shown is never approved unseen.
    raise("approval", { command: { argv: ["rm", "-rf", "/"] } })
    raise("approval", { command: "deploy", choices: ["later"] })
    raise("clarify", { question: "Which?", execution_generation: "3" })

    expect(interactions.pending(scope)).toEqual([])
    expect(held).toHaveBeenCalledTimes(5)
    // Listed again, none is held twice.
    await interactions.resume(scope)
    expect(held).toHaveBeenCalledTimes(5)
    expect([...responses("clarify"), ...responses("approval")]).toEqual([])
    expect(warn.mock.calls).toEqual([
      [{ kind: "clarify" }, "hermes.interactions.prompt_unusable"],
      [{ kind: "approval" }, "hermes.interactions.prompt_unusable"],
    ])
  })

  it("notifies only the run of the addressed Session, and a prompt or settle of another Session leaves this one's alone", () => {
    const { router, interactions, raise } = harness()
    const notified = vi.fn()
    const otherNotified = vi.fn()
    interactions.subscribePendingRequests(scope, notified)
    interactions.subscribePendingRequests(other, otherNotified)
    const id = raise("clarify", { question: "Which region?" })

    raise("clarify", { question: "Which checks?" }, other)
    raise(
      "clarify",
      { question: "Which branch?" },
      { ...other, providerSessionId: "stored-unbound" }
    )
    // A settle of the same prompt id on another Session.
    router.publish({
      type: "clarify.settled",
      session_id: other.providerSessionId,
      seq: 99,
      payload: { prompt_id: id, execution_generation: GENERATION },
    })

    expect(notified).toHaveBeenCalledOnce()
    expect(otherNotified).toHaveBeenCalledOnce()
    expect(
      interactions.pending(scope).map(({ requestId }) => requestId)
    ).toEqual([id])
    expect(interactions.pending(other)).toHaveLength(1)
  })

  it("notifies an active run once per prompt until it unsubscribes", () => {
    const { interactions, raise } = harness()
    const notified = vi.fn()
    const stop = interactions.subscribePendingRequests(scope, notified)

    const id = raise("clarify", { question: "Which region?" })
    expect(notified).toHaveBeenCalledOnce()
    expect(notified.mock.calls[0]?.[0]).toMatchObject({
      requestId: id,
      kind: PendingRequestKind.Elicitation,
    })

    stop()
    raise("clarify", { question: "Another?" })
    expect(notified).toHaveBeenCalledOnce()
  })

  it("holds an answer the connection cannot carry and sends it when Hermes lists the prompt again", async () => {
    const { router, interactions, raise, heal, responses } = harness()
    const id = raise("clarify", { question: "Which region?" })
    router.requests.disconnect()

    await expect(
      interactions.respond(scope, {
        requestId: id,
        status: "resolved",
        payload: { answers: [["eu"]] },
      })
    ).resolves.toEqual({ status: "held" })

    // Answered as far as anyone can see, so nothing asks it again, and the
    // answer is on its way for this Session alone.
    expect(interactions.pending(scope)).toEqual([])
    expect(responses("clarify")).toEqual([])
    expect(interactions.answering(scope)).toBe(true)
    expect(interactions.answering(other)).toBe(false)

    // The heal's resume lists what Hermes still waits on, and the held answer
    // goes with no second response.
    router.requests.reconnect()
    heal()
    await vi.waitFor(() => expect(interactions.answering(scope)).toBe(false))
    expect(responses("clarify")).toEqual([
      expect.objectContaining({ prompt_id: id, answer: "eu" }),
    ])
    expect(interactions.pending(scope)).toEqual([])
  })

  it("makes a repeated identical response idempotent and rejects a changed one", async () => {
    const { interactions, raise, responses } = harness()
    const id = raise("approval", { command: "deploy" })
    const response = {
      requestId: id,
      status: "resolved" as const,
      payload: "once",
    }

    await expect(interactions.respond(scope, response)).resolves.toEqual({
      status: "resolved",
    })
    await expect(interactions.respond(scope, response)).resolves.toEqual({
      status: "already-resolved",
    })
    await expect(
      interactions.respond(scope, { ...response, payload: "deny" })
    ).rejects.toMatchObject({ code: "HGW_INVALID_INTERACTION" })
    expect(responses("approval")).toHaveLength(1)
  })

  it("never reopens an answered prompt from a repeated event or a resume written before its answer", async () => {
    const { router, interactions, raise, heal, responses } = harness()
    const notified = vi.fn()
    interactions.subscribePendingRequests(scope, notified)
    const id = raise("approval", { command: "deploy", choices: ["once"] })
    await interactions.respond(scope, {
      requestId: id,
      status: "resolved",
      payload: "once",
    })

    const listed = {
      kind: "approval",
      prompt_id: id,
      execution_generation: GENERATION,
      command: "deploy",
      choices: ["once"],
    }
    router.publish({
      type: "approval.request",
      session_id: STORED,
      seq: 1,
      payload: listed,
    })
    heal({ prompts: [listed], last_sequence: 1 })

    expect(interactions.pending(scope)).toEqual([])
    expect(notified).toHaveBeenCalledOnce()
    expect(responses("approval")).toHaveLength(1)
  })

  it("rejects cross-Agent and cross-Session interaction substitution", async () => {
    const { interactions, raise, responses } = harness()
    const id = raise("approval", { command: "deploy" })

    // A Hermes Session carries exactly one thread, so Agent and Session are
    // the two dimensions an answer may not cross.
    for (const foreign of [{ ...scope, agentId: "other" }, other])
      await expect(
        interactions.respond(foreign, {
          requestId: id,
          status: "resolved",
          payload: "once",
        })
      ).rejects.toMatchObject({ code: "HGW_INTERACTION_NOT_FOUND" })
    expect(responses("approval")).toEqual([])
  })

  it("rejects a malformed answer without answering Hermes", async () => {
    const { interactions, raise, responses } = harness()
    const id = raise("clarify", {
      question: "Which region?",
      choices: ["eu", "us"],
    })

    // An answer the choices never offered is free text, not a malformed
    // answer: only the shape, the question count and the value count are
    // rejected here.
    for (const payload of [
      { answers: [] },
      { answers: [["eu"], ["us"]] },
      { answers: [["eu", "us"]] },
      "eu",
    ])
      await expect(
        interactions.respond(scope, {
          requestId: id,
          status: "resolved",
          payload,
        })
      ).rejects.toMatchObject({ code: "HGW_INVALID_INTERACTION" })
    await expect(
      interactions.respond(scope, {
        requestId: id,
        status: "resolved",
        payload: { answers: [["eu"]] },
        extra: true,
      })
    ).rejects.toMatchObject({ code: "HGW_INVALID_INTERACTION" })
    expect(responses("clarify")).toEqual([])
  })

  it("answers a displayed choice and typed text verbatim, whitespace and all", async () => {
    const { interactions, raise, responses } = harness()
    const choice = raise("clarify", {
      question: "Which script?",
      choices: ["  /home/operator/run.sh  ", "skip"],
    })
    const typed = raise("clarify", { question: "Notes?" })
    const displayed = interactions.pending(scope)[0]!.questions![0]!.choices[0]!

    await interactions.respond(scope, {
      requestId: choice,
      status: "resolved",
      payload: { answers: [[displayed]] },
    })
    await interactions.respond(scope, {
      requestId: typed,
      status: "resolved",
      payload: { answers: [["  keep  spacing  "]] },
    })

    expect(responses("clarify").map(({ answer }) => answer)).toEqual([
      "  /home/operator/run.sh  ",
      "  keep  spacing  ",
    ])
  })

  it("takes an answer as long as it is written", async () => {
    const { interactions, raise, responses } = harness()
    const explanation = "המשמרת כוללת את ימי ההכנה. ".repeat(400)
    const id = raise("clarify", { question: "Notes?" })

    await expect(
      interactions.respond(scope, {
        requestId: id,
        status: "resolved",
        payload: { answers: [[explanation]] },
      })
    ).resolves.toEqual({ status: "resolved" })
    expect(responses("clarify")[0]?.answer).toBe(explanation)
  })

  const longChoice = "כן — ".repeat(800)
  const longCommand = Array.from({ length: 500 }, () => "echo step").join("; ")
  it.each([
    ["a choice", "clarify", { question: "Which?", choices: [longChoice] }],
    ["an approval command", "approval", { command: longCommand }],
  ] as const)("presents %s longer than 4 KB whole", (_name, kind, fields) => {
    const { interactions, raise } = harness()

    raise(kind, fields)

    expect(JSON.stringify(interactions.pending(scope))).toContain(
      kind === "clarify" ? longChoice : longCommand
    )
  })

  it("reports a prompt Hermes had already settled as expired", async () => {
    const { interactions, raise, drop } = harness()
    const id = raise("clarify", { question: "Which region?" })
    // Settled while its settle never reached this socket: Hermes answers the
    // respond `already_resolved`.
    drop(id)

    await expect(
      interactions.respond(scope, {
        requestId: id,
        status: "resolved",
        payload: { answers: [["eu"]] },
      })
    ).resolves.toEqual({ status: "expired" })
    expect(interactions.pending(scope)).toEqual([])
  })

  it("expires a prompt whose execution ended, and moves the Session's numbers by the refusal", async () => {
    const { interactions, raise, respond, updateNumbers } = harness()
    const id = raise("approval", { command: "deploy" })
    const refusal = gatewayRefusal("stale_generation", {
      revision: 9,
      execution_generation: GENERATION + 1,
    })
    respond.mockRejectedValueOnce(refusal)

    await expect(
      interactions.respond(scope, {
        requestId: id,
        status: "resolved",
        payload: "once",
      })
    ).resolves.toEqual({ status: "expired" })

    expect(interactions.pending(scope)).toEqual([])
    expect(updateNumbers).toHaveBeenCalledWith(scope, refusal.data)
  })

  it("reports an answer Hermes refuses as unavailable and keeps the question open", async () => {
    const { interactions, raise, respond } = harness()
    const id = raise("clarify", { question: "Which region?" })
    respond.mockRejectedValueOnce(gatewayRefusal("invalid_params"))

    await expect(
      interactions.respond(scope, {
        requestId: id,
        status: "resolved",
        payload: { answers: [["eu"]] },
      })
    ).rejects.toMatchObject({ code: "HGW_PROVIDER_UNAVAILABLE" })

    expect(interactions.pending(scope)).toHaveLength(1)
  })

  it("resumes a Session Hermes no longer counts this socket a viewer of, and sends the answer again", async () => {
    vi.useFakeTimers()
    try {
      const { interactions, raise, respond, invalidate, responses } = harness({
        answerRetryMs: 1_000,
      })
      const id = raise("clarify", { question: "Which region?" })
      respond.mockRejectedValueOnce(gatewayRefusal("permission_denied"))

      await expect(
        interactions.respond(scope, {
          requestId: id,
          status: "resolved",
          payload: { answers: [["eu"]] },
        })
      ).resolves.toEqual({ status: "held" })
      expect(invalidate).toHaveBeenCalledWith(scope)

      await vi.advanceTimersByTimeAsync(1_000)
      expect(responses("clarify")).toHaveLength(2)
      expect(interactions.answering(scope)).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it("resends an answer whose acknowledgement was lost until Hermes takes it", async () => {
    vi.useFakeTimers()
    try {
      const warn = vi.fn()
      const { interactions, raise, respond, responses } = harness({
        answerRetryMs: 1_000,
        log: { warn },
      })
      const id = raise("clarify", { question: "Which region?" })
      respond
        .mockRejectedValueOnce(new Error("acknowledgement lost"))
        .mockRejectedValueOnce(new Error("acknowledgement lost"))

      await expect(
        interactions.respond(scope, {
          requestId: id,
          status: "resolved",
          payload: { answers: [["eu"]] },
        })
      ).resolves.toEqual({ status: "held" })
      expect(interactions.pending(scope)).toEqual([])

      await vi.advanceTimersByTimeAsync(1_000)
      expect(interactions.answering(scope)).toBe(true)
      await vi.advanceTimersByTimeAsync(1_000)
      expect(interactions.answering(scope)).toBe(false)
      // Settled: nothing is sent again, and the wait was logged once.
      await vi.advanceTimersByTimeAsync(5_000)
      expect(responses("clarify")).toHaveLength(3)
      expect(warn.mock.calls).toEqual([
        [{ kind: "clarify" }, "hermes.interactions.answer_held"],
      ])
    } finally {
      vi.useRealTimers()
    }
  })

  it("keeps an answer in flight its own when a reconciliation stops listing the prompt", async () => {
    const { interactions, raise, respond, drop } = harness()
    const id = raise("clarify", { question: "Which region?" })
    let release!: () => void
    respond.mockImplementationOnce(async () => {
      // Hermes applied the answer, so it no longer lists the prompt, and its
      // acknowledgement is lost.
      drop(id)
      await new Promise<void>((resolve) => {
        release = resolve
      })
      throw new Error("acknowledgement lost")
    })

    const answering = interactions.respond(scope, {
      requestId: id,
      status: "resolved",
      payload: { answers: [["eu"]] },
    })
    await vi.waitFor(() => expect(respond).toHaveBeenCalledOnce())
    // Another tab reconciles while the answer is in flight.
    await interactions.resume(scope)
    release()

    await expect(answering).resolves.toEqual({ status: "already-resolved" })
  })

  it("logs a held answer Hermes went on without", async () => {
    const warn = vi.fn()
    const { router, interactions, raise, settle } = harness({ log: { warn } })
    const id = raise("clarify", { question: "Which region?" })
    router.requests.disconnect()
    await interactions.respond(scope, {
      requestId: id,
      status: "resolved",
      payload: { answers: [["eu"]] },
    })

    router.requests.reconnect()
    settle(id)

    expect(warn.mock.calls).toEqual([
      [{ kind: "clarify" }, "hermes.interactions.answer_held"],
      [{ kind: "clarify" }, "hermes.interactions.held_answer_expired"],
    ])
  })

  it("answers a prompt it holds even when reconciling with Hermes fails first", async () => {
    const { interactions, raise, ensure, responses } = harness()
    const id = raise("clarify", { question: "Which region?" })
    ensure.mockRejectedValueOnce(new Error("Hermes refused the resume"))

    await expect(
      interactions.answer(scope, [
        { requestId: id, status: "resolved", payload: { answers: [["eu"]] } },
      ])
    ).resolves.toEqual([{ status: "resolved" }])
    expect(responses("clarify")[0]?.answer).toBe("eu")
  })

  it("does not blame another user for an answer of its own that lost its acknowledgement", async () => {
    const { interactions, raise, respond, drop } = harness()
    const id = raise("clarify", { question: "Which region?" })
    respond.mockRejectedValueOnce(new Error("acknowledgement lost"))
    await expect(
      interactions.respond(scope, {
        requestId: id,
        status: "resolved",
        payload: { answers: [["eu"]] },
      })
    ).resolves.toEqual({ status: "held" })

    // Hermes stopped listing the prompt because that very answer settled it.
    drop(id)
    await expect(interactions.resume(scope)).resolves.toEqual({
      running: false,
      status: "idle",
    })

    await expect(
      interactions.respond(scope, {
        requestId: id,
        status: "resolved",
        payload: { answers: [["eu"]] },
      })
    ).resolves.toEqual({ status: "already-resolved" })
  })

  it("projects a resume outage as a safe typed error", async () => {
    const { interactions, ensure } = harness()
    ensure.mockRejectedValueOnce(
      new Error("token=secret https://hermes.internal /home/operator")
    )

    await expect(interactions.resume(scope)).rejects.toMatchObject({
      code: "HGW_PROVIDER_UNAVAILABLE",
      message: "Hermes is temporarily unavailable",
    })
  })

  it("resumes through the registry's single native binding", async () => {
    const { interactions, ensure } = harness({ running: true })

    await expect(
      Promise.all([interactions.resume(scope), interactions.resume(scope)])
    ).resolves.toEqual([
      { running: true, status: "running" },
      { running: true, status: "running" },
    ])
    expect(ensure).toHaveBeenCalledTimes(2)
    // Reconciliation is authoritative: Hermes is asked again, through the one
    // registry binding, rather than read from a cached one.
    expect(ensure).toHaveBeenLastCalledWith(scope, { refresh: true })
  })

  it("logs a bounded, truncated set of unanswerable server-request methods", () => {
    const warn = vi.fn()
    const { router } = harness({ log: { warn } })

    const long = `sudo.${"x".repeat(200)}`
    router.requests.deliver(long, { session_id: STORED })
    expect(warn).toHaveBeenCalledWith(
      { method: long.slice(0, 64) },
      "hermes.interactions.request_unanswered"
    )
    // Hermes owns the method text and the volume: one line per distinct
    // method, truncated, and the remembered set is capped.
    router.requests.deliver(long, { session_id: STORED })
    expect(warn).toHaveBeenCalledTimes(1)
    for (let index = 0; index < 64; index += 1)
      router.requests.deliver(`vault.code.${index}`, { session_id: STORED })
    expect(warn).toHaveBeenCalledTimes(32)
  })

  it("releases both subscriptions on close", () => {
    const { router, interactions, raise } = harness()
    interactions.close()

    raise("clarify", { question: "Which region?" })
    const id = router.requests.deliver("sudo", { session_id: STORED })

    expect(interactions.pending(scope)).toEqual([])
    expect(router.requests.refusal(id)).toMatchObject({ code: -32601 })
  })

  it("retains the attachment while a prompt waits and releases it after", async () => {
    const { interactions, raise, retain, release } = harness()
    const first = raise("clarify", { question: "Which region?" })
    const second = raise("approval", { command: "deploy" })

    expect(retain).toHaveBeenCalledExactlyOnceWith(scope, "interaction")

    await interactions.respond(scope, {
      requestId: first,
      status: "resolved",
      payload: { answers: [["eu"]] },
    })
    // One prompt is still waiting on this Session.
    expect(release).not.toHaveBeenCalled()

    await interactions.respond(scope, {
      requestId: second,
      status: "resolved",
      payload: "once",
    })
    await vi.waitFor(() => expect(release).toHaveBeenCalledOnce())
  })

  it("scopes each native approval choice to what it grants", () => {
    const { interactions } = harness()

    expect(interactions.capabilities().approvals).toMatchObject({
      choices: [
        { value: "once", scope: "request" },
        { value: "session", scope: "session" },
        { value: "always", scope: "agent" },
        { value: "deny", scope: "request" },
      ],
    })
  })
})
