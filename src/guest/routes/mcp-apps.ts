import type { Hono } from "hono"

import type { GuestBudget } from "../budget"

import type {
  GuestAuthorization,
  GuestOperation,
} from "../../auth/guest-invitation"
import { guestPrincipalId } from "../../auth/guest-request"
import * as ids from "../../core/ids"
import {
  ServerSessionNotFoundError,
  type ServerRuntime,
} from "../../core/runtime"
import {
  answerAppFile,
  type AppFileGrant,
  type AppSubject,
  type AppTarget,
} from "../../routes/app-files"
import { createFileReadQueue, GUEST_FILE_READS } from "../../routes/file-reads"
import {
  createMcpAppLimits,
  handleMcpAppRequest,
  JSON_TYPE,
  mcpAppParams,
  mcpAppRoutes,
  registerMcpAppKeysRoute,
} from "../../routes/mcp-apps"
import { emptyError, invitationError, type GuestRoutes } from "../context"
import { invitedArtifact, projectedArtifact } from "./content"

/**
 * The subject a guest path names. An Artifact reads as the guest content
 * route reads it; given the request's `authorization`, its name and type are
 * the projected ones, and one the projection refuses fails as unavailable.
 * A file read by token alone has no authorization.
 */
function guestSubject(
  runtime: ServerRuntime,
  budget: GuestBudget,
  target: AppTarget,
  authorization?: GuestAuthorization
): AppSubject {
  if ("toolCallId" in target) return { toolCallId: target.toolCallId }
  const { agentId, sessionId: ref, artifactId } = target
  return {
    artifactId,
    read: async (scope) => {
      const artifact = await invitedArtifact(
        runtime,
        budget,
        ref,
        agentId,
        scope.providerSessionId,
        artifactId
      )
      // The token is the authorization: only a filtered open or renewal of this
      // Artifact earned it, and it never outlives the invitation.
      if (!authorization) return artifact
      const projected = projectedArtifact(artifact, agentId, ref, authorization)
      if (!projected)
        throw new Error("The guest projection refused an Artifact")
      return {
        bytes: artifact.bytes,
        filename: projected.name,
        mimeType: projected.mediaType,
      }
    },
  }
}

/**
 * The guest listener's MCP App views: the invite's own Session only, read like
 * its artifacts, and a view's tool call authorized like the guest's own
 * message. A view identity names the guest by its invitation's principal,
 * and never the operator's Session title, which a guest is not shown.
 */
export function registerGuestMcpAppRoutes(app: Hono, routes: GuestRoutes) {
  const limit = createMcpAppLimits(
    routes.options.now,
    routes.options.files?.ratePerSecond
  )
  const fileReads = createFileReadQueue(GUEST_FILE_READS)
  const runtime = routes.options.runtime.runtime
  const configured = routes.options.files
  const files: AppFileGrant | undefined = configured && {
    options: configured,
    role: "guest",
    root: "/api/v1",
    // A guest reads only what an operator may read too.
    sets: [configured.guest, configured.operator],
    requiresRealPath: true,
  }
  const { routes: guestRoutes, filePaths } = mcpAppRoutes(
    "/api/v1/agents/:agentId/sessions/:sessionId",
    Boolean(files)
  )
  if (files) registerMcpAppKeysRoute(app, files.options)
  if (files)
    for (const path of filePaths)
      app.get(path, async (context) => {
        const target = mcpAppParams(context.req.param())
        const argument = context.req.param("argument")
        if (!target || !argument) return emptyError(404)
        const { agentId, sessionId: ref } = target
        return answerAppFile({
          request: context.req.raw,
          runtime,
          grant: files,
          target: { agentId, sessionId: ref },
          subject: (authorization) =>
            guestSubject(runtime, routes.artifactBudget, target, authorization),
          argument,
          allow: limit("files"),
          login: async () => {
            const identity = await routes.authenticate(context.req.raw)
            return identity
              ? routes.authorize(identity, agentId, ref, "artifacts:read")
              : undefined
          },
          scope: async () => {
            const resolved = await runtime.resolveInvitedSession(agentId, ref)
            if (!resolved) throw new ServerSessionNotFoundError()
            return {
              agentId,
              providerSessionId: resolved.providerSessionId,
              sessionId: ids.sessionId(ref),
            }
          },
        })
      })
  for (const [method, path, operation] of guestRoutes) {
    // A view's tool call and its context for the model both act as the
    // guest's own message does.
    const permission: GuestOperation =
      operation === "tools/call" || operation === "ui/update-model-context"
        ? "messages:create"
        : "artifacts:read"
    app[method](path, async (context) => {
      const identity = await routes.authenticate(context.req.raw)
      if (!identity) return invitationError()
      const target = mcpAppParams(context.req.param())
      if (!target) return emptyError(404)
      const { agentId, sessionId: ref } = target
      const authorization = routes.authorize(identity, agentId, ref, permission)
      if (!authorization) return emptyError(401)
      const resolved = await runtime.resolveInvitedSession(agentId, ref)
      if (!resolved) return emptyError(404)
      const outcome = await handleMcpAppRequest({
        runtime,
        scope: {
          agentId,
          providerSessionId: resolved.providerSessionId,
          sessionId: ids.sessionId(ref),
        },
        subject: guestSubject(
          runtime,
          routes.artifactBudget,
          target,
          authorization
        ),
        operation,
        request: context.req.raw,
        allow: limit(operation),
        // One invitation reads one file at a time.
        fileReads: (signal) => fileReads.take(identity.invitationId, signal),
        files,
        // A token ends with the invitation that earned it.
        notAfter: identity.authorizationExpiresAt,
        principal: guestPrincipalId(authorization),
      })
      if (outcome.ok)
        return "stream" in outcome
          ? context.body(outcome.stream, 200, JSON_TYPE)
          : context.json(outcome.body)
      return outcome.reason === "invalid_request"
        ? emptyError(400)
        : routes.projectedError(
            identity,
            agentId,
            ref,
            outcome.reason,
            outcome.status === 429 || outcome.status === 503,
            outcome.status,
            outcome.fileReason
          )
    })
  }
}
