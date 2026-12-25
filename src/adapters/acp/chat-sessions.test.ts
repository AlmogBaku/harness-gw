import { expect, it, onTestFinished } from "vitest"

import { useFakeClock } from "../../../test/support/fake-clock"
import type { AgentDirectory, AgentEntry } from "./agents"
import { CHAT_CHECK_MS } from "./chat-sessions"
import {
  FAKE_AGENT_ID,
  fakeAgent,
  runtimeOn,
  scopeOf,
} from "./test-utils/fake-agent"
import { SESSION_IDLE_MS } from "./turns"

const TELEGRAM = "plugin:telegram@claude-plugins-official"

/** The fake Agent with chat channels a test sets, as its Sandbox keeps them. */
function chatAgent(chatChannels: readonly string[]) {
  const agent = fakeAgent()
  let entry: Partial<AgentEntry> = { chatChannels }
  const listeners = new Set<() => void>()
  const directory: AgentDirectory = {
    list: async () =>
      (await agent.directory.list()).map((listed) => ({ ...listed, ...entry })),
    watch(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    close() {},
  }
  const change = (next: Partial<AgentEntry>) => {
    entry = { ...entry, ...next }
    for (const listener of listeners) listener()
  }
  /** A gateway over the Agent; `close` it to start the next one. */
  const gateway = () => {
    const runtime = runtimeOn(agent, {
      directory,
      chats: {
        keep: async (_agentId, chatSessionId) => change({ chatSessionId }),
      },
    })
    onTestFinished(() => runtime.close())
    return runtime
  }
  return { agent, change, gateway, kept: () => entry.chatSessionId! }
}

async function say(
  { agent }: ReturnType<typeof chatAgent>,
  runtime: ReturnType<typeof runtimeOn>,
  sessionId: string
) {
  const handle = await runtime.turns.start(scopeOf(sessionId), {
    turnId: "turn-1",
    messageId: "user-1",
    prompt: "Hello.",
  })
  await agent.finish()
  await handle.settled
}

it("opens one Session on the chat channels by itself, and keeps it open when idle", async () => {
  const clock = useFakeClock()
  const chat = chatAgent([TELEGRAM, "server:hook"])
  const runtime = chat.gateway()
  await clock.advance(1000)
  const listening = { [chat.kept()]: `${TELEGRAM} server:hook` }
  expect(chat.agent.listening()).toEqual(listening)

  await say(chat, runtime, chat.kept())
  await clock.advance(2 * SESSION_IDLE_MS)
  expect(chat.agent.closes()).toBe(0)
  expect(chat.agent.listening()).toEqual(listening)

  // Another Session of the Agent hears nothing from them.
  const { session } = await runtime.createSession(FAKE_AGENT_ID)
  expect(chat.agent.listening()[session.id]).toBe("none")
})

it("opens the same Session again after the connection drops, and after a gateway restart", async () => {
  const clock = useFakeClock()
  const chat = chatAgent([TELEGRAM])
  const first = chat.gateway()
  await clock.advance(1000)
  const kept = chat.kept()
  await say(chat, first, kept)

  chat.agent.dropLink()
  expect(chat.agent.listening()).toEqual({})
  chat.agent.restoreLink()
  await clock.advance(3 * CHAT_CHECK_MS)
  expect(chat.agent.listening()).toEqual({ [kept]: TELEGRAM })

  await first.close()
  chat.gateway()
  await clock.advance(1000)
  expect(chat.agent.listening()).toEqual({ [kept]: TELEGRAM })
})

it("makes a new Session when the kept one was deleted", async () => {
  const clock = useFakeClock()
  const chat = chatAgent([TELEGRAM])
  const runtime = chat.gateway()
  await clock.advance(1000)
  const deleted = chat.kept()
  await runtime.deleteSession(FAKE_AGENT_ID, scopeOf(deleted).providerSessionId)
  await clock.advance(CHAT_CHECK_MS)
  expect(chat.kept()).not.toBe(deleted)
  expect(chat.agent.listening()).toEqual({ [chat.kept()]: TELEGRAM })
})

it("follows a change of the channels, and stops listening without any", async () => {
  const clock = useFakeClock()
  const chat = chatAgent([TELEGRAM])
  const runtime = chat.gateway()
  await clock.advance(1000)
  const kept = chat.kept()
  await say(chat, runtime, kept)

  chat.change({ chatChannels: ["server:hook"] })
  await clock.advance(1000)
  expect(chat.agent.listening()).toEqual({ [kept]: "server:hook" })

  chat.change({ chatChannels: [] })
  await clock.advance(CHAT_CHECK_MS)
  expect(chat.agent.listening()).toEqual({})
})
