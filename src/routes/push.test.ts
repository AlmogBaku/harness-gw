// @vitest-environment node

import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"

import { captureLogs } from "../../test/support/log-capture"
import type { WebPushRegistration } from "../../protocol/push"
import { createGatewayApp } from "../app"
import type { RuntimeInstance } from "../core/runtime"
import type { ApnsSender } from "../push/apns-sender"
import { createMacQuestionPush } from "../push/mac-question"
import { openPushRegistrations } from "../push/registrations"

const ORIGIN = "https://aos.example.test"
const PUBLIC_KEY = "A".repeat(87)
const ENDPOINT = "https://push.example/subscription-id"

const directories: string[] = []

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true }))
  )
})

const runtimeInstance = {
  id: "test-runtime",
  runtime: {
    publicError: () => undefined,
    runtimeInfo: async () => ({ status: "ready" }),
  },
  sessions: {},
  close: async () => undefined,
} as unknown as RuntimeInstance

function registration(endpoint = ENDPOINT): WebPushRegistration {
  return {
    subscription: {
      endpoint,
      keys: { p256dh: "B".repeat(87), auth: "C".repeat(22) },
    },
    locale: "en",
    categories: { input: true, failure: true, completion: false },
  }
}

/** An APNs device with a synthetic token. */
const APNS = {
  transport: "apns",
  token: "0f".repeat(32),
  environment: "production",
  locale: "en",
  categories: { input: true, failure: true, completion: false },
} as const

async function harness(
  options: {
    push?: boolean
    /** Which transports the deployment sends through; Web Push alone by default. */
    transports?: { webPush: boolean; apns: boolean }
    maxDevices?: number
  } = {}
) {
  const { webPush, apns } = options.transports ?? {
    webPush: true,
    apns: false,
  }
  const logs = captureLogs()
  const directory = await mkdtemp(join(tmpdir(), "aos-push-routes-"))
  directories.push(directory)
  const registrations = await openPushRegistrations({
    stateDir: directory,
    ...(options.maxDevices === undefined
      ? {}
      : { maxPerPrincipal: options.maxDevices }),
  })
  let now = Date.now()
  const alert = vi.fn<ApnsSender["sendMacQuestion"]>(async () => ({
    result: "sent",
  }))
  const macQuestion = createMacQuestionPush({
    registrations,
    sender: { send: vi.fn(), sendMacQuestion: alert },
    now: () => now,
  })
  const app = createGatewayApp({
    runtimeInstance,
    logger: logs.logger,
    health: () => ({
      links: [],
      gauges: {
        sockets: 0,
        memberships: 0,
        executions: 0,
        uncertain: 0,
        deadlinesFired: 0,
        journalBytes: 0,
      },
    }),
    ...(options.push === false
      ? {}
      : {
          push: {
            ...(webPush ? { publicKey: PUBLIC_KEY } : {}),
            apns,
            registrations,
            ...(apns ? { macQuestion } : {}),
          },
        }),
  })
  return {
    app,
    logs,
    registrations,
    alert,
    advanceDays: (days: number) => {
      now += days * 86_400_000
    },
    askAboutMac: (body: unknown) =>
      app.request(`${ORIGIN}/api/v1/push/mac-question`, {
        method: "POST",
        headers: { origin: ORIGIN, "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    info: () => app.request(`${ORIGIN}/api/v1/push`),
    put: (body: unknown, origin = ORIGIN) =>
      app.request(`${ORIGIN}/api/v1/push/subscriptions`, {
        method: "PUT",
        headers: { origin, "content-type": "application/json" },
        body: typeof body === "string" ? body : JSON.stringify(body),
      }),
    remove: (body: unknown, origin = ORIGIN) =>
      app.request(`${ORIGIN}/api/v1/push/subscriptions`, {
        method: "DELETE",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
  }
}

describe("push routes", () => {
  it("publishes the application server key and nothing else", async () => {
    const test = await harness()

    const response = await test.info()

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      status: "available",
      publicKey: PUBLIC_KEY,
    })
  })

  it("reports a deployment without push and refuses its writes", async () => {
    const test = await harness({ push: false })

    const info = await test.info()

    expect(info.status).toBe(200)
    await expect(info.json()).resolves.toEqual({ status: "not-configured" })
    expect((await test.put(registration())).status).toBe(404)
    expect((await test.remove({ endpoint: ENDPOINT })).status).toBe(404)
  })

  it("registers a device", async () => {
    const test = await harness()

    expect((await test.put(registration())).status).toBe(204)

    expect(test.registrations.list("operator")).toEqual([
      { ...registration(), createdAt: expect.any(String) },
    ])
  })

  it.each([
    ["Web Push alone", { webPush: true, apns: false }],
    ["APNs alone", { webPush: false, apns: true }],
    ["both", { webPush: true, apns: true }],
  ])(
    "takes a device only through a transport the deployment sends through: %s",
    async (_case, transports) => {
      const test = await harness({ transports })
      const webPush = { ...registration(), transport: "web-push" }
      const devices = [
        [transports.webPush, webPush, { endpoint: ENDPOINT }],
        [transports.apns, APNS, { transport: "apns", token: APNS.token }],
      ] as const

      for (const [sent, device, removal] of devices) {
        const put = await test.put(device)
        const remove = await test.remove(removal)
        for (const response of [put, remove])
          if (sent) expect(response.status).toBe(204)
          else {
            expect(response.status).toBe(400)
            const body = (await response.json()) as { error: { code: string } }
            expect(body.error.code).toBe("unsupported")
          }
        if (sent) await test.put(device)
      }

      expect(test.registrations.list("operator")).toEqual(
        devices.flatMap(([sent, device]) =>
          sent ? [{ ...device, createdAt: expect.any(String) }] : []
        )
      )
    }
  )

  it.each([
    ["a plain HTTP endpoint", registration("http://push.example/x")],
    ["an address literal", registration("https://127.0.0.1/x")],
    ["an unqualified name", registration("https://localhost/x")],
    [
      "no subscription keys",
      { ...registration(), subscription: { endpoint: ENDPOINT } },
    ],
    ["an unknown field", { ...registration(), title: "leak" }],
    ["an unknown locale", { ...registration(), locale: "fr" }],
    // The schema's own table covers the rest; the route applies it to APNs too.
    ["an APNs token that is not hex", { ...APNS, token: "zz".repeat(32) }],
  ])("refuses a registration with %s", async (_label, body) => {
    const test = await harness({ transports: { webPush: true, apns: true } })

    expect((await test.put(body)).status).toBe(400)
    expect(test.registrations.list("operator")).toEqual([])
  })

  it("refuses a body past the bound without reading it", async () => {
    const test = await harness()

    const response = await test.put(
      JSON.stringify({ ...registration(), padding: "p".repeat(17 * 1024) })
    )

    expect(response.status).toBe(400)
    expect(test.registrations.list("operator")).toEqual([])
  })

  it("refuses one device past the deployment's limit", async () => {
    const test = await harness({ maxDevices: 2 })
    expect(
      (await test.put(registration("https://push.example/one"))).status
    ).toBe(204)
    expect(
      (await test.put(registration("https://push.example/two"))).status
    ).toBe(204)

    const response = await test.put(registration("https://push.example/three"))

    expect(response.status).toBe(409)
    const body = (await response.json()) as { error: { code: string } }
    expect(body.error.code).toBe("registration_limit_exceeded")
    expect(test.registrations.list("operator")).toHaveLength(2)
  })

  it("unregisters a device", async () => {
    const test = await harness()
    await test.put(registration())

    expect((await test.remove({ endpoint: ENDPOINT })).status).toBe(204)

    expect(test.registrations.list("operator")).toEqual([])
    // An unregistration names one endpoint and nothing else.
    expect((await test.remove({})).status).toBe(400)
    expect((await test.remove({ endpoint: ENDPOINT, all: true })).status).toBe(
      400
    )
  })

  it("never writes a device endpoint to the log", async () => {
    const test = await harness()

    await test.put(registration())
    await test.remove({ endpoint: ENDPOINT })

    const logged = JSON.stringify(test.logs.records())
    expect(logged).toContain("/api/v1/push/subscriptions")
    expect(logged).not.toContain("push.example")
    expect(logged).not.toContain("p256dh")
  })

  describe("a Mac's question", () => {
    const QUESTION = { agentName: "Research", macName: "Studio" }
    const BOTH = { transports: { webPush: true, apns: true } }

    it("alerts only the Apple devices that asked for input, and forgets one that is gone", async () => {
      const test = await harness(BOTH)
      const silent = { ...APNS, token: "1a".repeat(32) }
      await test.put(registration())
      await test.put(APNS)
      await test.put({
        ...silent,
        categories: { ...APNS.categories, input: false },
      })
      test.alert.mockResolvedValueOnce({ result: "gone", status: 410 })

      expect((await test.askAboutMac(QUESTION)).status).toBe(204)

      expect(test.alert.mock.calls).toEqual([
        [expect.objectContaining({ token: APNS.token }), QUESTION],
      ])
      const left = test.registrations.list("operator")
      expect(left).toHaveLength(2)
      expect(left).not.toContainEqual(
        expect.objectContaining({ token: APNS.token })
      )
    })

    it("names nobody to a device registered over 30 days ago", async () => {
      const test = await harness(BOTH)
      await test.put(APNS)
      test.advanceDays(31)

      await test.askAboutMac(QUESTION)

      expect(test.alert.mock.calls).toEqual([[expect.anything(), undefined]])
    })

    it("is refused without APNs, and with anything but two names", async () => {
      const without = await harness()
      expect((await without.askAboutMac(QUESTION)).status).toBe(400)
      const test = await harness(BOTH)
      await test.put(APNS)
      for (const body of [{ agentName: "Research" }, { ...QUESTION, url: "x" }])
        expect((await test.askAboutMac(body)).status).toBe(400)
      expect(test.alert).not.toHaveBeenCalled()
    })
  })
})
