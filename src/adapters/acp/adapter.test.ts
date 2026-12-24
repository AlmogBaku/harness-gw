import { describe, expect, it } from "vitest"

import { captureLogs } from "../../../test/support/log-capture"
import { defaultClock } from "../../../lifecycle"
import { TurnEventKind } from "../../core/events"
import * as ids from "../../core/ids"
import { AcpRuntime } from "./adapter"
import { READ_KEPT_MS } from "./agent-connection"
import { FAKE_AGENT_ID, FAKE_FOLDER, fakeAgent } from "./test-utils/fake-agent"

function runtimeOn(agent: ReturnType<typeof fakeAgent>, clock = defaultClock) {
  return new AcpRuntime({
    directory: agent.directory,
    dialer: agent.dialer,
    folder: FAKE_FOLDER,
    logger: captureLogs().logger,
    clock,
  })
}

describe("ACP runtime", () => {
  it("offers every other config option the agent sends as a setting, and writes it", async () => {
    const agent = fakeAgent()
    const sessionId = agent.session()
    const runtime = runtimeOn(agent)
    try {
      const { settings } = await runtime.models(FAKE_AGENT_ID, sessionId)
      expect(settings).toEqual([
        expect.objectContaining({ configId: "mode", currentValue: "default" }),
        expect.objectContaining({
          configId: "ultracode",
          type: "boolean",
          currentValue: false,
        }),
      ])

      await runtime.updateModel(FAKE_AGENT_ID, sessionId, {
        setting: { configId: "mode", value: "plan" },
      })
      const written = await runtime.updateModel(FAKE_AGENT_ID, sessionId, {
        setting: { configId: "ultracode", value: true },
      })
      expect(written.settings).toEqual([
        expect.objectContaining({ configId: "mode", currentValue: "plan" }),
        expect.objectContaining({ configId: "ultracode", currentValue: true }),
      ])
      await expect(
        runtime.updateModel(FAKE_AGENT_ID, sessionId, {
          setting: { configId: "mode", value: "unknown" },
        })
      ).rejects.toMatchObject({ kind: "invalid_request" })
    } finally {
      await runtime.close()
    }
  })

  it("re-reads the settings when the agent changes one itself during a turn", async () => {
    const agent = fakeAgent()
    const sessionId = agent.session()
    const runtime = runtimeOn(agent)
    try {
      const handle = await runtime.turns.start(
        {
          agentId: FAKE_AGENT_ID,
          providerSessionId: ids.providerSessionId(sessionId),
          sessionId: ids.sessionId(sessionId),
        },
        { turnId: "turn-1", messageId: "user-1", prompt: "Plan it." }
      )
      await agent.changeMode("plan")
      const kinds: string[] = []
      for await (const event of handle.events) {
        kinds.push(event.kind)
        if (event.kind === TurnEventKind.ModelChanged) break
      }
      expect(kinds).toContain(TurnEventKind.ModelChanged)
      const { settings } = await runtime.models(FAKE_AGENT_ID, sessionId)
      expect(settings?.[0]).toMatchObject({
        configId: "mode",
        currentValue: "plan",
      })
      await agent.finish()
    } finally {
      await runtime.close()
    }
  })

  it("makes an invited Session under its title once, with the invitation's instruction", async () => {
    const agent = fakeAgent()
    const runtime = runtimeOn(agent)
    try {
      await expect(
        runtime.resolveInvitedSession(FAKE_AGENT_ID, "guest-1")
      ).resolves.toBeUndefined()
      const create = { firstTurnInstruction: "Greet the guest." }
      const made = await runtime.resolveInvitedSession(
        FAKE_AGENT_ID,
        "guest-1",
        create
      )
      expect(made).toMatchObject({ created: true })
      expect(agent.stored(made!.providerSessionId)).toEqual({
        title: "aos-invite:guest-1",
        systemPrompt: {
          mode: "append",
          content: [{ type: "text", text: "Greet the guest." }],
        },
      })
      await expect(
        runtime.resolveInvitedSession(FAKE_AGENT_ID, "guest-1", create)
      ).resolves.toEqual({
        providerSessionId: made!.providerSessionId,
        created: false,
      })
    } finally {
      await runtime.close()
    }
  })

  it("answers a closed Session's later history pages from its last read until it expires", async () => {
    const agent = fakeAgent()
    const sessionId = agent.session()
    const expiries: (() => void)[] = []
    const runtime = runtimeOn(agent, {
      ...defaultClock,
      setTimeout: (callback, ms) =>
        ms === READ_KEPT_MS
          ? expiries.push(callback)
          : defaultClock.setTimeout(callback, ms),
    })
    try {
      const first = await runtime.history(FAKE_AGENT_ID, sessionId, 1, 0)
      const second = await runtime.history(FAKE_AGENT_ID, sessionId, 1, 1)
      expect(second.messages).not.toEqual(first.messages)
      expect(agent.reads()).toBe(1)
      for (const expire of expiries.splice(0)) expire()
      await runtime.history(FAKE_AGENT_ID, sessionId, 1, 0)
      expect(agent.reads()).toBe(2)
    } finally {
      await runtime.close()
    }
  })

  it("refuses a closed Session's history when the agent reads no stored Session", async () => {
    const agent = fakeAgent({ sessionRead: false })
    const sessionId = agent.session()
    const runtime = runtimeOn(agent)
    try {
      await expect(
        runtime.history(FAKE_AGENT_ID, sessionId, 10, 0)
      ).rejects.toMatchObject({ kind: "unsupported" })
    } finally {
      await runtime.close()
    }
  })
})
