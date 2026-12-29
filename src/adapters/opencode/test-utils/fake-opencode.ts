/**
 * fakeOpenCode — one in-memory OpenCode server holding one Agent and one
 * Session, beside a child of it that only its list returns, for the runtime
 * and wire contracts: the HTTP routes and the durable event stream a create, a
 * turn and a read reach, and the faults the runtime contract drives. It answers the real `createOpenCodeClient`, built by
 * `fakeOpenCodeClient`, through its `fetcher`, so the client's own status
 * mapping and credential tracking are what the contracts prove.
 *
 * It copies OpenCode 1.19.0 (`@opencode-ai/sdk` 1.19.0), its v2 Session API
 * behind basic auth, serving one project directory.
 *
 * Usage:
 *
 *   const opencode = fakeOpenCode()
 *   const client = fakeOpenCodeClient(opencode)
 *   opencode.progress() // stream a reply fragment into the running turn
 *
 * Every answer takes the shape the pinned SDK types for its route. A Session's
 * questions reach only the server's own push, `GET /api/event`, as
 * `question.v2.*` events; its durable stream carries none.
 */
import type { CallerError } from "../../../core/failures"
import * as ids from "../../../core/ids"
import { createOpenCodeClient, OpenCodeClientError } from "../client"

const AGENT_ID = "writer"
/** The one project directory the server serves. */
export const PROJECT_DIRECTORY = "/workspaces/contract"
const SESSION_ID = "session-1"
const SESSION = {
  id: SESSION_ID,
  agent: AGENT_ID,
  title: "Contract Session",
  time: { created: 1_000, updated: 2_000 },
}
/**
 * A child of the Session, as OpenCode's `task` tool spawns one on its older
 * prompt path: the newer list returns it beside its parent, marked only by
 * `parentID`. No gateway turn spawns it.
 */
const CHILD_SESSION = {
  id: "session-1-task",
  agent: AGENT_ID,
  parentID: SESSION_ID,
  title: "Contract Session task",
  time: { created: 1_500, updated: 3_000 },
}
const MODEL = { providerID: "contract", id: "contract-model" }
const NATIVE_FAILURE_STATUS = 500
/** The status OpenCode refuses a call with, by the caller error it means. */
const REFUSALS: Partial<Record<CallerError, number>> = {
  runtime_authentication_required: 401,
  invalid_request: 400,
  revision_conflict: 409,
}

type Fault = "none" | "native" | "refused" | "down"
type DurableEvent = Readonly<{
  id: string
  type: string
  durable: { aggregateID: string; seq: number; version: number }
  data: Record<string, unknown>
}>
/** One event of the server's own push, `GET /api/event`. */
type ServerEvent = Readonly<{
  id: string
  type: string
  data: Record<string, unknown>
}>
/** An open answer the fake settles later: an event stream or a wait. */
type Held = Readonly<{
  push?(event: DurableEvent): void
  announce?(event: ServerEvent): void
  idle?(): void
  sever(): void
}>

function json(body: unknown, status = 200) {
  return Response.json(body, { status })
}

/** When the event happened, which is also when what it stored was created. */
function created(event: DurableEvent) {
  return event.data.timestamp as number
}

function frame(event: DurableEvent) {
  const envelope = {
    id: String(event.durable.seq),
    event: "session",
    data: JSON.stringify(event),
  }
  return new TextEncoder().encode(`data: ${JSON.stringify(envelope)}\n\n`)
}

/** The server's push frames each event as its own `V2Event` body. */
function serverFrame(event: ServerEvent) {
  return new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`)
}

/** The real client over `opencode`, as every contract composes it. */
export function fakeOpenCodeClient(opencode: FakeOpenCode) {
  return createOpenCodeClient({
    baseUrl: "http://127.0.0.1:4096",
    directory: PROJECT_DIRECTORY,
    username: "operator",
    password: async () => "test-password",
    fetcher: opencode.fetcher,
  })
}

export type FakeOpenCode = ReturnType<typeof fakeOpenCode>

export function fakeOpenCode() {
  const log: DurableEvent[] = []
  /** The Session's stored messages, as `GET …/message` answers them. */
  const messages: Record<string, unknown>[] = []
  const held = new Set<Held>()
  /** The admitted prompts not inserted yet. */
  const waiting: DurableEvent[] = []
  /** Whether a prompt that opens a turn waits too, as before its first step. */
  let holding = false
  let fault: Fault = "none"
  let refusal = 0
  let deleted = false
  let running = false
  let calls = 0
  let replies = 0
  let steps = 0
  let compactions = 0
  let serverEvents = 0
  /** The question the running turn blocks on, and what settles its wait. */
  let asked:
    | { request: Record<string, unknown>; settle: () => void }
    | undefined
  let nextQuestion = 1
  let interrupted: (() => void) | undefined
  /** The Session's title, which an invitation's lookup finds it by. */
  let title = SESSION.title
  /** How many requests reached one of OpenCode's revert routes. */
  let reverts = 0
  /** How many times `DELETE /session/:id` deleted the Session. */
  let deletes = 0
  /** How many turns `storeSession` stored. */
  let storedTurns = 0

  /** The Session as OpenCode answers it. */
  const sessionRow = () => ({ ...SESSION, title })

  function append(type: string, data: Record<string, unknown>) {
    const seq = log.length
    // The release versions a step's end apart from every other event.
    const version = /\.step\.(?:ended|failed)$/u.test(type) ? 2 : 1
    const event: DurableEvent = {
      id: `native-${seq}`,
      type,
      durable: { aggregateID: SESSION_ID, seq, version },
      data: { sessionID: SESSION_ID, timestamp: Date.now(), ...data },
    }
    log.push(event)
    for (const answer of held) answer.push?.(event)
    return event
  }

  /** An event stream sending `replay`, then what `follow` hands it. */
  function sse(
    signal: AbortSignal,
    replay: readonly Uint8Array[],
    follow: (send: (chunk: Uint8Array) => void) => Omit<Held, "sever">
  ) {
    let entry: Held | undefined
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of replay) controller.enqueue(chunk)
        const open: Held = {
          ...follow((chunk) => controller.enqueue(chunk)),
          sever: () => controller.error(new TypeError("terminated")),
        }
        entry = open
        held.add(open)
        signal.addEventListener("abort", () => {
          held.delete(open)
          controller.error(signal.reason)
        })
      },
      // A reader that cancels the body closes it: nothing is sent to it again.
      cancel() {
        if (entry) held.delete(entry)
      },
    })
    return new Response(body, {
      headers: { "content-type": "text/event-stream" },
    })
  }

  /** An event stream replaying the log after `after`, then following it. */
  function stream(after: number, signal: AbortSignal) {
    return sse(
      signal,
      log.filter(({ durable }) => durable.seq > after).map(frame),
      (send) => ({ push: (event) => send(frame(event)) })
    )
  }

  /** The server's push, which replays nothing: it follows from now. */
  function serverStream(signal: AbortSignal) {
    return sse(signal, [], (send) => ({
      announce: (event) => send(serverFrame(event)),
    }))
  }

  function announce(type: string, data: Record<string, unknown>) {
    serverEvents += 1
    const event = { id: `event-${serverEvents}`, type, data }
    for (const answer of held) answer.announce?.(event)
  }

  /** The open question ends as `type` announces it; the turn goes on. */
  function endQuestion(
    type: "question.v2.replied" | "question.v2.rejected",
    fields: Record<string, unknown> = {}
  ) {
    if (!asked) return
    const { request, settle } = asked
    asked = undefined
    announce(type, { sessionID: SESSION_ID, requestID: request.id, ...fields })
    settle()
  }

  /** A long poll that answers once the Session idles. */
  function wait(signal: AbortSignal) {
    if (!running) return new Response(null, { status: 204 })
    return new Promise<Response>((resolve, reject) => {
      const entry: Held = {
        idle: () => {
          held.delete(entry)
          resolve(new Response(null, { status: 204 }))
        },
        sever: () => {
          held.delete(entry)
          reject(new TypeError("fetch failed"))
        },
      }
      held.add(entry)
      signal.addEventListener("abort", () => {
        held.delete(entry)
        reject(signal.reason)
      })
    })
  }

  /**
   * Every prompt that waits enters the conversation, as the release does
   * before each model response. An insertion keeps its admission's time.
   */
  function insertWaiting() {
    for (const { data } of waiting.splice(0)) {
      const inserted = append("session.next.prompted", data)
      messages.push({
        id: data.messageID,
        type: "user",
        text: (data.prompt as { text: string }).text,
        time: { created: created(inserted) },
      })
    }
  }

  async function prompt(request: Request) {
    const body = (await request.json()) as {
      id: string
      prompt: { text: string }
    }
    // The release's own schema takes no other message id.
    if (!body.id.startsWith("msg_")) return json({}, 400)
    const admitted = append("session.next.prompt.admitted", {
      messageID: body.id,
      prompt: body.prompt,
      delivery: "steer",
    })
    waiting.push(admitted)
    if (!running) {
      running = true
      if (!holding) insertWaiting()
    }
    return json({
      data: {
        admittedSeq: admitted.durable.seq,
        id: body.id,
        sessionID: SESSION_ID,
        prompt: body.prompt,
        delivery: "steer",
        timeCreated: 1,
      },
    })
  }

  /**
   * One model response, streamed and then stored as the release keeps it: an
   * assistant message per step, with its reasoning, text and calls as parts.
   */
  function step(parts: { reasoning?: string; text: string; read?: string }) {
    steps += 1
    insertWaiting()
    const assistantMessageID = `assistant-step-${steps}`
    const started = append("session.next.step.started", {
      assistantMessageID,
      agent: AGENT_ID,
      model: MODEL,
    })
    const content: Record<string, unknown>[] = []
    if (parts.reasoning !== undefined) {
      const reasoningID = `reasoning-step-${steps}`
      append("session.next.reasoning.ended", {
        assistantMessageID,
        reasoningID,
        text: parts.reasoning,
      })
      content.push({
        id: reasoningID,
        type: "reasoning",
        text: parts.reasoning,
      })
    }
    const textID = `text-step-${steps}`
    append("session.next.text.ended", {
      assistantMessageID,
      textID,
      text: parts.text,
    })
    content.push({ id: textID, type: "text", text: parts.text })
    if (parts.read !== undefined) {
      const callID = `call-step-${steps}`
      const input = { filePath: parts.read }
      const output = [{ type: "text", text: "alice\nbob\ncarol" }]
      const provider = { executed: true }
      const called = append("session.next.tool.called", {
        assistantMessageID,
        callID,
        tool: "read",
        input,
        provider,
      })
      const succeeded = append("session.next.tool.success", {
        assistantMessageID,
        callID,
        structured: {},
        content: output,
        provider,
      })
      content.push({
        id: callID,
        type: "tool",
        name: "read",
        state: { status: "completed", input, content: output, structured: {} },
        time: { created: created(called), completed: created(succeeded) },
      })
    }
    const finish = parts.read === undefined ? "stop" : "tool-calls"
    const ended = append("session.next.step.ended", {
      assistantMessageID,
      finish,
      cost: 0,
      tokens: {
        input: 0,
        output: 0,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
    })
    messages.push({
      id: assistantMessageID,
      type: "assistant",
      agent: AGENT_ID,
      model: MODEL,
      content,
      finish,
      time: { created: created(started), completed: created(ended) },
    })
  }

  /**
   * The running turn compacts its context, as the release's own compaction
   * does: both its events and the message it stores carry one id, and that
   * message keeps the summary its end streamed. Resolves with that id.
   */
  async function compact() {
    compactions += 1
    const messageID = `compaction-${compactions}`
    const summary = "The conversation so far: three names were read."
    const started = append("session.next.compaction.started", {
      messageID,
      reason: "auto",
    })
    append("session.next.compaction.ended", {
      messageID,
      reason: "auto",
      text: summary,
      recent: "Reading the file.",
    })
    messages.push({
      id: messageID,
      type: "compaction",
      reason: "auto",
      summary,
      recent: "Reading the file.",
      time: { created: created(started) },
    })
    return messageID
  }

  async function finish() {
    running = false
    for (const answer of [...held]) answer.idle?.()
  }

  async function route(request: Request) {
    const url = new URL(request.url)
    const after = Number(url.searchParams.get("after") ?? -1)
    const session = `/api/session/${SESSION_ID}`
    switch (url.pathname) {
      case "/api/agent":
        return json({
          data: [
            {
              id: AGENT_ID,
              mode: "primary",
              hidden: false,
              permissions: [],
              request: {},
            },
          ],
        })
      case "/api/session":
        // The release answers a create with the new Session; this fake's one
        // Session stands for it.
        if (request.method === "POST") return json({ data: sessionRow() })
        return json({
          data: deleted ? [] : [sessionRow(), CHILD_SESSION],
          cursor: {},
        })
      case "/api/session/active":
        return json({
          data: running ? { [SESSION_ID]: { type: "running" } } : {},
        })
      case "/api/event":
        return serverStream(request.signal)
      // The resolved config, read for the Agents it disables: none here.
      case "/config":
        return json({ agent: {} })
    }
    if (deleted) return json({}, 404)
    // The release deletes a Session on its older route, answering `true`.
    if (
      request.method === "DELETE" &&
      url.pathname === `/session/${SESSION_ID}`
    ) {
      deleted = true
      deletes += 1
      return json(true)
    }
    switch (url.pathname) {
      case session:
        return json({ data: sessionRow() })
      case `${session}/message`:
        return json({
          data:
            url.searchParams.get("order") === "desc"
              ? messages.toReversed()
              : messages,
          cursor: {},
        })
      case `/session/${SESSION_ID}/todo`:
        return json([])
      case `${session}/history`:
        return json({
          data: log.filter(({ durable }) => durable.seq > after),
          hasMore: false,
        })
      case `${session}/event`:
        return stream(after, request.signal)
      case `${session}/prompt`:
        return prompt(request)
      case `${session}/wait`:
        return wait(request.signal)
      case `${session}/question`:
        return json({ data: asked ? [asked.request] : [] })
      case `${session}/permission`:
        return json({ data: [] })
      case `${session}/interrupt`:
        // An interrupt rejects the turn's open question at once; the turn
        // ends only once its loop stops.
        endQuestion("question.v2.rejected")
        interrupted?.()
        return new Response(null, { status: 204 })
    }
    const question = `${session}/question/${String(asked?.request.id)}`
    if (url.pathname === `${question}/reply`) {
      const { answers } = (await request.json()) as { answers: unknown }
      endQuestion("question.v2.replied", { answers })
      return new Response(null, { status: 204 })
    }
    if (url.pathname === `${question}/reject`) {
      endQuestion("question.v2.rejected")
      return new Response(null, { status: 204 })
    }
    return json({}, 404)
  }

  return {
    scope: {
      agentId: AGENT_ID,
      providerSessionId: ids.providerSessionId(SESSION_ID),
      sessionId: ids.sessionId(SESSION_ID),
    },

    fetcher: (async (input: string | URL | Request, init?: RequestInit) => {
      calls += 1
      const request =
        input instanceof Request ? input : new Request(String(input), init)
      if (fault === "down") throw new TypeError("fetch failed")
      if (fault === "refused") return json({}, refusal)
      if (fault === "native") return json({}, NATIVE_FAILURE_STATUS)
      // `…/revert/stage`, `…/revert/commit`, `…/revert/clear` and the older
      // `/session/{id}/revert`, which this fake serves none of.
      if (/\/revert(?:\/|$)/u.test(new URL(request.url).pathname)) reverts += 1
      return route(request)
    }) as typeof fetch,

    async progress() {
      replies += 1
      append("session.next.text.ended", {
        assistantMessageID: `assistant-${replies}`,
        textID: `text-${replies}`,
        text: "Contract reply",
      })
    },

    finish,

    compact,

    /** One model response of the running turn, taking in what waits first. */
    step,
    insertWaiting,
    holdInsertions() {
      holding = true
    },
    /** Appends one event to the Session's log, as the release would. */
    append,

    /**
     * The Session titled `named`, holding a turn for each of `said`: a user
     * message with that text as written, and a reply. OpenCode ran none of
     * them, so a slash command among them is stored as text.
     */
    storeSession(named: string, said: readonly string[] = []) {
      title = named
      for (const text of said) {
        storedTurns += 1
        const time = Date.now()
        messages.push(
          {
            id: `user-stored-${storedTurns}`,
            type: "user",
            text,
            time: { created: time },
          },
          {
            id: `assistant-stored-${storedTurns}`,
            type: "assistant",
            agent: AGENT_ID,
            model: MODEL,
            content: [
              {
                id: `text-stored-${storedTurns}`,
                type: "text",
                text: "Noted.",
              },
            ],
            finish: "stop",
            time: { created: time, completed: time },
          }
        )
      }
    },

    /** How many requests reached one of OpenCode's revert routes. */
    reverts: () => reverts,
    /** How many times the Session was deleted natively. */
    deletes: () => deletes,

    /** The wire contract's turn: two model responses, each its own step. */
    turn: {
      compact,
      async firstResponse() {
        step({
          reasoning: "I should read the file.",
          text: "Reading the file.",
          read: "/tmp/demo.txt",
        })
      },
      async secondResponse(text = "The file lists three names.") {
        step({ text })
        await finish()
      },
      /** The turn's in-turn prompts, as the release's `question` tool asks. */
      questions: {
        ask: () =>
          new Promise<void>((settle) => {
            const request = {
              id: `question-${nextQuestion++}`,
              sessionID: SESSION_ID,
              questions: [
                {
                  header: "Proceed?",
                  question: "Proceed? yes / no",
                  options: [
                    { label: "yes", description: "Go on" },
                    { label: "no", description: "Stop here" },
                  ],
                  // `QuestionInfo.custom`: no typed answer beside the choices.
                  custom: false,
                },
              ],
            }
            asked = { request, settle }
            announce("question.v2.asked", request)
          }),
        /** Another client dismissed the question: the turn goes on. */
        async withdraw() {
          endQuestion("question.v2.rejected")
        },
        interrupted: () =>
          new Promise<void>((resolve) => {
            interrupted = () => {
              interrupted = undefined
              resolve()
            }
          }),
        /** The interrupted turn's loop stops: the Session idles. */
        confirmInterrupt: finish,
        held: {},
        lose: () =>
          Promise.reject(new Error("OpenCode lists every pending question")),
      },
    },

    deleteSession() {
      deleted = true
      announce("session.deleted", { sessionID: SESSION_ID })
    },

    /** OpenCode keeps no native body: the client's own error stands for it. */
    failNative() {
      fault = "native"
      return (error: unknown) =>
        error instanceof OpenCodeClientError && error.code === "unavailable"
    },

    refuseAsCaller(kind: CallerError) {
      const status = REFUSALS[kind]
      if (status === undefined)
        throw new Error(`OpenCode refuses no call as ${kind}`)
      fault = "refused"
      refusal = status
    },

    nativeCalls: () => calls,

    async dropLink() {
      fault = "down"
      for (const answer of [...held]) answer.sever()
    },

    async restoreLink() {
      fault = "none"
    },
  }
}
