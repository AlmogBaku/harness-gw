// @vitest-environment node

import {
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"

import { captureLogs } from "../../test/support/log-capture"
import type { ApnsRegistration, WebPushRegistration } from "../../protocol/push"
import {
  deviceOf,
  openPushRegistrations,
  PushRegistrationLimitError,
  PUSH_REGISTRATIONS_FILE,
} from "./registrations"

const directories: string[] = []

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true }))
  )
})

async function stateDir() {
  const directory = await mkdtemp(join(tmpdir(), "aos-push-state-"))
  directories.push(directory)
  return directory
}

const NOW = 1_700_000_000_000
const DAY_MS = 86_400_000

function registration(suffix: string): WebPushRegistration {
  return {
    subscription: {
      endpoint: `https://push.example.test/${suffix}`,
      keys: { p256dh: "A".repeat(87), auth: "B".repeat(22) },
    },
    locale: "en",
    categories: { input: true, failure: true, completion: false },
  }
}

/** An APNs device whose synthetic token ends in `digit`. */
function apns(digit: number): ApnsRegistration {
  return {
    transport: "apns",
    token: `${"0f".repeat(31)}0${digit}`,
    environment: "sandbox",
    locale: "en",
    categories: { input: true, failure: true, completion: false },
  }
}

describe("push subscription file", () => {
  it("keeps one device per endpoint or token across a reopen", async () => {
    const directory = await stateDir()
    const registrations = await openPushRegistrations({
      stateDir: directory,
      now: () => NOW,
    })
    const createdAt = new Date(NOW).toISOString()

    await registrations.put("operator", registration("device-1"))
    await registrations.put("operator", registration("device-2"))
    await registrations.put("operator", apns(1))
    await registrations.put("operator", apns(2))
    expect(registrations.list("operator")).toEqual([
      { ...registration("device-1"), createdAt },
      { ...registration("device-2"), createdAt },
      { ...apns(1), createdAt },
      { ...apns(2), createdAt },
    ])

    const replacement = {
      ...registration("device-1"),
      locale: "he" as const,
      categories: { input: false, failure: true, completion: true },
    }
    const apnsReplacement = { ...apns(1), environment: "production" as const }
    await registrations.put("operator", replacement)
    await registrations.put("operator", apnsReplacement)
    expect(registrations.list("operator")).toHaveLength(4)

    await registrations.remove("operator", {
      endpoint: registration("device-2").subscription.endpoint,
    })
    await registrations.remove("operator", {
      transport: "apns",
      token: apns(2).token,
    })

    const reopened = await openPushRegistrations({
      stateDir: directory,
      now: () => NOW,
    })
    expect(reopened.list("operator")).toEqual([
      { ...replacement, createdAt },
      { ...apnsReplacement, createdAt },
    ])
  })

  it("loads a file written before APNs, whose devices name no transport, as Web Push", async () => {
    const directory = await stateDir()
    const createdAt = new Date(NOW).toISOString()
    // The shape 0.17.0 writes, built here rather than copied from a deployment.
    const before = { ...registration("device-1"), createdAt }
    await writeFile(
      join(directory, PUSH_REGISTRATIONS_FILE),
      JSON.stringify({ version: 1, principals: { operator: [before] } }),
      { mode: 0o600 }
    )

    const registrations = await openPushRegistrations({
      stateDir: directory,
      now: () => NOW,
    })

    expect(registrations.list("operator")).toEqual([before])
    expect(deviceOf(before)).toEqual({ endpoint: before.subscription.endpoint })
    await registrations.put("operator", apns(1))
    const reopened = await openPushRegistrations({
      stateDir: directory,
      now: () => NOW,
    })
    expect(reopened.list("operator")).toEqual([
      before,
      { ...apns(1), createdAt },
    ])
  })

  it("removes a device stored more than 90 days ago, when asked and on open", async () => {
    const directory = await stateDir()
    let now = NOW
    const registrations = await openPushRegistrations({
      stateDir: directory,
      now: () => now,
    })
    await registrations.put("operator", registration("device-1"))
    await registrations.put("operator", apns(1))
    now += 30 * DAY_MS
    await registrations.put("operator", registration("device-2"))
    await registrations.put("operator", apns(2))

    now = NOW + 90 * DAY_MS
    await registrations.prune()
    expect(registrations.list("operator")).toHaveLength(4)
    now += 1
    await registrations.prune()
    expect(registrations.list("operator").map(deviceOf)).toEqual([
      { endpoint: registration("device-2").subscription.endpoint },
      { transport: "apns", token: apns(2).token },
    ])

    const reopened = await openPushRegistrations({
      stateDir: directory,
      now: () => NOW + 120 * DAY_MS + 1,
    })
    expect(reopened.list("operator")).toEqual([])
    const stored = JSON.parse(
      await readFile(join(directory, PUSH_REGISTRATIONS_FILE), "utf8")
    ) as { principals: Record<string, unknown[]> }
    expect(stored.principals).toEqual({})
  })

  it("keeps the devices in an owner-only file and leaves nothing beside it", async () => {
    const directory = await stateDir()
    const registrations = await openPushRegistrations({ stateDir: directory })

    await registrations.put("operator", registration("device-1"))

    const details = await stat(join(directory, PUSH_REGISTRATIONS_FILE))
    expect(details.mode & 0o077).toBe(0)
    expect(await readdir(directory)).toEqual([PUSH_REGISTRATIONS_FILE])
  })

  it("refuses the device past the limit, every transport counted, instead of evicting one", async () => {
    const directory = await stateDir()
    const registrations = await openPushRegistrations({
      stateDir: directory,
      maxPerPrincipal: 2,
    })
    await registrations.put("operator", registration("device-1"))
    await registrations.put("operator", apns(1))

    for (const device of [registration("device-3"), apns(3)])
      await expect(registrations.put("operator", device)).rejects.toThrow(
        PushRegistrationLimitError
      )

    expect(registrations.list("operator")).toHaveLength(2)
    // A device already registered still refreshes past the limit.
    await expect(
      registrations.put("operator", registration("device-1"))
    ).resolves.toBeUndefined()
    await expect(
      registrations.put("operator", apns(1))
    ).resolves.toBeUndefined()
  })

  it("starts empty and reports a file it cannot read, without its contents", async () => {
    const directory = await stateDir()
    await writeFile(
      join(directory, PUSH_REGISTRATIONS_FILE),
      '{"version":1,"principals":{"operator":[{"subscription":{"endpoint":"https://push.example.test/leak"}}]}}'
    )
    const logs = captureLogs()

    const registrations = await openPushRegistrations({
      stateDir: directory,
      logger: logs.logger,
    })

    expect(registrations.list("operator")).toEqual([])
    expect(logs.records()).toEqual([
      { level: "error", message: "push.registrations.invalid", fields: {} },
    ])
  })

  it("refuses to open a state directory that is not there", async () => {
    const directory = await stateDir()

    await expect(
      openPushRegistrations({ stateDir: join(directory, "missing") })
    ).rejects.toThrow("Push state directory")
  })

  it("lands both of two concurrent registrations", async () => {
    const directory = await stateDir()
    const registrations = await openPushRegistrations({ stateDir: directory })

    await Promise.all([
      registrations.put("operator", registration("device-1")),
      registrations.put("operator", registration("device-2")),
    ])

    const stored = JSON.parse(
      await readFile(join(directory, PUSH_REGISTRATIONS_FILE), "utf8")
    ) as { principals: Record<string, unknown[]> }
    expect(stored.principals["operator"]).toHaveLength(2)
  })

  it("keeps one principal's devices out of another's", async () => {
    const directory = await stateDir()
    const registrations = await openPushRegistrations({ stateDir: directory })

    await registrations.put("operator", registration("device-1"))
    await registrations.put("guest-7", registration("device-2"))

    expect(registrations.list("operator")).toHaveLength(1)
    expect(registrations.list("guest-7")).toHaveLength(1)
    expect(registrations.list("nobody")).toEqual([])
    await registrations.remove("nobody", {
      endpoint: registration("device-1").subscription.endpoint,
    })
    expect(registrations.list("operator")).toHaveLength(1)
  })
})
