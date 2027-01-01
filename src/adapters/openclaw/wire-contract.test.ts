import { describe, expect, it, onTestFinished, vi } from "vitest"

import { captureLogs } from "../../../test/support/log-capture"
import { runWireContract } from "../../acp/wire-contract"
import { TurnEventKind, type TurnEvent } from "../../core/events"
import { openClawInviteSessionKey } from "../../core/invite-key"
import { coordinatedRuntime } from "../create-coordinator"
import { composeOpenClawRuntime } from "./factory"
import {
  AGENT_WORKSPACE,
  fakeOpenClaw,
  fakeOpenClawClient,
} from "./test-utils/fake-openclaw"

vi.mock("@openclaw/gateway-client", async (importOriginal) =>
  (await import("./test-utils/gateway-client-mock")).gatewayClientMock(
    await importOriginal()
  )
)

/**
 * OpenClaw's history leaves out thoughts and the native tools' calls, which
 * stream live. The replies themselves keep their ids: see "OpenClaw replies".
 */
const HISTORY_WITHOUT_THOUGHTS =
  "OpenClaw's history shows no thought and no native tool call"

runWireContract(
  "OpenClaw",
  () => {
    const openclaw = fakeOpenClaw()
    return {
      config: {
        id: "openclaw-contract",
        kind: "openclaw",
        baseUrl: "ws://127.0.0.1:18789",
        deviceIdentityFile: "/run/secrets/openclaw-device-identity",
        deviceTokenFile: "/run/secrets/openclaw-device-token",
      },
      runtimeFactory: async (config, limits, { logger }) =>
        coordinatedRuntime(
          config.id,
          // Unstarted, as the real factory leaves it: the gateway's first read
          // brings the link up.
          composeOpenClawRuntime({
            ...fakeOpenClawClient(openclaw),
            baseUrl: "ws://127.0.0.1:18789",
            logger,
          }),
          limits,
          logger
        ),
      agentId: openclaw.scope.agentId,
      folder: AGENT_WORKSPACE,
      turn: openclaw.turn,
      // OpenClaw keys an invited Session under its Agent, and names it
      // publicly by that key.
      async invite(ref, said) {
        const key = openClawInviteSessionKey(openclaw.scope.agentId, ref)
        openclaw.storeSession(key, said)
        return key
      },
      rewinds: () => openclaw.requested("sessions.rewind"),
      childReads: (childId) => openclaw.historyReads(childId),
      discards: () => openclaw.requested("sessions.delete"),
    }
  },
  {
    gaps: {
      compactionReplaysAsLive:
        "out of scope: OpenClaw compaction replay is ALM-42",
      // The adapter maps no OpenClaw tool call to a terminal.
      terminalListedUntilExit: "the adapter shows no OpenClaw terminal",
      backgroundTerminalMasked: "the adapter shows no OpenClaw terminal",
      sameIdsLiveAndAfterReload: HISTORY_WITHOUT_THOUGHTS,
      historyAndLiveJoinedById: HISTORY_WITHOUT_THOUGHTS,
      oneTurnThroughQuestion: HISTORY_WITHOUT_THOUGHTS,
      catchUpWithStandardUpdates: HISTORY_WITHOUT_THOUGHTS,
      // Every approval carries a reviewer-safe presentation, so the adapter
      // holds none back, and `sessions.messages.subscribe` replays each
      // pending one (`SessionApprovalReplaySchema`), so a restarted gateway
      // presents it again rather than losing it.
      heldAndLostQuestions:
        "OpenClaw holds no approval back and replays every pending one on subscribe",
      // The release pushes no question, so the in-turn prompt is a plugin
      // approval, which ACP's `session/request_permission` offers every client
      // as options rather than an elicitation form.
      questionsOnlyToCapableClients:
        "OpenClaw asks only approvals, which every client answers",
      choiceOnlyQuestion: "OpenClaw asks only approvals, not questions",
      // The adapter projects no file change from an OpenClaw tool result.
      diffAddedWithGitPatchOrNone: "the adapter maps no OpenClaw file change",
      // `ModelChoiceSchema.thinkingLevels` is not mapped to efforts yet, so no
      // thought level is offered.
      thoughtLevelDefault: "the adapter offers no OpenClaw thought level",
      // A Session's `verboseLevel` is a free string in the pinned protocol,
      // which does not say what any level withholds from the stream.
      quietStreamPassedThrough:
        "the pinned OpenClaw protocol names no quieter stream",
    },
  }
)

/**
 * Every guest Send resolves its invitation with `create`, which OpenClaw
 * cannot honour: the Send resolves the reserved Session already there, as a
 * read does, or the guest's turn could not start at all.
 */
describe("OpenClaw invitation", () => {
  it("resolves the reserved Session for a Send that may create, as for a read", async () => {
    const openclaw = fakeOpenClaw()
    const key = openClawInviteSessionKey(openclaw.scope.agentId, "wire-guest")
    openclaw.storeSession(key)
    const { runtime, close } = composeOpenClawRuntime({
      ...fakeOpenClawClient(openclaw),
      baseUrl: "ws://127.0.0.1:18789",
      logger: captureLogs().logger,
    })
    try {
      const resolve = (create?: { firstTurnInstruction?: string }) =>
        runtime.resolveInvitedSession(
          openclaw.scope.agentId,
          "wire-guest",
          create
        )
      const found = { providerSessionId: key, created: false }

      await expect(resolve()).resolves.toEqual(found)
      await expect(resolve({})).resolves.toEqual(found)
    } finally {
      await close()
    }
  })
})

/** A reply is its run and its place in it, so a reload never renames one. */
describe("OpenClaw replies", () => {
  /** A turn of the fake's, its replies by the ids they streamed under. */
  async function playedTurn() {
    const openclaw = fakeOpenClaw()
    const { scope } = openclaw
    const { runtime, close } = composeOpenClawRuntime({
      ...fakeOpenClawClient(openclaw),
      baseUrl: "ws://127.0.0.1:18789",
      logger: captureLogs().logger,
    })
    onTestFinished(close)
    // The first read brings the link up.
    await runtime.listAgents()
    const live = new Map<string, string>()
    const follow = async ({ events }: { events: AsyncIterable<TurnEvent> }) => {
      for await (const event of events)
        if (event.kind === TurnEventKind.MessageChunk)
          live.set(
            event.messageId,
            (live.get(event.messageId) ?? "") + event.text
          )
    }
    const handle = await runtime.turns.start(scope, {
      turnId: "run-1",
      messageId: "user-1",
      prompt: "List the files",
    })
    const ended = follow(handle)
    const recover = async () =>
      follow(
        await runtime.turns.recover(scope, {
          turnId: "run-1",
          sessionId: scope.sessionId,
          position: handle.recoveryPosition() ?? "",
        })
      )
    const stored = async (limit: number) => {
      const { messages } = await runtime.history(
        scope.agentId,
        scope.providerSessionId,
        limit,
        0
      )
      return messages.flatMap((message) =>
        message.role === "assistant"
          ? [
              [
                message.id,
                message.content
                  .map((part) => (part.type === "text" ? part.text : ""))
                  .join(""),
              ],
            ]
          : []
      )
    }
    return { openclaw, live, ended, recover, stored }
  }

  it("keep the ids they streamed under once stored, past a prompt the run took in and on a page that misses the turn's start", async () => {
    const { openclaw, live, ended, stored } = await playedTurn()
    const { turn, queue } = openclaw
    await turn.firstResponse()
    await turn.firstResponse()
    queue.add("steer-1", "And their sizes")
    queue.steer("steer-1")
    await turn.firstResponse()
    await turn.secondResponse()
    await ended

    expect([...live.values()]).toEqual([
      "Reading the file.",
      "Reading the file.",
      "Reading the file.",
      "The file lists three names.",
    ])
    expect(await stored(200)).toEqual([...live])
    expect(await stored(1)).toEqual([...live].slice(-1))
    expect(await stored(7)).toEqual([...live].slice(-2))
  })

  it("name the last one as stored when the link missed the ones before it", async () => {
    const { openclaw, live, ended, recover, stored } = await playedTurn()
    const { turn } = openclaw
    await turn.firstResponse()
    await openclaw.dropLink()
    await turn.firstResponse()
    await turn.secondResponse()
    await openclaw.restoreLink()
    await ended
    await recover()

    const replies = await stored(200)
    expect(replies).toHaveLength(3)
    expect([...live]).toEqual([replies[0], replies[2]])
  })
})
