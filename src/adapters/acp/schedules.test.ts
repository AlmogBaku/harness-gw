import { describe, expect, it, vi } from "vitest"

import { useFakeClock } from "../../../test/support/fake-clock"
import { captureLogs } from "../../../test/support/log-capture"
import { defaultClock } from "../../../lifecycle"
import { AcpRuntime } from "./adapter"
import type { AgentDirectory, AgentEntry, Schedule } from "./agents"
import { coordinatedRuntime } from "../create-coordinator"
import {
  coordinatorOpener,
  ScheduleRunner,
  type SessionOpening,
} from "./schedules"
import { FAKE_AGENT_ID, FAKE_FOLDER, fakeAgent } from "./test-utils/fake-agent"

const NIGHTLY: Schedule = {
  id: "nightly",
  cron: "0 23 * * *",
  timezone: "Asia/Jerusalem",
  title: "Nightly steward",
  prompt: "Run the nightly steward.",
}

/** A directory of one Agent whose schedules a test sets. */
function scheduledDirectory(schedules: readonly Schedule[]) {
  const listeners = new Set<() => void>()
  let entry: AgentEntry = { agentId: "agent-one", name: "One", revision: "1" }
  const set = (next: readonly Schedule[]) => {
    entry = { ...entry, schedules: next }
    for (const listener of listeners) listener()
  }
  entry = { ...entry, schedules }
  const directory: AgentDirectory = {
    list: async () => [entry],
    watch(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    close() {},
  }
  return { directory, set }
}

function runnerOn(directory: AgentDirectory) {
  const opened: { agentId: string; opening: SessionOpening }[] = []
  const runner = new ScheduleRunner({
    directory,
    open: async (agentId, opening) => {
      opened.push({ agentId, opening })
      return `session-${opened.length}`
    },
    clock: defaultClock,
    logger: captureLogs().logger,
  })
  return { runner, opened }
}

const HOUR = 3_600_000

describe("ScheduleRunner", () => {
  it("opens a titled Session at each time, and none for a time before it started", async () => {
    const clock = useFakeClock()
    // 23:30 in Jerusalem: tonight's 23:00 has passed.
    vi.setSystemTime(new Date("2026-03-01T21:30:00Z"))
    const { directory } = scheduledDirectory([
      NIGHTLY,
      { ...NIGHTLY, id: "review", cron: "0 9 * * *", agent: "reviewer" },
    ])
    const { runner, opened } = runnerOn(directory)
    runner.start()
    await runner.synced()

    await clock.advance(HOUR)
    expect(opened).toEqual([])

    await clock.advance(23 * HOUR)
    expect(opened).toEqual([
      {
        agentId: "agent-one",
        opening: {
          title: "Nightly steward · 2026-03-02 09:00",
          prompt: NIGHTLY.prompt,
          agent: "reviewer",
        },
      },
      {
        agentId: "agent-one",
        opening: {
          title: "Nightly steward · 2026-03-02 23:00",
          prompt: NIGHTLY.prompt,
        },
      },
    ])
    await clock.advance(24 * HOUR)
    expect(opened.map(({ opening }) => opening.title)).toEqual([
      "Nightly steward · 2026-03-02 09:00",
      "Nightly steward · 2026-03-02 23:00",
      "Nightly steward · 2026-03-03 09:00",
      "Nightly steward · 2026-03-03 23:00",
    ])
    runner.close()
  })

  it("follows a changed schedule, and stops one that is removed or the runner closes", async () => {
    const clock = useFakeClock()
    vi.setSystemTime(new Date("2026-03-01T20:00:00Z"))
    const { directory, set } = scheduledDirectory([NIGHTLY])
    const { runner, opened } = runnerOn(directory)
    runner.start()
    await runner.synced()

    set([{ ...NIGHTLY, cron: "30 23 * * *" }])
    await runner.synced()
    await clock.advance(1.25 * HOUR)
    expect(opened).toEqual([])
    await clock.advance(0.5 * HOUR)
    expect(opened.map(({ opening }) => opening.title)).toEqual([
      "Nightly steward · 2026-03-01 23:30",
    ])

    set([])
    await runner.synced()
    await clock.advance(24 * HOUR)
    expect(opened).toHaveLength(1)

    set([NIGHTLY])
    await runner.synced()
    runner.close()
    await clock.advance(24 * HOUR)
    expect(opened).toHaveLength(1)
  })

  it("waits out a time further away than the longest timer", async () => {
    const clock = useFakeClock()
    vi.setSystemTime(new Date("2026-03-02T00:00:00Z"))
    const { directory } = scheduledDirectory([
      { ...NIGHTLY, cron: "0 9 1 * *", timezone: "UTC" },
    ])
    const { runner, opened } = runnerOn(directory)
    runner.start()
    await runner.synced()

    // 2 March to 1 April 09:00 is 30 days and 9 hours.
    await clock.advance(30 * 24 * HOUR)
    expect(opened).toEqual([])
    await clock.advance(10 * HOUR)
    expect(opened.map(({ opening }) => opening.title)).toEqual([
      "Nightly steward · 2026-04-01 09:00",
    ])
    runner.close()
  })
})

describe("coordinatorOpener", () => {
  it("opens a titled Session as the operator, as its custom agent, and starts its first turn", async () => {
    const agent = fakeAgent()
    const runtime = new AcpRuntime({
      directory: agent.directory,
      dialer: agent.dialer,
      folder: FAKE_FOLDER,
      logger: captureLogs().logger,
      clock: defaultClock,
    })
    const instance = coordinatedRuntime(
      "acp",
      { runtime, close: () => runtime.close() },
      {
        activeExecutions: 8,
        guestActiveExecutions: 8,
        operatorEventPeers: 8,
        subscriberEvents: 32,
        subscriberBytes: 256 * 1024,
      },
      captureLogs().logger
    )
    try {
      const sessionId = await coordinatorOpener(instance)(FAKE_AGENT_ID, {
        title: "Nightly steward · 2026-03-02 23:00",
        prompt: "Run the nightly steward.",
        agent: "reviewer",
      })
      await expect.poll(() => agent.running()).toBe(sessionId)
      const session = agent.sessions.get(sessionId)!
      expect(session).toMatchObject({
        title: "Nightly steward · 2026-03-02 23:00",
        agent: "reviewer",
      })
      expect(session.updates[0]).toMatchObject({
        sessionUpdate: "user_message",
        content: [{ type: "text", text: "Run the nightly steward." }],
      })
      await agent.finish()
    } finally {
      await instance.close()
    }
  })
})
