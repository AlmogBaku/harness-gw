import { describe, expect, it } from "vitest"

import { useFakeClock } from "../../test/support/fake-clock"
import {
  createFileAccessTokenService,
  type FileAccessScope,
} from "./file-access-token"
import { createGuestInvitationService } from "./guest-invitation"

const scope: FileAccessScope = {
  role: "operator",
  agentId: "agent-1",
  sessionId: "session-1",
  toolCallId: "call-1",
}

/** The token with `claims` merged into its payload and its signature kept. */
function tampered(token: string, claims: Record<string, unknown>) {
  const [header, payload, signature] = token.split(".")
  const merged = {
    ...(JSON.parse(Buffer.from(payload, "base64url").toString()) as object),
    ...claims,
  }
  return [
    header,
    Buffer.from(JSON.stringify(merged)).toString("base64url"),
    signature,
  ].join(".")
}

describe("file access token", () => {
  it.each<[string, Partial<FileAccessScope>]>([
    ["another tool call", { toolCallId: "call-2" }],
    ["another Session", { sessionId: "session-2" }],
    ["another Agent", { agentId: "agent-2" }],
    ["another role", { role: "guest" }],
  ])("opens its own call and not %s", async (_, other) => {
    const tokens = createFileAccessTokenService()
    const { token } = await tokens.issue(scope)

    expect(await tokens.opens(token, scope)).toBe(true)
    expect(await tokens.opens(token, { ...scope, ...other })).toBe(false)
  })

  it("keeps a call's token and an Artifact's token apart, even for one id", async () => {
    const tokens = createFileAccessTokenService()
    const { role, agentId, sessionId } = scope
    const artifact: FileAccessScope = {
      role,
      agentId,
      sessionId,
      artifactId: "call-1",
    }
    const callToken = (await tokens.issue(scope)).token
    const artifactToken = (await tokens.issue(artifact)).token

    expect(await tokens.opens(artifactToken, artifact)).toBe(true)
    expect(
      await tokens.opens(artifactToken, { ...artifact, artifactId: "a-2" })
    ).toBe(false)
    expect(await tokens.opens(callToken, artifact)).toBe(false)
    expect(await tokens.opens(artifactToken, scope)).toBe(false)
  })

  it.each<[string, number | undefined, number]>([
    ["ten minutes", undefined, 600],
    ["no longer than an invitation ending in two minutes", 120, 120],
  ])("lasts %s", async (_, invitationLeft, lifetime) => {
    const clock = useFakeClock()
    const tokens = createFileAccessTokenService()
    const now = Math.floor(Date.now() / 1_000)
    const { token, expiresAt } = await tokens.issue(
      scope,
      invitationLeft === undefined ? undefined : now + invitationLeft
    )

    expect(expiresAt).toBe(now + lifetime)
    await clock.advance((lifetime - 1) * 1_000)
    expect(await tokens.opens(token, scope)).toBe(true)
    await clock.advance(1_000)
    expect(await tokens.opens(token, scope)).toBe(false)
  })

  it.each<[string, (token: string) => Promise<string>]>([
    [
      "a tampered token",
      async (token) =>
        tampered(token, { exp: Math.floor(Date.now() / 1_000) + 3_600 }),
    ],
    [
      "a token signed by a previous process",
      async () => (await createFileAccessTokenService().issue(scope)).token,
    ],
    [
      "an invitation",
      async () =>
        (
          await createGuestInvitationService({
            issuer: "aos-invite",
            audience: "aos-guest",
            deploymentId: "deployment-1",
            runtimeId: "runtime-1",
            keys: [{ id: "key-1", secret: new Uint8Array(32).fill(7) }],
          }).issue({ agentId: scope.agentId, ref: scope.sessionId })
        ).token,
    ],
  ])("refuses %s", async (_, offered) => {
    const tokens = createFileAccessTokenService()
    const { token } = await tokens.issue(scope)

    expect(await tokens.opens(await offered(token), scope)).toBe(false)
  })
})
