import { describe, expect, it, vi } from "vitest"

import { useFakeClock } from "../../../test/support/fake-clock"
import {
  HermesAttachmentRegistry,
  HermesSessionGoneError,
  REBIND_BACKOFF,
  type AttachmentObserver,
  type HermesAttachmentScope,
  type HermesSessionNumbers,
} from "./attachment-registry"
import { HermesUnavailableError, type HermesConnectionHandler } from "./gateway"
import { nativeTurn } from "./test-utils/native-events"

const scope = {
  agentId: "research",
  providerSessionId: "stored",
  sessionId: "thread",
}

/**
 * The registry only needs the gateway's observation hooks. This fake records
 * how many subscriptions it holds so a test can prove the registry subscribes
 * exactly once, and lets a test drive the connection lifecycle directly.
 */
function fakeGateway() {
  const listeners = new Set<(event: unknown) => void>()
  const handlers = new Set<HermesConnectionHandler>()
  return {
    transport: {
      subscribeEvents(listener: (event: unknown) => void) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      subscribeConnection(handler: HermesConnectionHandler) {
        handlers.add(handler)
        return () => handlers.delete(handler)
      },
    },
    get eventSubscriptions() {
      return listeners.size
    },
    get connectionSubscriptions() {
      return handlers.size
    },
    publish(event: unknown) {
      for (const listener of [...listeners]) listener(event)
    },
    async restored() {
      for (const handler of [...handlers]) await handler.restored?.()
    },
    lost() {
      for (const handler of [...handlers]) handler.lost?.()
    },
    epochChanged() {
      for (const handler of [...handlers]) handler.epochChanged?.()
    },
  }
}

type RegistryOptions = ConstructorParameters<typeof HermesAttachmentRegistry>[2]
type Resume = ConstructorParameters<
  typeof HermesAttachmentRegistry
>[0]["resume"]

/** A registry over a fresh fake gateway whose native detach is recorded. */
function attach(resume: Resume, options?: RegistryOptions) {
  const gateway = fakeGateway()
  const detach = vi.fn<
    (scope: HermesAttachmentScope, subscriptionId: string) => Promise<void>
  >(async () => undefined)
  const registry = new HermesAttachmentRegistry(
    { resume, detach },
    gateway.transport,
    options
  )
  return { gateway, detach, registry }
}

/** The numbers Hermes' gateway answers a binding of `id` with. */
function numbersOf(
  id: string,
  fields: Partial<HermesSessionNumbers> = {}
): HermesSessionNumbers {
  return {
    revision: 0,
    executionGeneration: 0,
    subscriptionId: `sub-${id}`,
    lastSequence: 0,
    replayEpoch: "e1",
    ...fields,
  }
}

/**
 * Resumes each Session as Hermes' gateway does: under its stored id, with
 * the numbers it holds it by.
 */
const byScope = () =>
  vi.fn(async (value: typeof scope) => ({
    liveSessionId: value.providerSessionId,
    numbers: numbersOf(value.providerSessionId),
  }))

describe("HermesAttachmentRegistry", () => {
  it("re-resumes a bound Session when a caller needs it reconciled", async () => {
    const resume = byScope()
    const { registry } = attach(resume)

    await registry.ensure(scope)
    await registry.ensure(scope)
    expect(resume).toHaveBeenCalledTimes(1)

    await registry.ensure(scope, { refresh: true })
    expect(resume).toHaveBeenCalledTimes(2)

    // A refresh still joins an in-flight resume rather than issuing its own.
    const first = registry.ensure(scope, { refresh: true })
    const second = registry.ensure(scope, { refresh: true })
    await Promise.all([first, second])
    expect(resume).toHaveBeenCalledTimes(3)
    await registry.close()
  })

  it("reports the durable scope a bound Session id belongs to", async () => {
    const { registry } = attach(byScope())

    expect(registry.scopeFor("stored")).toBeUndefined()
    await registry.ensure(scope)

    expect(registry.scopeFor("stored")).toEqual(scope)
    expect(registry.scopeFor("other")).toBeUndefined()

    registry.invalidate("stored")

    expect(registry.scopeFor("stored")).toBeUndefined()
    await registry.close()
  })

  it("single-flights session resume and routes events by Session", async () => {
    const resume = byScope()
    const { gateway, registry } = attach(resume)
    const second = { ...scope, providerSessionId: "other" }
    const [firstAttachment] = await Promise.all([
      registry.ensure(scope),
      registry.ensure(scope),
    ])
    await registry.ensure(second)
    const first = vi.fn()
    const other = vi.fn()
    const stopFirst = await registry.subscribe(scope, first)
    const stopOther = await registry.subscribe(second, other)

    const event = {
      session_id: firstAttachment.liveSessionId,
      type: "message.delta",
    }
    gateway.publish(event)
    gateway.publish({ session_id: "other", type: "message.delta" })

    expect(resume).toHaveBeenCalledTimes(2)
    expect(first).toHaveBeenCalledTimes(1)
    expect(first).toHaveBeenCalledWith({ kind: "event", event })
    expect(other).toHaveBeenCalledTimes(1)
    stopFirst()
    stopOther()
  })

  it("holds one native event subscription and delivers each frame once per observer across two heals", async () => {
    const { gateway, registry } = attach(byScope())
    const observer = vi.fn<AttachmentObserver>()
    const stop = await registry.subscribe(scope, observer)
    const turn = nativeTurn("stored")

    await gateway.restored()
    await gateway.restored()
    gateway.publish(turn.delta("one"))
    gateway.publish(turn.delta("two"))

    expect(gateway.eventSubscriptions).toBe(1)
    expect(gateway.connectionSubscriptions).toBe(1)
    expect(
      observer.mock.calls.filter(([signal]) => signal.kind === "event")
    ).toHaveLength(2)
    stop()
    await registry.close()
    expect(gateway.eventSubscriptions).toBe(0)
    expect(gateway.connectionSubscriptions).toBe(0)
  })

  it("signals only a reattachment when a heal resumes the Session again", async () => {
    const resume = byScope()
    const { gateway, registry } = attach(resume)
    const observer = vi.fn()
    await registry.subscribe(scope, observer)
    observer.mockClear()

    await gateway.restored()

    expect(resume).toHaveBeenCalledTimes(2)
    expect(observer.mock.calls).toEqual([[{ kind: "reattached" }]])
  })

  it("drops a binding whose heal finds the durable Session gone", async () => {
    const resume = vi
      .fn<() => Promise<{ liveSessionId: string }>>()
      .mockResolvedValueOnce({ liveSessionId: "stored" })
      .mockRejectedValueOnce(new HermesSessionGoneError())
      .mockResolvedValueOnce({ liveSessionId: "stored" })
    const { gateway, registry } = attach(resume)
    const observer = vi.fn()
    await registry.subscribe(scope, observer)
    observer.mockClear()

    await gateway.restored()

    expect(observer.mock.calls).toEqual([[{ kind: "lost", reason: "rebound" }]])
    expect(registry.bound(scope)).toBeUndefined()
    await registry.ensure(scope)
    expect(resume).toHaveBeenCalledTimes(3)
  })

  it("retries a heal it could not rebind until the binding is rebound", async () => {
    const clock = useFakeClock()
    const resume = vi
      .fn<() => Promise<{ liveSessionId: string }>>()
      .mockResolvedValueOnce({ liveSessionId: "stored" })
      .mockRejectedValueOnce(new Error("temporarily unavailable"))
      .mockResolvedValueOnce({ liveSessionId: "stored" })
    const { gateway, registry } = attach(resume, { log: { warn: vi.fn() } })
    const observer = vi.fn()
    await registry.subscribe(scope, observer)
    observer.mockClear()

    await gateway.restored()
    expect(observer).not.toHaveBeenCalled()

    // The first retry fires within its full-jitter ceiling.
    await clock.advance(REBIND_BACKOFF.baseMs)
    expect(resume).toHaveBeenCalledTimes(3)
    expect(observer.mock.calls).toEqual([[{ kind: "reattached" }]])

    // Rebound on this socket: the next caller takes the binding as it stands.
    await registry.ensure(scope)
    expect(resume).toHaveBeenCalledTimes(3)
    await registry.close()
  })

  it("resumes again on the next ensure for a binding the heal skipped", async () => {
    const resume = byScope()
    const { gateway, registry } = attach(resume)
    await registry.ensure(scope)

    // Nobody observes or retains this Session, so the heal leaves it alone.
    await gateway.restored()
    expect(resume).toHaveBeenCalledTimes(1)

    await registry.ensure(scope)
    expect(resume).toHaveBeenCalledTimes(2)
  })

  it("signals a disconnected loss without clearing bindings", async () => {
    const resume = byScope()
    const { gateway, registry } = attach(resume)
    const observer = vi.fn()
    await registry.subscribe(scope, observer)
    observer.mockClear()

    gateway.lost()

    expect(observer.mock.calls).toEqual([
      [{ kind: "lost", reason: "disconnected" }],
    ])
    await registry.ensure(scope)
    expect(resume).toHaveBeenCalledTimes(1)
  })

  it("clears every binding and signals a restart loss when Hermes restarts", async () => {
    const resume = byScope()
    const { gateway, registry } = attach(resume)
    const second = { ...scope, providerSessionId: "other" }
    const first = vi.fn()
    const other = vi.fn()
    await registry.subscribe(scope, first)
    await registry.subscribe(second, other)
    first.mockClear()
    other.mockClear()

    gateway.epochChanged()

    expect(first.mock.calls).toEqual([[{ kind: "lost", reason: "restart" }]])
    expect(other.mock.calls).toEqual([[{ kind: "lost", reason: "restart" }]])
    await expect(registry.subscribeLive("stored", vi.fn())).rejects.toThrow()
    expect(registry.numbers(scope)).toBeUndefined()
    await registry.ensure(scope)
    expect(resume).toHaveBeenCalledTimes(3)
  })

  it("joins an in-flight heal instead of handing out the binding it replaces", async () => {
    let resumes = 0
    let releaseHeal: (() => void) | undefined
    const resume = vi.fn(async () => {
      resumes += 1
      if (resumes === 2)
        await new Promise<void>((resolve) => {
          releaseHeal = resolve
        })
      return {
        liveSessionId: "stored",
        numbers: numbersOf("stored", { subscriptionId: `sub-${resumes}` }),
      }
    })
    const { gateway, registry } = attach(resume)
    await registry.subscribe(scope, vi.fn())

    const healed = gateway.restored()
    const during = registry.ensure(scope)
    releaseHeal?.()
    await healed
    await during

    expect(resume).toHaveBeenCalledTimes(2)
    expect(registry.numbers(scope)?.subscriptionId).toBe("sub-2")
  })

  it("re-resumes after an explicit invalidation", async () => {
    const resume = byScope()
    const { registry } = attach(resume)
    await registry.ensure(scope)

    registry.invalidate("stored")

    await registry.ensure(scope)
    expect(resume).toHaveBeenCalledTimes(2)
  })

  it("accepts a binding Hermes answered inside the caller's freshness window", async () => {
    const resume = byScope()
    let clock = 1_000
    const { registry } = attach(resume, { now: () => clock })

    await registry.ensure(scope, { refresh: true, freshForMs: 3_000 })
    clock += 2_999
    await registry.ensure(scope, { refresh: true, freshForMs: 3_000 })
    expect(resume).toHaveBeenCalledTimes(1)

    clock += 1
    await registry.ensure(scope, { refresh: true, freshForMs: 3_000 })
    expect(resume).toHaveBeenCalledTimes(2)

    await registry.ensure(scope, { refresh: true })
    expect(resume).toHaveBeenCalledTimes(3)
  })

  it("keeps the numbers Hermes answered a binding with, moves them forward by a write receipt, and drops them with the binding", async () => {
    const { registry } = attach(byScope())
    const created = { ...scope, providerSessionId: "created" }

    await registry.ensure(scope)
    registry.attached(created, {
      liveSessionId: "created",
      numbers: numbersOf("created", { revision: 4, executionGeneration: 2 }),
    })
    registry.updateNumbers(created, {
      session_id: "created",
      revision: 5,
      execution_generation: 3,
      operation: "edit_policy",
    })
    // A late answer never undoes a newer one.
    registry.updateNumbers(created, { revision: 4, execution_generation: 2 })

    expect(registry.numbers(scope)).toEqual(numbersOf("stored"))
    expect(registry.numbers(created)).toEqual(
      numbersOf("created", { revision: 5, executionGeneration: 3 })
    )
    registry.invalidate("created")
    expect(registry.numbers(created)).toBeUndefined()
    await registry.close()
  })

  it("releases an idle Session with session.detach and its subscription id, never one an earlier socket bound", async () => {
    const clock = useFakeClock()
    const { gateway, detach, registry } = attach(byScope(), {
      idleMs: 300_000,
    })
    await registry.ensure(scope)
    await clock.advance(200_000)
    // Using the cached binding restarts its idle window rather than ending it.
    await registry.ensure(scope)
    await registry.ensure({ ...scope, providerSessionId: "other" })
    await clock.advance(200_000)
    expect(detach).not.toHaveBeenCalled()
    await clock.advance(100_000)

    expect(detach.mock.calls).toEqual([
      [scope, "sub-stored"],
      [{ ...scope, providerSessionId: "other" }, "sub-other"],
    ])
    // A heal skips a Session nobody uses; its viewer died with that socket.
    await registry.ensure({ ...scope, providerSessionId: "earlier" })
    await gateway.restored()
    await clock.advance(300_000)
    expect(detach).toHaveBeenCalledTimes(2)
    expect(registry.size).toBe(0)
  })

  it.each([
    { held: "a retainer is held", reason: "active", heldForMs: 300_000 },
    {
      held: "a pending question waits past its idle deadline",
      reason: "interaction",
      heldForMs: 600_000,
    },
  ] as const)(
    "does not release a Session while $held",
    async ({ reason, heldForMs }) => {
      const clock = useFakeClock()
      const { detach, registry } = attach(byScope(), { idleMs: 300_000 })
      const release = await registry.retain(scope, reason)
      await clock.advance(heldForMs)
      expect(detach).not.toHaveBeenCalled()
      release()
      await clock.advance(300_000)
      expect(detach).toHaveBeenCalledWith(scope, "sub-stored")
    }
  )

  it("keeps a running Session past its idle deadline until it reports idle", async () => {
    const clock = useFakeClock()
    const { gateway, detach, registry } = attach(byScope(), {
      idleMs: 300_000,
    })
    await registry.ensure(scope)
    const turn = nativeTurn("stored")

    gateway.publish(turn.messageStart("msg-1"))
    await clock.advance(450_000)
    expect(detach).not.toHaveBeenCalled()

    gateway.publish(turn.idle())
    await clock.advance(300_000)
    expect(detach).toHaveBeenCalledWith(scope, "sub-stored")
  })

  it("stops holding a running attachment Hermes never reports on again", async () => {
    const clock = useFakeClock()
    const resume = byScope()
    const { gateway, detach, registry } = attach(resume, { idleMs: 300_000 })
    const release = await registry.retain(scope, "active")
    gateway.publish(nativeTurn("stored").messageStart("msg-1"))
    release()

    await clock.advance(600_000)

    expect(detach).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
    await registry.ensure(scope)
    expect(resume).toHaveBeenCalledTimes(2)
  })

  it("keeps no record of a Session whose turns settled, however its binding ended", async () => {
    const clock = useFakeClock()
    const gateway = fakeGateway()
    const forget = vi.fn()
    const registry = new HermesAttachmentRegistry(
      {
        resume: async (value) => {
          if (value.providerSessionId === "refused")
            throw new HermesUnavailableError()
          return {
            liveSessionId: value.providerSessionId,
            numbers: numbersOf(value.providerSessionId),
          }
        },
        detach: async () => undefined,
        forget,
      },
      gateway.transport,
      { idleMs: 1_000 }
    )
    const [stored, restarted] = await Promise.all(
      ["stored", "restarted"].map((id) =>
        registry.subscribe({ ...scope, providerSessionId: id }, vi.fn())
      )
    )

    // A turn settles and goes idle: its Session is released.
    stored!()
    await clock.advance(1_000)
    // Hermes restarts under a running turn, which then settles.
    gateway.epochChanged()
    restarted!()
    await expect(
      registry.ensure({ ...scope, providerSessionId: "refused" })
    ).rejects.toThrow(HermesUnavailableError)

    expect(registry.size).toBe(0)
    expect(
      forget.mock.calls.map(([value]) => value.providerSessionId).sort()
    ).toEqual(["refused", "restarted", "stored"])
  })

  it("registers no observer when a subscription cannot be retained", async () => {
    let resumes = 0
    const { gateway, registry } = attach(async () => {
      resumes += 1
      if (resumes === 1) throw new HermesUnavailableError()
      return { liveSessionId: "stored" }
    })
    const rejected = vi.fn()
    const observer = vi.fn()

    await expect(registry.subscribe(scope, rejected)).rejects.toBeInstanceOf(
      HermesUnavailableError
    )
    await registry.subscribe(scope, observer)
    gateway.publish(nativeTurn("stored").messageStart("msg-1"))

    // The rejected subscriber got no unsubscribe handle, so it must never have
    // joined the entry the next binding signals.
    expect(rejected).not.toHaveBeenCalled()
    expect(observer).toHaveBeenCalledTimes(1)
    await registry.close()
  })

  it("shutdown leaves retained and running Sessions attached and releases only idle ones", async () => {
    const { gateway, detach, registry } = attach(byScope())
    const release = await registry.retain(scope, "waiting-for-input")
    await registry.ensure({ ...scope, providerSessionId: "running" })
    await registry.ensure({ ...scope, providerSessionId: "idle" })
    gateway.publish(nativeTurn("running").messageStart("msg-1"))

    await registry.close()

    expect(detach.mock.calls).toEqual([
      [{ ...scope, providerSessionId: "idle" }, "sub-idle"],
    ])
    release()
  })
})
