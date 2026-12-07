import { createHash } from "node:crypto"
import { posix } from "node:path"

import type { Logger } from "../../lifecycle"
import type { McpAppFiles, McpAppView } from "../../protocol/mcp-apps"
import { artifactFileId } from "../../protocol/node"
import type { ViewIdentity } from "../../protocol/view-identity"
import type {
  FileAccessScope,
  FileAccessTokenService,
} from "../auth/file-access-token"
import type { ViewIdentityService } from "../auth/view-identity"
import type { McpAppsConfig } from "../config"
import {
  readablePath,
  serverAllowed,
  servesFiles,
  withheldArguments,
  type AppFileCall,
  type AppFileCalls,
  type AppFolderSet,
} from "../core/app-files"
import { isAosUiServerName } from "../core/aos-tool-names"
import { coreFailure } from "../core/failures"
import type {
  ServerFileReader,
  ServerRuntime,
  SessionScope,
} from "../core/runtime"
import { encodedFilename } from "./http"

/**
 * The files an MCP App's tool call names, read by its view. `open` offers one
 * address per argument that names a file, all under one token, and withholds
 * from the view every argument that starts with `/`. A read is judged on every
 * request: its token, or the listener's own login without one, then the call,
 * then the folder rules. A bad token or login answers 401, and a written path
 * the folders refuse an empty 403; every other refusal answers one empty 404.
 * Each logs only its reason.
 *
 * A published Artifact opens in the configured viewer the same way, with one
 * address, `path`, for its own bytes. Those are read by id as the listener's
 * content route reads them, so no folder rule applies.
 *
 * A tool call's view whose role may read at least one of its files also gets
 * a signed identity beside its addresses, for its own server to verify; a
 * published Artifact's view gets none.
 */

/**
 * The file route's settings, and the services its tokens, view identities,
 * and lookups use.
 */
export type AppFileOptions = ReturnType<typeof appFileSettings> & {
  fileTokens: FileAccessTokenService
  viewIdentity: ViewIdentityService
  calls: AppFileCalls
  logger: Logger
}

/** One listener's reach: its role, its API root, and the sets a read must pass. */
export type AppFileGrant = {
  options: AppFileOptions
  role: FileAccessScope["role"]
  /** The listener's API root, such as `/api/v1`. */
  root: string
  sets: readonly AppFolderSet[]
  /** Whether a read needs the runtime's real path, as a guest's does. */
  requiresRealPath: boolean
}

/** What a view opened on: one tool call, or one published Artifact. */
export type AppSubjectId = { toolCallId: string } | { artifactId: string }

/** The view a request names, as its path carries it. */
export type AppTarget = { agentId: string; sessionId: string } & AppSubjectId

/** A published Artifact as its listener read it by id. */
export type PublishedArtifact = Awaited<ReturnType<ServerRuntime["artifact"]>>

/**
 * A view's subject as a route resolved it. An Artifact comes with `read`, the
 * listener's own way to read it by id, which throws as gone for one the
 * Session lacks.
 */
export type AppSubject =
  | { toolCallId: string }
  | {
      artifactId: string
      read: (scope: SessionScope) => Promise<PublishedArtifact>
    }

/** The subject's id alone, as a token and a log line name it. */
export function subjectId(subject: AppSubject): AppSubjectId {
  return "toolCallId" in subject
    ? { toolCallId: subject.toolCallId }
    : { artifactId: subject.artifactId }
}

/** The one address an Artifact's view gets: the name its viewer reads. */
export const ARTIFACT_FILE_ARGUMENT = "path"

/** A view's subject as an MCP App route resolved it. */
export type AppFileContext = {
  runtime: ServerRuntime
  scope: SessionScope
  subject: AppSubject
  request: Request
  /** Absent where the listener serves no files; paths are withheld all the same. */
  files?: AppFileGrant
  /** When the listener's own login ends, in Unix seconds; a token ends by then. */
  notAfter?: number
  /** Who sent the request, as a view identity's `sub` names them. */
  principal: string
  /** The Session's title, where the listener shows it; a view identity names it. */
  sessionTitle?: string
}

type FolderSetConfig = NonNullable<McpAppsConfig["files"]>["operator"]

/**
 * The configured settings with their defaults filled: `aos-ui`'s calls, the
 * Agent folder for operators, nothing for guests, `aos-ui`'s artifact view
 * for published Artifacts, and each call's reads and renewals limited per
 * second apart from its view's own requests.
 */
export function appFileSettings(configured: McpAppsConfig["files"]) {
  const folders = (
    set: FolderSetConfig,
    agentFolder: boolean
  ): AppFolderSet => ({
    agentFolder: set?.agentFolder ?? agentFolder,
    allow: set?.allow ?? [],
    deny: set?.deny ?? [],
  })
  return {
    servers: configured?.servers ?? ["aos-ui"],
    operator: folders(configured?.operator, true),
    guest: folders(configured?.guest, false),
    viewer: configured?.viewer ?? {
      server: "aos-ui",
      resource: "ui://aos-ui/artifact",
    },
    ratePerSecond: 50,
  }
}

/** The policy every answer but a PDF's carries, so no file runs as a page. */
const SANDBOX = "default-src 'none'; frame-ancestors 'none'; sandbox"
/** One byte range, the only kind a runtime is asked for. */
const SINGLE_RANGE = /^bytes=(?:\d{1,16}-\d{0,16}|-\d{1,16})$/u
/** The only runtime headers a file answer passes on. */
const PASSED_HEADERS = ["content-length", "content-range", "accept-ranges"]
/**
 * The types a file keeps as the runtime reported them. None of them runs or
 * renders as a document: images, PDF, and the audio and video containers a
 * native player opens. A media type outside the list, such as an `+xml` one
 * a browser renders as a page or a playlist that fetches more, goes out as
 * bytes a browser only saves.
 */
const KEPT_TYPES: ReadonlySet<string> = new Set([
  "application/pdf",
  "audio/aac",
  "audio/flac",
  "audio/mp4",
  "audio/mpeg",
  "audio/ogg",
  "audio/wav",
  "audio/webm",
  "audio/x-m4a",
  "audio/x-wav",
  "image/avif",
  "image/bmp",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
  "video/mp4",
  "video/ogg",
  "video/quicktime",
  "video/webm",
])
const CHARSET = /;\s*charset="?([\w.:-]{1,40})"?\s*(?:;|$)/iu

/** The type a file goes out as: kept, plain text, or bytes a browser only saves. */
function servedType(reported: string | null) {
  const type = (reported ?? "").split(";", 1)[0].trim().toLowerCase()
  if (KEPT_TYPES.has(type)) return type
  if (!type.startsWith("text/")) return "application/octet-stream"
  const charset = CHARSET.exec(reported ?? "")?.[1]
  return charset ? `text/plain; charset=${charset}` : "text/plain"
}

/** The Agent's folder, asked only when a set serves it. */
async function agentFolderOf(
  runtime: ServerRuntime,
  sets: readonly AppFolderSet[],
  agentId: string
) {
  return sets.some((set) => set.agentFolder)
    ? runtime.agentFolder(agentId)
    : undefined
}

/** Stops reading an answer whose body goes nowhere. */
function discard(response: Response) {
  response.body?.cancel().catch(() => undefined)
}

/** The path a subject's file addresses sit below, on the listener's root. */
function filesBase(context: AppFileContext, grant: AppFileGrant) {
  const { scope } = context
  const subject = subjectId(context.subject)
  return [
    grant.root,
    "agents",
    encodeURIComponent(scope.agentId),
    "sessions",
    encodeURIComponent(scope.sessionId),
    ...("toolCallId" in subject
      ? ["tool-calls", encodeURIComponent(subject.toolCallId)]
      : ["artifacts", encodeURIComponent(subject.artifactId)]),
    "app/files",
  ].join("/")
}

/**
 * Whether `uri` is one of the subject's own file addresses on a listener
 * serving files: an absolute `http(s)` URL whose path is the subject's file
 * route, `filesBase` and one argument, as `open` wrote it. Its origin and its
 * query are whatever the browser sent; the file route judges the token when
 * the view's server reads the address.
 */
export function isOwnFileAddress(context: AppFileContext, uri: string) {
  if (!context.files) return false
  let url: URL
  try {
    url = new URL(uri)
  } catch {
    return false
  }
  const base = `${filesBase(context, context.files)}/`
  const argument = url.pathname.slice(base.length)
  return (
    ["http:", "https:"].includes(url.protocol) &&
    url.pathname.startsWith(base) &&
    argument !== "" &&
    !argument.includes("/")
  )
}

/**
 * One address per name under one token for the subject, for the listener's
 * role, and when the token ends, in Unix seconds.
 */
async function addressed(
  context: AppFileContext,
  grant: AppFileGrant,
  names: readonly string[]
): Promise<{ files: McpAppFiles; expiresAt: number }> {
  const { scope } = context
  const { token, expiresAt } = await grant.options.fileTokens.issue(
    {
      role: grant.role,
      agentId: scope.agentId,
      sessionId: scope.sessionId,
      ...subjectId(context.subject),
    },
    context.notAfter
  )
  const base = filesBase(context, grant)
  return {
    files: {
      addresses: Object.fromEntries(
        names.map((name) => [
          name,
          `${base}/${encodeURIComponent(name)}?token=${token}`,
        ])
      ),
      expiresAt: new Date(expiresAt * 1_000).toISOString(),
    },
    expiresAt,
  }
}

/** The one address an Artifact's view reads its bytes from, and no identity. */
export async function artifactFiles(
  context: AppFileContext,
  grant: AppFileGrant
): Promise<McpAppFiles> {
  return (await addressed(context, grant, [ARTIFACT_FILE_ARGUMENT])).files
}

/**
 * A Session as a view identity names it: 16 hex digits of a SHA-256 of its
 * Agent and native id. Both listeners name it alike, though a guest's path
 * names its invitation's reference, and the native id never leaves.
 */
function identitySession(scope: SessionScope) {
  return createHash("sha256")
    .update(`${scope.agentId}\u0000${scope.providerSessionId}`)
    .digest("hex")
    .slice(0, 16)
}

/**
 * The identity `call`'s view gets beside its addresses, ending when they do:
 * none unless the folders let the listener's role read at least one of its
 * files, judged as a read judges the path as written, and its real path
 * where the role needs one. `files` names those arguments alone, each by
 * `artifactFileId` of its written path. A real path the runtime does not
 * answer for leaves its argument out, so the view still opens.
 */
async function viewIdentity(
  context: AppFileContext,
  grant: AppFileGrant,
  call: AppFileCall,
  reader: ServerFileReader,
  agentFolder: string | undefined,
  expiresAt: number
): Promise<ViewIdentity | undefined> {
  const { scope, request } = context
  const realPath =
    grant.requiresRealPath && reader.realPath
      ? (path: string) => reader.realPath!(scope, path, request.signal)
      : undefined
  const readable = await Promise.all(
    [...call.servable].map(async ([name, written]) => {
      const verdict = await readablePath(
        grant.sets,
        agentFolder,
        written,
        realPath
      ).catch(() => undefined)
      return verdict?.ok ? [[name, artifactFileId(written)] as const] : []
    })
  )
  const files = Object.fromEntries(readable.flat())
  if (Object.keys(files).length === 0) return undefined
  return grant.options.viewIdentity.mint({
    aud: isAosUiServerName(call.server) ? "aos-ui" : call.server,
    sub: context.principal,
    agent: scope.agentId,
    session: identitySession(scope),
    ...(context.sessionTitle && { sessionTitle: context.sessionTitle }),
    files,
    exp: expiresAt,
  })
}

/**
 * The files `call` offers its view: one address per servable argument, under
 * one token for the listener's role, and the view's identity where it earns
 * one. Empty where the listener reads none.
 */
export async function appFiles(
  context: AppFileContext,
  grant: AppFileGrant,
  call: AppFileCall
): Promise<McpAppFiles> {
  const { runtime, scope } = context
  const reader = runtime.readFile
  if (
    call.servable.size === 0 ||
    !reader ||
    (grant.requiresRealPath && !reader.realPath) ||
    !serverAllowed(grant.options.servers, call.server)
  )
    return { addresses: {} }
  const agentFolder = await agentFolderOf(runtime, grant.sets, scope.agentId)
  if (!servesFiles(grant.sets, agentFolder)) return { addresses: {} }
  const { files, expiresAt } = await addressed(context, grant, [
    ...call.servable.keys(),
  ])
  const identity = await viewIdentity(
    context,
    grant,
    call,
    reader,
    agentFolder,
    expiresAt
  )
  return identity ? { ...files, identity } : files
}

/**
 * `view` with every top-level argument that starts with `/` withheld from its
 * `toolInput`, as are the stored call's servable ones whatever the view's copy
 * holds, and `files` in their place. A view with none comes back as it was.
 */
export async function offerAppFiles(
  view: McpAppView,
  context: AppFileContext,
  toolCallId: string
): Promise<McpAppView> {
  const { runtime, scope, files } = context
  const call =
    files &&
    (await files.options.calls.lookup(
      runtime.mcpApps,
      scope,
      toolCallId,
      context.request.signal
    ))
  const withheld = new Set([
    ...withheldArguments(view.toolInput ?? {}),
    ...(call?.servable.keys() ?? []),
  ])
  if (withheld.size === 0) return view
  const { toolInput, ...rest } = view
  return {
    ...rest,
    ...(toolInput && {
      toolInput: Object.fromEntries(
        Object.entries(toolInput).filter(([name]) => !withheld.has(name))
      ),
    }),
    files:
      files && call ? await appFiles(context, files, call) : { addresses: {} },
  }
}

/** Names a file answer's type and filename; a PDF drops the sandbox policy. */
function describedFile(
  headers: Headers,
  reported: string | null | undefined,
  filename: string
) {
  const type = servedType(reported ?? null)
  headers.set("content-type", type)
  headers.set(
    "content-disposition",
    `inline; filename*=UTF-8''${encodedFilename(filename)}`
  )
  // A browser shows no PDF under `sandbox`; the listener's policy holds.
  if (type === "application/pdf") headers.delete("content-security-policy")
}

/**
 * One file request, whichever listener it reached. For a tool call, only the
 * runtime's 200, 206, or 416 reaches the client, with only the headers
 * `PASSED_HEADERS` names and a type `servedType` narrows; its body streams,
 * and stops with the client. An Artifact answers its whole bytes, typed the
 * same way.
 */
export async function answerAppFile<Login>(input: {
  request: Request
  runtime: ServerRuntime
  grant: AppFileGrant
  target: { agentId: string; sessionId: string }
  /** The subject, read under the login that admitted a request with no token. */
  subject: (login?: Login) => AppSubject
  argument: string
  allow: (target: AppTarget) => boolean
  /** The listener's own login for a request that sent no token; none answers 401. */
  login: () => Promise<Login | undefined>
  /** The Session the target names; one the runtime lacks throws as gone. */
  scope: () => Promise<SessionScope>
}): Promise<Response> {
  const { request, runtime, grant } = input
  const target: AppTarget = { ...input.target, ...subjectId(input.subject()) }
  const { logger, fileTokens, calls, servers } = grant.options
  const token = new URL(request.url).searchParams.get("token")
  const headers = new Headers({ "content-security-policy": SANDBOX })
  const empty = (status: number) => new Response(null, { status, headers })
  const refused = (reason: string, status = 404) => {
    logger.info({ reason, ...target }, "app_file.refused")
    return empty(status)
  }
  const unavailable = (reason: string) => {
    logger.warn({ reason, ...target }, "app_file.unavailable")
    return empty(503)
  }
  const login = token === null ? await input.login() : undefined
  const admitted =
    token === null
      ? login !== undefined
      : await fileTokens.opens(token, { role: grant.role, ...target })
  if (!admitted) return empty(401)
  const subject = input.subject(login)
  if (!input.allow(target)) return empty(429)
  try {
    const scope = await input.scope()
    if ("read" in subject) {
      if (input.argument !== ARTIFACT_FILE_ARGUMENT)
        return refused("argument_not_servable")
      const artifact = await subject.read(scope)
      headers.set("content-length", String(artifact.bytes.byteLength))
      describedFile(headers, artifact.mimeType, artifact.filename)
      return new Response(
        request.method === "HEAD" ? null : Buffer.from(artifact.bytes),
        { status: 200, headers }
      )
    }
    const reader = runtime.readFile
    if (!reader || (grant.requiresRealPath && !reader.realPath))
      return refused("no_reader")
    const call = await calls.lookup(
      runtime.mcpApps,
      scope,
      subject.toolCallId,
      request.signal
    )
    if (!call) return refused("call_unknown")
    if (!serverAllowed(servers, call.server))
      return refused("server_not_allowed")
    const written = call.servable.get(input.argument)
    if (written === undefined) return refused("argument_not_servable")
    const verdict = await readablePath(
      grant.sets,
      await agentFolderOf(runtime, grant.sets, scope.agentId),
      written,
      reader.realPath &&
        ((path) => reader.realPath!(scope, path, request.signal))
    )
    // The folders judge the written path by the configuration alone, so their
    // refusal says so; a refusal the file system decides stays a 404.
    if (!verdict.ok)
      return refused(verdict.reason, verdict.reason === "denied" ? 403 : 404)
    const range = request.headers.get("range")
    const upstream = await reader.read(scope, verdict.path, {
      ...(range !== null && SINGLE_RANGE.test(range) ? { range } : {}),
      signal: request.signal,
    })
    if (upstream.status === 403 || upstream.status === 404) {
      discard(upstream)
      return refused(upstream.status === 403 ? "runtime_refused" : "missing")
    }
    if (![200, 206, 416].includes(upstream.status)) {
      discard(upstream)
      return unavailable("runtime_status")
    }
    for (const name of PASSED_HEADERS) {
      const value = upstream.headers.get(name)
      if (value !== null) headers.set(name, value)
    }
    if (upstream.status === 416) {
      discard(upstream)
      // The length described the runtime's own body, which stays behind.
      headers.delete("content-length")
      return empty(416)
    }
    describedFile(
      headers,
      upstream.headers.get("content-type"),
      posix.basename(written)
    )
    if (request.method === "HEAD") {
      discard(upstream)
      return new Response(null, { status: upstream.status, headers })
    }
    return new Response(upstream.body, { status: upstream.status, headers })
  } catch (error) {
    return (coreFailure(error) ?? runtime.publicError(error))?.kind === "gone"
      ? refused("gone")
      : unavailable("failed")
  }
}
