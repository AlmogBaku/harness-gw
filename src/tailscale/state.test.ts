import { describe, expect, it } from "vitest"

import type { TailscaleState } from "../../protocol/tailscale"
import { failedState, stateFromStatus, type TailscaleStatus } from "./state"

const SIGN_IN = "https://login.tailscale.com/a/0000synthetic"

describe("tailscale state", () => {
  it.each<[string, TailscaleStatus, TailscaleState]>([
    [
      "a running node under its DNS name",
      { BackendState: "Running", Self: { DNSName: "aos.tail1234.ts.net." } },
      { state: "running", url: "https://aos.tail1234.ts.net" },
    ],
    [
      "a running node with no DNS name yet",
      { BackendState: "Running", Self: { DNSName: "" } },
      { state: "starting" },
    ],
    [
      "a node with a sign-in URL",
      { BackendState: "NeedsLogin", AuthURL: SIGN_IN },
      { state: "needs_login", loginUrl: SIGN_IN },
    ],
    [
      "a node that needs a login but has no URL yet",
      { BackendState: "NeedsLogin", AuthURL: "" },
      { state: "starting" },
    ],
    [
      "a sign-in URL that is not https",
      { BackendState: "NeedsLogin", AuthURL: "http://login.example.test/a/1" },
      { state: "starting" },
    ],
    [
      "a sign-in URL that is not a URL",
      { BackendState: "NeedsLogin", AuthURL: "javascript:alert(1)" },
      { state: "starting" },
    ],
    [
      "a node still starting",
      { BackendState: "Starting" },
      { state: "starting" },
    ],
    [
      "a node with no state",
      { BackendState: "NoState", Self: null },
      { state: "starting" },
    ],
  ])("reads %s", (_, status, expected) => {
    expect(stateFromStatus(status)).toEqual(expected)
  })

  it("masks every secret in a failure, on one short line", () => {
    const authKey = "tskey-auth-synthetic"
    const credential = "c".repeat(32)
    const state = failedState(
      new Error(
        `start failed: ${authKey}\nlocalapi ${credential} ${"x".repeat(400)}`
      ),
      [authKey, credential, undefined]
    )

    expect(state.state).toBe("failed")
    const error = state.state === "failed" ? state.error! : ""
    expect(error).not.toContain(authKey)
    expect(error).not.toContain(credential)
    expect(error).not.toContain("\n")
    expect(
      error.startsWith("start failed: [redacted] localapi [redacted]")
    ).toBe(true)
    expect(error.length).toBeLessThanOrEqual(200)
  })
})
