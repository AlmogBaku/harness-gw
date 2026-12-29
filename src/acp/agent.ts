import {
  agent,
  methods,
  RequestError,
  type AgentApp,
  type AgentContext,
  type JsonRpcId,
  type NewSessionRequest,
  type ResumeSessionRequest,
} from "@agentclientprotocol/sdk/experimental/v2/unstable"

import {
  createOwner,
  defaultClock,
  ownerSetup,
  type Clock,
  type Logger,
  type OwnerContext,
} from "../../lifecycle"
import { SessionCreateResponseSchema } from "../../protocol"
import {
  ACP_PROTOCOL_VERSION,
  HGW_ACP_AGENTS_PATH,
  HGW_VERSION,
  HGW_METHODS,
  HGW_META_KEY,
  HgwFocusRequestSchema,
  HgwLoginMetaSchema,
  HgwPromptMetaSchema,
  HgwAgentUpdateRequestSchema,
  HgwClientCapabilitiesMetaSchema,
  HgwReplayBeforeSchema,
  HgwReplayPositionSchema,
  HgwSessionListMetaSchema,
  HgwSessionNewMetaSchema,
  HgwSessionPartRequestSchema,
  HgwSessionResumeMetaSchema,
  HgwSessionSearchMetaSchema,
  HgwSessionUpdateRequestSchema,
  HgwSteerRequestSchema,
  HgwWaitingPromptRequestSchema,
  type HgwExtensions,
} from "../../protocol/acp"
import type { Catalog } from "../core/catalog"
import { unlessAborted } from "../core/channel"
import type { SessionRow } from "../core/session-rows"
import type { PresenceReport } from "../push/presence"
import { GATEWAY_VERSION } from "../version"
import { offers } from "./config-options"
import {
  createSessions,
  sessionInfoOf,
  decodeCursor,
  decodeHistoryCursor,
  encodeCursor,
  historyCursor,
  normalizeFolder,
} from "./agent-sessions"
import {
  echoedParts,
  isUnadvertisedBlock,
  promptParts,
  promptText,
  resentParts,
  withoutResentLinks,
} from "./prompt-content"
import {
  admits,
  CommandRefusedError,
  runCommand,
  type CommandKind,
  type CommandNext,
  type CommandResults,
  type Middleware,
  type MemberCommands,
  type MemberSetup,
  type WorkspaceEvent,
} from "../core/member"
import {
  createMemberEncoder,
  setupAnswer,
  type ClientReply,
} from "./member-encoder"
import { shownAnswers } from "./translate/requests"
import type { AcpConnectionContext, HgwAcpAgentFactory } from "./types"
import {
  authenticationRequired,
  errorNotificationOf,
  invalidParams,
  namingSession,
  parseMeta,
  publicCodeOf,
  publicRequestError,
  refusalError,
  sessionNotFound,
  unsupported,
} from "./validation"

/**
 * The per-connection ACP v2 agent that fronts the catalog and the channels.
 * One handler per method: it validates `_meta.hgw`, runs its command through
 * the member stack, and leaves what reaches a Session's members to its
 * channel.
 */

/** Extension methods with no params still need a parser for the SDK. */
const withoutParams = () => undefined

/**
 * Hands an extension method its params undecoded, so its handler refuses a
 * method the stack does not admit before it parses them.
 */
const undecoded = (params: unknown) => params

/**
 * The operator listener's extensions. The gateway implements each of them itself,
 * except the provider catalog invalidation a runtime may not signal.
 */
function operatorExtensions(catalog: Catalog): HgwExtensions {
  return {
    steer: true,
    rewind: true,
    composerPrefill: true,
    waitingPrompts: true,
    agents: true,
    invalidation: catalog.invalidation.signaled,
    activity: true,
    readState: true,
    focus: true,
    guestProjection: false,
    historyPages: true,
  }
}

/**
 * Aborts when the sender cancels its request, and not when its connection
 * closes, which aborts `signal` too: a waiting prompt outlives its sender.
 */
function cancelledBy(signal: AbortSignal) {
  const cancelled = new AbortController()
  const { code } = RequestError.requestCancelled()
  const forward = () => {
    const { reason } = signal
    if (reason instanceof RequestError && reason.code === code)
      cancelled.abort(reason)
  }
  if (signal.aborted) forward()
  else signal.addEventListener("abort", forward, { once: true })
  return cancelled.signal
}

/**
 * Where a resume replays from: nothing when it names no cursor, the whole
 * Session from `start`, the live turn from an `_hgw/position`, or one older
 * page `_hgw/before`. ACP asks a receiver to refuse a cursor it does not
 * understand rather than guess where to replay from, so every other one is
 * refused.
 */
function replayCursor(replayFrom: ResumeSessionRequest["replayFrom"]) {
  if (!replayFrom) return { from: "next" } as const
  if (replayFrom.type === "start") return { from: "start" } as const
  const position = HgwReplayPositionSchema.safeParse(replayFrom)
  if (position.success) {
    const { turnId, from } = position.data
    return {
      from: "position",
      position: {
        ...(turnId === undefined ? {} : { turnId }),
        // The member holds the turn up to the event before the one it needs.
        ...(from === undefined ? {} : { after: from - 1 }),
      },
    } as const
  }
  const before = HgwReplayBeforeSchema.safeParse(replayFrom)
  if (!before.success) throw invalidParams()
  return { from: "before", cursor: before.data.cursor } as const
}

/** True when a focus report repeats the exposure the connection last sent. */
function sameExposure(
  previous: PresenceReport | undefined,
  next: PresenceReport
) {
  return (
    previous !== undefined &&
    previous.sessionId === next.sessionId &&
    previous.foreground === next.foreground &&
    previous.idle === next.idle
  )
}

/** What moves a connection: its handshake landing, and its socket closing. */
type ConnectionSignal = { type: "initialized" } | { type: "closed" }

/**
 * One connection's lifetime: handshaking until `initialize` is answered, ready
 * while it serves its browser, and closed once its socket closes or its
 * handshake fails. What it holds is on its stack, so every exit releases it.
 */
export function connectionMachine(logger: Logger, clock: Clock) {
  return ownerSetup<OwnerContext, ConnectionSignal>(
    "connection",
    logger,
    clock
  ).createMachine({
    context: { generation: 0 },
    initial: "handshaking",
    on: { closed: ".closed" },
    states: {
      handshaking: { on: { initialized: "ready" } },
      ready: {},
      closed: { type: "final" },
    },
  })
}

export const createHgwAcpAgent = ((context: AcpConnectionContext): AgentApp => {
  const { role, translators, readState, activityFeed, catalog } = context
  const { maxOffset } = context.channels.historyReach
  /** The extensions this connection is served, which `initialize` reports. */
  const extensions =
    context.authentication?.extensions ?? operatorExtensions(catalog)
  const sessions = createSessions(context, (client) =>
    createMemberEncoder({
      context,
      client,
      steerAck: context.steerAck,
      describe: (cause) => errorNotificationOf(context.publicError, cause),
      replied,
      elicits: (mode) => elicitationModes.has(mode),
      report: (sessionId, cause) =>
        sessions.membership(sessionId)?.report(cause),
      // The upgrade's principal holds for the connection's whole life.
      live: () => context.authentication?.live() ?? true,
      fellBehind: () => context.fellBehind(),
      children: {
        announce: (childSessionId, parentSessionId, cancellable) =>
          sessions.announceChild(childSessionId, parentSessionId, cancellable),
        owns,
      },
    })
  )
  const app = agent({ name: "harness-gw" })

  /**
   * Whether `childSessionId` was announced here, at any depth, under the
   * top-level Session `sessionId`: only that Session lists it or stops it.
   */
  function owns(sessionId: string, childSessionId: string) {
    return (
      sessions.child(childSessionId) !== undefined &&
      sessions.rootOf(childSessionId) === sessionId
    )
  }

  /**
   * The exposure this connection last acknowledged. A foreground browser
   * re-sends its focus report every heartbeat, and re-acknowledging an
   * unchanged one would write the watermark for a Session nobody just opened.
   */
  let exposure: PresenceReport | undefined

  /**
   * This connection's member stack. A guest that has not redeemed an
   * invitation reaches nothing.
   */
  function stack(): readonly Middleware[] {
    const identity = sessions.identity()
    if (!identity) throw authenticationRequired()
    return identity.middleware
  }

  /**
   * Refuses a method the stack does not admit, before its params are decoded,
   * so a refused method is unavailable however its params are spelled. ACP's
   * method-not-found means a method that does not exist or is not available,
   * which is what a refused one is. So is any method naming a child Session,
   * which permits a client nothing its capabilities do not name, and nothing
   * of an ordinary Session's.
   */
  function admit(method: string, kind: CommandKind, params?: unknown) {
    const named = (params as { sessionId?: unknown } | undefined)?.sessionId
    if (
      !admits(stack(), kind) ||
      (typeof named === "string" && sessions.child(named))
    )
      throw RequestError.methodNotFound(method)
  }

  /**
   * Runs one decoded command through the stack, its refusals as ACP errors. A
   * failed command writes one line, naming the request that sent it, its
   * Session, and its cause.
   */
  async function perform<K extends CommandKind>(
    kind: K,
    command: MemberCommands[K],
    execute: CommandNext<K>,
    requestId?: JsonRpcId
  ): Promise<CommandResults[K]> {
    // A command acts for the identity it began as: one that a logout, or the
    // next login, replaced while it was held reaches nothing.
    const { authentication } = context
    const acting = authentication?.member()
    const current: CommandNext<K> = (next) =>
      !authentication || authentication.member() === acting
        ? execute(next)
        : Promise.reject(authenticationRequired())
    try {
      return await runCommand(stack(), kind, command, current)
    } catch (cause) {
      const { sessionId } = command as { sessionId?: string | null }
      // A not-found of a command naming a Session names the one it named.
      const error = namingSession(
        cause instanceof CommandRefusedError
          ? refusalError(cause.refusal, cause.hint)
          : publicRequestError(context.publicError, cause),
        sessionId ?? undefined
      )
      context.logger.warn(
        {
          command: kind,
          requestId,
          ...(sessionId ? { sessionId } : {}),
          errorCode: publicCodeOf(error),
          // The public code hides why; the log redacts the cause it names.
          err: cause,
        },
        "connection.command.failed"
      )
      throw error
    }
  }

  /**
   * Decodes the client's reply to one request this connection was asked and
   * gives it through the stack. A request settled since, or never handed to
   * this member, is stale.
   */
  async function replied(
    sessionId: string,
    requestId: string,
    { kind, response }: ClientReply
  ) {
    const membership = sessions.membership(sessionId)
    if (!membership) return
    const request = membership.request(requestId)
    await perform(
      "answer",
      {
        sessionId,
        request,
        ...(kind === "permission"
          ? { reply: translators.replyFromPermission(request, response) }
          : {
              reply: translators.replyFromElicitation(request, response),
              answers: shownAnswers(request, response),
            }),
      },
      async ({ sessionId, ...answer }) => {
        await sessions
          .membership(sessionId)
          ?.answer(answer.request, answer.reply, answer.answers)
      }
    )
  }

  /**
   * The Agent a request addresses: the connection's own, which a request may
   * name but not replace, or on the shared address the one it names.
   */
  function agentOf(named: string | undefined) {
    if (context.agentId === undefined) return named
    if (named !== undefined && named !== context.agentId) throw invalidParams()
    return context.agentId
  }

  /** The Agent's folder as the gateway compares it, or `undefined`. */
  async function folderOf(agentId: string) {
    const folder = await catalog.folder(agentId)
    return folder === undefined ? undefined : normalizeFolder(folder)
  }

  /**
   * Refuses a Session of this connection's catalog rooted anywhere but its
   * Agent's folder, and anything the client asks the runtime to attach:
   * every runtime works out its own folder and servers, and never gets the
   * client's. A Session its stack scopes, as an invitation's, names none.
   * An empty `cwd` takes the Agent's folder, so aos-ui's own browser need not
   * echo a folder the gateway already knows.
   */
  async function requireFolder(
    agentId: string,
    params: Pick<
      NewSessionRequest,
      "cwd" | "mcpServers" | "additionalDirectories"
    >
  ) {
    if (params.mcpServers?.length)
      throw invalidParams("mcpServers must be empty")
    if (params.additionalDirectories?.length)
      throw invalidParams("additionalDirectories must be empty")
    const folder = await folderOf(agentId)
    if (folder === undefined) throw unsupported("no working folder")
    if (params.cwd !== "" && normalizeFolder(params.cwd) !== folder)
      throw invalidParams(`cwd must be ${folder}`)
  }

  /**
   * The rows a client can resume, reading into `folders` each Agent's folder
   * it lacks. A Session with no folder cannot be resumed, so it is not shown;
   * one Agent's unreadable folder leaves every other Agent's rows.
   */
  async function resumable(
    rows: readonly SessionRow[],
    folders: Map<string, string | undefined>
  ) {
    const others = [...new Set(rows.map((row) => row.agentId))].filter(
      (id) => !folders.has(id)
    )
    await Promise.all(
      others.map(async (id) => {
        const folder = await folderOf(id).catch((cause: unknown) => {
          const { code } = errorNotificationOf(context.publicError, cause)
          context.logger.warn(
            { agentId: id, errorCode: code },
            "session.list.folder_read_failed"
          )
          return null
        })
        if (folder === undefined)
          context.logger.info({ agentId: id }, "session.list.no_folder")
        folders.set(id, folder ?? undefined)
      })
    )
    return rows.filter((row) => folders.get(row.agentId) !== undefined)
  }

  /**
   * A setup answer's own fields, `_meta.hgw` beside the capabilities holding
   * `meta` too: the setup is the member's, as its stack showed it.
   */
  function answered(setup: MemberSetup, meta: Record<string, unknown> = {}) {
    const { meta: capabilities, ...lists } = setupAnswer(translators, setup)
    return { ...lists, _meta: { [HGW_META_KEY]: { ...meta, ...capabilities } } }
  }

  /**
   * Joins a Session the connection just created or forked, as its creator,
   * and reads what the answer tells it. The join lands with `landCreated`.
   */
  function joinCreated(client: AgentContext, sessionId: string) {
    return sessions.join(client, sessions.scope(sessionId)).setup()
  }

  /**
   * Lands the creator's join as its answer goes out, past every layer of its
   * stack: the row, and each reading again, follow the answer as updates, as
   * ACP has initial state in the answer rather than in updates before it.
   */
  function landCreated(sessionId: string) {
    sessions.membership(sessionId)?.joined()
  }

  /** Whether this client reads older pages itself (`initialize`). */
  let clientPagesHistory = false
  /** The elicitation modes this client declared it answers (`initialize`). */
  let elicitationModes = new Set<string>()

  /**
   * One older page of a Session this connection resumed, however it did, as
   * tagged updates ahead of the reply.
   */
  async function replayOlder({
    sessionId,
    cursor,
  }: MemberCommands["older-page"]): Promise<CommandResults["older-page"]> {
    const membership = sessions.membership(sessionId)
    if (!membership) throw sessionNotFound(sessionId)
    return context.channels.olderPage(membership, {
      cursor,
      offset: decodeHistoryCursor(cursor, maxOffset),
    })
  }

  /**
   * Resumes one Session on this connection and follows it. A command that
   * names its `scope` addresses a Session outside this connection's catalog,
   * and adopts nothing.
   */
  async function resume(
    command: MemberCommands["resume"],
    client: AgentContext,
    params: ResumeSessionRequest
  ): Promise<CommandResults["resume"]> {
    if (!command.scope && command.agentId !== undefined)
      sessions.adopt(command.sessionId, command.agentId)
    const scope = command.scope ?? sessions.scope(command.sessionId)
    if (!command.scope) await requireFolder(scope.agentId, params)
    const held = sessions.active(scope.sessionId)
    const membership = sessions.join(client, scope)
    try {
      return await context.channels.resume(membership, command, {
        fromStart: command.fromStart,
        positioned: command.positioned,
        paged: clientPagesHistory,
      })
    } catch (cause) {
      // ACP has a Session active from a resume that succeeded: what a
      // failed one joined leaves, and a Session already active stays so.
      if (membership !== held) sessions.leave(scope.sessionId, membership)
      throw cause
    }
  }

  /**
   * The Session's membership while it is active on this connection, as ACP
   * has a Session-scoped request need: `-32002` naming it otherwise.
   */
  function requireActive(sessionId: string) {
    const membership = sessions.active(sessionId)
    if (!membership) throw sessionNotFound(sessionId)
    return membership
  }

  /**
   * Admits one user turn in a Session active on this connection, answering
   * once the coordinator admitted or refused it; `signal` aborts the
   * admission. Only a first admission takes its stage, and the coordinator
   * releases it if the turn never starts: the client keeps its attachments
   * and stages them anew.
   */
  async function send(
    command: MemberCommands["send"],
    client: AgentContext,
    signal: AbortSignal
  ): Promise<CommandResults["send"]> {
    // Asked again past the stack, which a close may have overtaken.
    const held = requireActive(command.sessionId)
    const scope = command.scope ?? sessions.scope(command.sessionId)
    const { text, attachmentStageId, rewindSourceId } = command
    let stage: ReturnType<typeof context.attachmentStages.take>
    // A fresh invitation's first prompt created its Session, which it joins
    // anew; every other prompt goes to the membership it is active by.
    const membership = held.pending ? sessions.join(client, scope) : held
    try {
      const sent = await membership.startTurn(
        {
          // A send without a client id is one no repeat names.
          clientId: command.clientId ?? crypto.randomUUID(),
          sent: { text, attachmentStageId, rewindSourceId },
          // Bytes were staged over REST; the prompt references the batch by
          // id and the stage appends its server-owned content to the turn.
          prepare: async () => {
            if (attachmentStageId !== undefined) {
              stage = context.attachmentStages.take(
                scope.agentId,
                scope.sessionId,
                attachmentStageId
              )
              if (!stage) throw invalidParams()
            }
            let prompt = text
            try {
              if (stage) prompt = await stage.appendTo(text)
            } catch (cause) {
              // The coordinator never took the stage, so it is released here.
              await stage
                ?.cleanup()
                .catch((err: unknown) =>
                  context.logger.warn({ err }, "turn.stage.cleanup_failed")
                )
              throw cause
            }
            return {
              prompt,
              ...(rewindSourceId === undefined ? {} : { rewindSourceId }),
              ...(stage ? { stage } : {}),
            }
          },
        },
        (resent) => [
          ...echoedParts(command.content, stage?.artifactIds?.() ?? []),
          ...resentParts(resent),
        ],
        { quota: command.quota, signal, cancelled: cancelledBy(signal) }
      )
      readState?.reexpose(scope.agentId, scope.sessionId)
      return sent
    } finally {
      membership.joined()
    }
  }

  app.onRequest(methods.agent.initialize, async ({ params }) => {
    const client = HgwClientCapabilitiesMetaSchema.safeParse(
      params.capabilities?._meta?.[HGW_META_KEY] ?? {}
    )
    clientPagesHistory = client.success && client.data.historyPages
    const { elicitation } = params.capabilities ?? {}
    elicitationModes = new Set(
      (["form", "url"] as const).filter((mode) => elicitation?.[mode] != null)
    )
    // A connection still to authenticate learns nothing about the deployment
    // it reached. The handshake answers whatever state the runtime is in, as
    // the operator listener has no ACP authentication: a runtime it cannot
    // read leaves its title out, and each later request answers for itself.
    const { authentication } = context
    const info = authentication
      ? undefined
      : await catalog.info().catch((err: unknown) => {
          context.logger.warn({ err }, "acp.initialize.runtime_unreadable")
          return undefined
        })
    return {
      protocolVersion: ACP_PROTOCOL_VERSION,
      info: {
        name: "harness-gw",
        ...(info ? { title: info.runtime.name } : {}),
        version: GATEWAY_VERSION,
      },
      capabilities: {
        // Text and resource links are every agent's baseline; no runtime port
        // takes an image or embedded context, so neither is advertised.
        // A guest is bound to its one conversation, so it is offered no fork.
        session: authentication
          ? {}
          : {
              delete: {},
              ...(context.channels.forks ? { fork: {} } : {}),
            },
      },
      authMethods: authentication ? [...authentication.authMethods] : [],
      _meta: {
        [HGW_META_KEY]: {
          version: HGW_VERSION,
          role,
          extensions,
        },
      },
    }
  })

  // The operator listener authenticates its WebSocket upgrade instead.
  app.onRequest(methods.agent.auth.login, async ({ params }) => {
    const { authentication } = context
    if (!authentication)
      throw RequestError.methodNotFound(methods.agent.auth.login)
    if (
      !authentication.authMethods.some(
        ({ methodId }) => methodId === params.methodId
      )
    )
      throw authenticationRequired()
    const { token } = parseMeta(HgwLoginMetaSchema, params._meta)
    if (!(await authentication.authenticate(token)))
      throw authenticationRequired()
    context.handshakeComplete?.()
    return {}
  })

  // ACP ends the authenticated session and keeps the connection: the guest
  // leaves its Sessions, and its next gated request needs a login. Its
  // invitation stands.
  app.onRequest(methods.agent.auth.logout, async () => {
    const { authentication } = context
    if (!authentication)
      throw RequestError.methodNotFound(methods.agent.auth.logout)
    if (authentication.logout()) {
      sessions.close()
      context.handshakeRestart?.()
    }
    return {}
  })

  app.onRequest(
    methods.agent.session.new,
    async ({ params, client, requestId }) => {
      admit(methods.agent.session.new, "new")
      const meta = parseMeta(HgwSessionNewMetaSchema, params._meta)
      const agentId = agentOf(meta.agentId)
      if (agentId === undefined)
        throw invalidParams(
          `name the Agent, or connect to ${HGW_ACP_AGENTS_PATH}/<agentId>`
        )
      const { sessionId, setup } = await perform(
        "new",
        {
          agentId,
          ...(meta.title === undefined ? {} : { title: meta.title }),
          ...(meta.clientId === undefined ? {} : { clientId: meta.clientId }),
        },
        async ({ agentId, ...input }) => {
          await requireFolder(agentId, params)
          // A repeat of a client id answers the Session its first create made.
          const created = SessionCreateResponseSchema.parse(
            await context.channels.createSession(
              agentId,
              input,
              context.principalId
            )
          )
          const sessionId = created.session.id
          sessions.remember([{ id: sessionId, agentId }])
          return { sessionId, setup: await joinCreated(client, sessionId) }
        },
        requestId
      )
      landCreated(sessionId)
      return { sessionId, ...answered(setup) }
    }
  )

  // ACP's session/fork: a new Session holding the conversation so far, under
  // session/new's folder rules, which the client joins as its creator would.
  app.onRequest(
    methods.agent.session.fork,
    async ({ params, client, requestId }) => {
      admit(methods.agent.session.fork, "fork", params)
      // Only a runtime that forks is offered it.
      if (!context.channels.forks)
        throw RequestError.methodNotFound(methods.agent.session.fork)
      const { sessionId, setup } = await perform(
        "fork",
        { sessionId: params.sessionId },
        async (command) => {
          const scope = sessions.scope(command.sessionId)
          await requireFolder(scope.agentId, params)
          const forked = SessionCreateResponseSchema.parse(
            await context.channels.forkSession(scope)
          )
          const sessionId = forked.session.id
          sessions.remember([{ id: sessionId, agentId: scope.agentId }])
          return { sessionId, setup: await joinCreated(client, sessionId) }
        },
        requestId
      )
      landCreated(sessionId)
      return { sessionId, ...answered(setup) }
    }
  )

  app.onRequest(methods.agent.session.list, async ({ params, requestId }) => {
    admit(methods.agent.session.list, "list")
    const meta = parseMeta(HgwSessionListMetaSchema, params._meta)
    const agentId = agentOf(meta.agentId)
    const filter = params.cwd == null ? undefined : normalizeFolder(params.cwd)
    /** Each listed Agent's folder, read once for this request. */
    const folders = new Map<string, string | undefined>()
    const listed = await perform(
      "list",
      {
        ...(agentId === undefined ? {} : { agentId }),
        offset: decodeCursor(params.cursor),
      },
      async ({ agentId, offset }) => {
        if (agentId !== undefined) {
          const folder = await folderOf(agentId)
          if (folder === undefined) throw unsupported("no working folder")
          if (filter !== undefined && filter !== folder) return { rows: [] }
          folders.set(agentId, folder)
        }
        const page = await catalog.list(agentId, offset)
        const rows = (await resumable(page.rows, folders)).filter(
          (row) => filter === undefined || filter === folders.get(row.agentId)
        )
        sessions.remember(rows)
        return { ...page, rows }
      },
      requestId
    )
    return {
      sessions: listed.rows.map((row) =>
        sessionInfoOf(row, folders.get(row.agentId)!)
      ),
      ...(listed.nextOffset === undefined
        ? {}
        : { nextCursor: encodeCursor(listed.nextOffset) }),
    }
  })

  // The Sessions a query matches, as `session/list` entries.
  app.onRequest(
    HGW_METHODS.sessions.search,
    undecoded,
    async ({ params: raw, requestId }) => {
      admit(HGW_METHODS.sessions.search, "search")
      const meta = parseMeta(
        HgwSessionSearchMetaSchema,
        (raw as { _meta?: Record<string, unknown> } | null | undefined)?._meta
      )
      const agentId = agentOf(meta.agentId)
      const folders = new Map<string, string | undefined>()
      const found = await perform(
        "search",
        { ...(agentId === undefined ? {} : { agentId }), query: meta.query },
        async ({ agentId, query }) => {
          if (agentId !== undefined) {
            const folder = await folderOf(agentId)
            if (folder === undefined) throw unsupported("no working folder")
            folders.set(agentId, folder)
          }
          const { rows } = await catalog.search(agentId, query)
          const shown = await resumable(rows, folders)
          sessions.remember(shown)
          return { rows: shown }
        },
        requestId
      )
      return {
        sessions: found.rows.map((row) =>
          sessionInfoOf(row, folders.get(row.agentId)!)
        ),
      }
    }
  )

  app.onRequest(
    methods.agent.session.resume,
    async ({ params, client, requestId }) => {
      const method = methods.agent.session.resume
      stack()
      const replay = replayCursor(params.replayFrom)
      if (replay.from === "before") {
        const { cursor } = replay
        admit(method, "older-page", params)
        const { page, setup } = await perform(
          "older-page",
          { sessionId: params.sessionId, cursor },
          async (command) => {
            // Only a Session of this connection's catalog has an owner here.
            const agentId = sessions.owner(command.sessionId)
            if (agentId !== undefined) await requireFolder(agentId, params)
            return replayOlder(command)
          },
          requestId
        )
        return answered(setup, { history: historyCursor(page, maxOffset) })
      }
      admit(method, "resume", params)
      const meta = parseMeta(HgwSessionResumeMetaSchema, params._meta)
      const agentId = agentOf(meta.agentId)
      const resumed = await perform(
        "resume",
        {
          sessionId: params.sessionId,
          ...(replay.from === "position" ? replay.position : {}),
          ...(agentId === undefined ? {} : { agentId }),
          fromStart: replay.from === "start",
          positioned: replay.from === "position",
        },
        (command) => resume(command, client, params),
        requestId
      )
      const { history, setup } = resumed
      return answered(
        setup,
        history === undefined
          ? {}
          : { history: historyCursor(history, maxOffset) }
      )
    }
  )

  /** The prompts still passing the stack, which a cancel sent later covers. */
  const passing = new Set<{ sessionId: string; passed: Promise<void> }>()

  app.onRequest(
    methods.agent.session.prompt,
    async ({ params, client, signal, requestId }) => {
      admit(methods.agent.session.prompt, "send", params)
      // Refused before the stack, so a prompt of a Session not active here
      // creates nothing, a fresh invitation's conversation included.
      requireActive(params.sessionId)
      const meta = parseMeta(HgwPromptMetaSchema, params._meta)
      if (params.prompt.some(isUnadvertisedBlock)) throw invalidParams()
      const blocks =
        meta.rewindSourceId === undefined
          ? params.prompt
          : withoutResentLinks(params.prompt, meta.attachmentStageId)
      const text = promptText(blocks)
      // A turn of attachments alone carries no text: its stage supplies the turn,
      // or, for a rewind, the turn it replaces.
      if (
        !text &&
        meta.attachmentStageId === undefined &&
        meta.rewindSourceId === undefined
      )
        throw invalidParams()
      // ACP answers a cancelled prompt as cancelled only before its message
      // is inserted: the admission is aborted until the provider has it, and
      // from then on the prompt is answered as it stands, and only
      // session/cancel stops its turn.
      const { promise: passed, resolve: pass } = Promise.withResolvers<void>()
      const prompt = { sessionId: params.sessionId, passed }
      passing.add(prompt)
      try {
        const { messageId } = await perform(
          "send",
          {
            sessionId: params.sessionId,
            content: promptParts(blocks),
            text,
            ...meta,
          },
          (command) => {
            const sent = send(command, client, signal)
            pass()
            return sent
          },
          requestId
        )
        return { messageId }
      } finally {
        passing.delete(prompt)
        pass()
      }
    }
  )

  app.onNotification(methods.agent.session.cancel, async ({ params }) => {
    context.logger.info({ sessionId: params.sessionId }, "acp.turn.cancel")
    // An unauthenticated guest reaches nothing here.
    if (!sessions.identity()) return
    admit(methods.agent.session.cancel, "stop")
    // A child is stopped through the Session that owns it, and only where its
    // runtime stops it alone; any other cancel naming one asks for nothing.
    const child = sessions.child(params.sessionId)
    if (child) {
      const owner = sessions.rootOf(params.sessionId)
      if (!child.cancellable || owner === undefined) return
      await perform("stop", { sessionId: owner }, async (command) => {
        const membership = sessions.membership(command.sessionId)
        if (!membership) return
        await membership
          .cancelChild(params.sessionId)
          .catch((cause: unknown) => membership.report(cause))
      })
      return
    }
    // The stack looks up an invited Session for a prompt and not for a Stop.
    await Promise.all(
      [...passing]
        .filter(({ sessionId }) => sessionId === params.sessionId)
        .map(({ passed }) => passed)
    )
    await perform("stop", { sessionId: params.sessionId }, async (command) => {
      // Only a joined Session has a member.
      const membership = sessions.membership(command.sessionId)
      if (!membership) return
      await membership
        .cancel()
        .catch((cause: unknown) => membership.report(cause))
    })
  })

  app.onRequest(
    methods.agent.session.setConfigOption,
    async ({ params, requestId }) => {
      admit(methods.agent.session.setConfigOption, "set-config", params)
      const write = translators.configWriteOf(params.configId, params.value)
      const { models } = await perform(
        "set-config",
        { sessionId: params.sessionId, ...(write ? { write } : {}) },
        async (command) => {
          // A fresh invitation has no Session to configure.
          const membership = sessions.membership(command.sessionId)
          if (!membership) throw sessionNotFound(command.sessionId)
          if (!command.write) throw invalidParams()
          // ACP refuses a value the option does not offer, or a `type` it
          // does not take, with invalid params, and changes nothing.
          const offered = translators.configOptionsOf(
            await context.channels.models(membership.scope)
          )
          if (!offers(offered, params)) throw invalidParams()
          return {
            models: await context.channels.switchModel(
              membership,
              command.write
            ),
          }
        },
        requestId
      )
      return { configOptions: translators.configOptionsOf(models) }
    }
  )

  app.onRequest(methods.agent.session.close, async ({ params, requestId }) => {
    admit(methods.agent.session.close, "close", params)
    await perform(
      "close",
      { sessionId: params.sessionId, stopsBackground: true },
      // As ACP closes a Session: its work stops, for every member, this
      // member is shown how its turn ended, and then this connection leaves
      // it. A close that could not stop the work answers why, and leaves the
      // Session active here, as a close that failed changes nothing else.
      async (command) => {
        const membership = sessions.membership(command.sessionId)
        // ACP's close is idempotent: a Session not active on this connection,
        // one already closed or gone or never known, closes as a close does,
        // with `{}`. A fresh invitation's, which has no Session yet, leaves.
        if (!membership) return sessions.part(command.sessionId)
        const { scope } = membership
        // The whole close, each step in turn, shares one deadline.
        await context.channels.closing(async (signal) => {
          await membership.closeTurn(signal)
          // ACP's close also stops the background work, unlike its cancel:
          // everything in the latest list this connection was shown, where
          // the member's stack lets its close stop any, and nothing that
          // list left out, as a child never announced here.
          if (command.stopsBackground)
            await context.channels.stopBackground(
              scope,
              signal,
              membership
                .backgroundWork()
                .filter(
                  (item) =>
                    item.kind === "terminal" ||
                    owns(command.sessionId, item.childSessionId)
                )
            )
          sessions.part(command.sessionId)
          // A Session no prompt reached, which nothing else holds, is freed
          // now.
          await context.channels.closed(scope, signal)
        })
      },
      requestId
    )
    return {}
  })

  app.onRequest(methods.agent.session.delete, async ({ params, requestId }) => {
    admit(methods.agent.session.delete, "delete", params)
    await perform(
      "delete",
      { sessionId: params.sessionId },
      async (command) => {
        const agentId = sessions.owner(command.sessionId) ?? context.agentId
        // The shared address cannot tell whose Session an id it never listed
        // is, so it holds none by that id to delete; ACP has a delete of a
        // Session that never existed "succeed silently".
        if (agentId === undefined) return
        const scope = catalog.scope(agentId, command.sessionId)
        // A Session its Agent cannot find is already gone.
        if (scope) {
          // As ACP deletes a Session active anywhere: closed first, on every
          // connection, its turn stopped and each member shown how it ended,
          // this one before its answer as its close would show it, and its
          // background work stopped, so a runtime that refuses to delete a
          // running Session is never asked to. Once the runtime holds it no
          // longer, this connection leaves it, as its close would, and every
          // other member is told it is gone; a delete that fails leaves this
          // connection on it, as a failed close does. The whole delete shares
          // one deadline: one that lands after it was answered as unconfirmed
          // tells this connection it is gone too.
          await context.channels.closing(async (signal) => {
            await context.channels.stopWork(
              scope,
              signal,
              // A report naming another top-level Session is none of its own.
              (childSessionId) =>
                sessions.mayBeChildOf(
                  command.sessionId,
                  agentId,
                  childSessionId
                ),
              sessions.membership(command.sessionId)
            )
            try {
              await unlessAborted(
                catalog.delete(scope, () => {
                  if (!signal.aborted) sessions.part(command.sessionId)
                }),
                signal
              )
            } catch (cause) {
              if (
                publicCodeOf(publicRequestError(context.publicError, cause)) !==
                "not_found"
              )
                throw cause
            }
          })
        }
        sessions.forget(command.sessionId)
      },
      requestId
    )
    return {}
  })

  // Leaves a Session this connection joined, whose work goes on for the rest.
  app.onRequest(
    HGW_METHODS.session.part,
    undecoded,
    async ({ params: raw }) => {
      stack()
      const { sessionId } = HgwSessionPartRequestSchema.parse(raw)
      // A child is its parent's: parting one is as unavailable as joining it.
      if (sessions.child(sessionId))
        throw RequestError.methodNotFound(HGW_METHODS.session.part)
      sessions.part(sessionId)
      return {}
    }
  )

  app.onRequest(
    HGW_METHODS.session.update,
    undecoded,
    async ({ params: raw, requestId }) => {
      admit(HGW_METHODS.session.update, "update", raw)
      const params = HgwSessionUpdateRequestSchema.parse(raw)
      const patch: MemberCommands["update"]["patch"] =
        params.unread === false
          ? { unread: false }
          : params.title !== undefined
            ? { title: params.title }
            : params.archived !== undefined
              ? { archived: params.archived }
              : params.pinned !== undefined
                ? { pinned: params.pinned }
                : { unread: true }
      await perform(
        "update",
        { sessionId: params.sessionId, patch },
        // The new row reaches each member of the Session; a connection that
        // is not one is not made one.
        async (command) => {
          const scope = sessions.scope(command.sessionId)
          const unread =
            "unread" in command.patch ? command.patch.unread : undefined
          // Before the write, so no acknowledgement on its way reads it again.
          if (unread === true)
            readState?.keepUnread(scope.agentId, scope.sessionId)
          try {
            await catalog.update(scope, command.patch)
          } catch (cause) {
            // A refused Mark unread keeps nothing.
            if (unread === true)
              readState?.reexpose(scope.agentId, scope.sessionId)
            throw cause
          }
          // An explicit read ends what this connection kept unread.
          if (unread === false)
            readState?.reexpose(scope.agentId, scope.sessionId)
        },
        requestId
      )
      return {}
    }
  )

  app.onRequest(
    HGW_METHODS.session.steer,
    undecoded,
    async ({ params: raw, requestId }) => {
      admit(HGW_METHODS.session.steer, "steer", raw)
      const params = HgwSteerRequestSchema.parse(raw)
      return await perform(
        "steer",
        {
          sessionId: params.sessionId,
          requestId: params.requestId,
          text: params.text,
        },
        async (command) => {
          // A connection steers only a Session it joined, as it stops one.
          const membership = sessions.membership(command.sessionId)
          if (!membership) throw sessionNotFound(command.sessionId)
          const steered = await membership.steer(
            command.requestId,
            command.text
          )
          readState?.reexpose(
            membership.scope.agentId,
            membership.scope.sessionId
          )
          return steered
        },
        requestId
      )
    }
  )

  app.onRequest(
    HGW_METHODS.session.withdraw,
    undecoded,
    async ({ params: raw, requestId }) => {
      admit(HGW_METHODS.session.withdraw, "withdraw", raw)
      return await perform(
        "withdraw",
        HgwWaitingPromptRequestSchema.parse(raw),
        async ({ sessionId, promptId }) => {
          const membership = sessions.membership(sessionId)
          if (!membership) throw sessionNotFound(sessionId)
          return { status: await membership.withdraw(promptId) }
        },
        requestId
      )
    }
  )

  app.onRequest(
    HGW_METHODS.session.steerWaiting,
    undecoded,
    async ({ params: raw, requestId }) => {
      admit(HGW_METHODS.session.steerWaiting, "steer-waiting", raw)
      await perform(
        "steer-waiting",
        HgwWaitingPromptRequestSchema.parse(raw),
        async ({ sessionId, promptId }) => {
          const membership = sessions.membership(sessionId)
          if (!membership) throw sessionNotFound(sessionId)
          await membership.steerWaiting(promptId)
        },
        requestId
      )
      return {}
    }
  )

  app.onRequest(
    HGW_METHODS.session.focus,
    undecoded,
    async ({ params: raw, requestId }) => {
      admit(HGW_METHODS.session.focus, "focus", raw)
      const { sessionId, foreground, idle } = HgwFocusRequestSchema.parse(raw)
      // A report naming no Session changes nothing; its answer is what the
      // browser probes its link for.
      if (sessionId === undefined) return {}
      await perform(
        "focus",
        {
          sessionId,
          foreground: foreground ?? sessionId !== null,
          idle: idle ?? false,
        },
        async (report: PresenceReport) => {
          context.presence?.set(
            context.principalId,
            context.connectionId,
            report
          )
          if (report.sessionId === null) {
            exposure = undefined
            return readState?.blur()
          }
          // A heartbeat re-sends an exposure this connection already
          // acknowledged.
          if (sameExposure(exposure, report)) return
          const agentId = sessions.owner(report.sessionId)
          if (agentId === undefined) return
          exposure = report
          readState?.focus(agentId, report.sessionId)
        },
        requestId
      )
      return {}
    }
  )

  app.onRequest(
    HGW_METHODS.agents.list,
    withoutParams,
    async ({ requestId }) => {
      admit(HGW_METHODS.agents.list, "agents")
      return await perform(
        "agents",
        {},
        async () => await catalog.agents(),
        requestId
      )
    }
  )

  app.onRequest(
    HGW_METHODS.agents.update,
    undecoded,
    async ({ params: raw, requestId }) => {
      admit(HGW_METHODS.agents.update, "update-agent")
      const { agentId, revision, ...patch } =
        HgwAgentUpdateRequestSchema.parse(raw)
      return await perform(
        "update-agent",
        { agentId, patch, revision },
        (command) =>
          catalog.updateAgent(command.agentId, command.patch, command.revision),
        requestId
      )
    }
  )

  app.onConnect(async (connection) => {
    const { logger } = context
    // The connection's logger already carries its `connectionId` and `role`.
    const owner = createOwner(
      connectionMachine(logger, context.clock ?? defaultClock),
      {
        logger,
        clock: context.clock ?? defaultClock,
        bindings: {},
      }
    )
    const { stack } = owner
    stack.defer(() => {
      sessions.close()
      context.presence?.clear(context.principalId, context.connectionId)
      readState?.close()
    })
    try {
      await connection.initialized
    } catch {
      // A handshake that failed, or a socket closed before it, opened nothing.
      owner.actor.send({ type: "closed" })
      return
    }
    // A connection that authenticates over ACP completes it at its login.
    if (!context.authentication) context.handshakeComplete?.()
    owner.actor.send({ type: "initialized" })
    // A connection that never finished its handshake is not an open ACP
    // connection, so the opened and closed lines always pair.
    logger.info({}, "acp.connection.opened")
    // The workspace's events reach this connection as its stack shows them.
    const show = (event: WorkspaceEvent) =>
      sessions.show(connection.client, event)
    if (activityFeed)
      stack.defer(
        activityFeed.open((activity) => show({ kind: "activity", activity }))
      )
    stack.defer(
      catalog.invalidation.subscribe(() =>
        show({ kind: "catalog-invalidated" })
      )
    )
    // A connection that authenticated over ACP ends with its credential.
    const expiry = context.authentication?.expire(() => connection.close())
    if (expiry) stack.defer(expiry)
    await connection.closed
    logger.info({}, "acp.connection.closed")
    owner.actor.send({ type: "closed" })
  })

  return app
}) satisfies HgwAcpAgentFactory
