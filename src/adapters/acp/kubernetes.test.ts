import { afterEach, beforeEach, describe, expect, it } from "vitest"

import type { AgentDirectory, Schedule } from "./agents"
import {
  AGENT_LABEL,
  createKubernetesDirectory,
  createKubernetesMaker,
  createKubernetesSchedules,
  CREATOR_SESSION_ANNOTATION,
  DESCRIPTION_ANNOTATION,
  NAME_ANNOTATION,
  ROLE_ANNOTATION,
  SCHEDULES_ANNOTATION,
} from "./kubernetes"
import {
  fakeKubernetes,
  type FakeKubernetes,
  type FakeSandbox,
} from "./test-utils/fake-kubernetes"

const NAMESPACE = "agents"
const SELECTOR = `${AGENT_LABEL}=true`

/** An Agent's Sandbox as agent-sandbox reports it once its pod runs. */
function sandbox(
  name: string,
  {
    ready = true,
    annotations,
  }: { ready?: boolean; annotations?: Record<string, unknown> } = {}
): FakeSandbox {
  return {
    metadata: {
      name,
      labels: { [AGENT_LABEL]: "true" },
      ...(annotations && { annotations }),
    },
    spec: { podTemplate: { spec: { containers: [{ name: "agent" }] } } },
    status: {
      conditions: [
        { type: "Suspended", status: "False" },
        { type: "PodScheduled", status: "True" },
        { type: "Ready", status: ready ? "True" : "False" },
      ],
      podIPs: ["10.42.0.12"],
      nodeName: "k3d-agents-server-0",
      selector: `agents.x-k8s.io/sandbox-name-hash=${name}`,
    },
  }
}

function setReady(ready: boolean) {
  return (stored: FakeSandbox) => {
    stored.status = sandbox(stored.metadata.name, { ready }).status
  }
}

/** Settles on the directory's next change, then stops listening. */
function nextChange(directory: AgentDirectory) {
  return new Promise<void>((resolve) => {
    const stop = directory.watch(() => {
      stop()
      resolve()
    })
  })
}

let kubernetes: FakeKubernetes
let directory: AgentDirectory | undefined

beforeEach(async () => {
  kubernetes = await fakeKubernetes({ namespace: NAMESPACE })
})

afterEach(async () => {
  directory?.close()
  directory = undefined
  await kubernetes.close()
})

function open() {
  directory = createKubernetesDirectory({
    namespace: NAMESPACE,
    kubeConfig: kubernetes.kubeConfig,
  })
  return directory
}

describe("createKubernetesDirectory", () => {
  it("lists each labelled Sandbox from its name, annotations and status, by agentId", async () => {
    const two = kubernetes.add(sandbox("agent-two", { ready: false }))
    const one = kubernetes.add(
      sandbox("agent-one", {
        annotations: {
          [NAME_ANNOTATION]: "Agent One",
          [DESCRIPTION_ANNOTATION]: "Reads the inbox",
        },
      })
    )
    kubernetes.add({
      ...sandbox("not-an-agent"),
      metadata: { name: "not-an-agent", labels: { [AGENT_LABEL]: "false" } },
    })

    await expect(open().list()).resolves.toEqual([
      {
        agentId: "agent-one",
        name: "Agent One",
        description: "Reads the inbox",
        revision: one.metadata.resourceVersion,
        host: "10.42.0.12",
      },
      {
        agentId: "agent-two",
        name: "agent-two",
        revision: two.metadata.resourceVersion,
      },
    ])
    await expect
      .poll(() =>
        kubernetes.requests.map(({ query }) => ({
          watch: query.watch === "true",
          labelSelector: query.labelSelector,
        }))
      )
      .toEqual([
        { watch: false, labelSelector: SELECTOR },
        { watch: true, labelSelector: SELECTOR },
      ])
  })

  it("gives a host only while the Sandbox is Ready", async () => {
    kubernetes.add(sandbox("agent-one", { ready: false }))
    const agents = open()
    const host = async () => (await agents.list())[0]?.host

    await expect(host()).resolves.toBeUndefined()

    let changed = nextChange(agents)
    kubernetes.change("agent-one", setReady(true))
    await changed
    await expect(host()).resolves.toBe("10.42.0.12")

    changed = nextChange(agents)
    kubernetes.change("agent-one", setReady(false))
    await changed
    await expect(host()).resolves.toBeUndefined()
  })

  it("brings an add, a change and a delete to list() and to its listeners", async () => {
    kubernetes.add(sandbox("agent-one"))
    const agents = open()
    const names = async () =>
      (await agents.list()).map(({ agentId, name }) => [agentId, name])
    await expect(names()).resolves.toEqual([["agent-one", "agent-one"]])

    let changed = nextChange(agents)
    kubernetes.add(sandbox("agent-two"))
    await changed
    await expect(names()).resolves.toEqual([
      ["agent-one", "agent-one"],
      ["agent-two", "agent-two"],
    ])

    changed = nextChange(agents)
    const renamed = kubernetes.change("agent-one", (stored) => {
      stored.metadata.annotations = { [NAME_ANNOTATION]: "Agent One" }
    })
    await changed
    await expect(agents.list()).resolves.toContainEqual(
      expect.objectContaining({
        agentId: "agent-one",
        name: "Agent One",
        revision: renamed.metadata.resourceVersion,
      })
    )

    changed = nextChange(agents)
    kubernetes.delete("agent-two")
    await changed
    await expect(names()).resolves.toEqual([["agent-one", "Agent One"]])
  })

  it("skips a malformed Sandbox and lists the others", async () => {
    kubernetes.add(sandbox("agent-one"))
    kubernetes.add(
      sandbox("agent-bad", { annotations: { [NAME_ANNOTATION]: 7 } })
    )
    const agents = open()
    const ids = async () => (await agents.list()).map(({ agentId }) => agentId)

    await expect(ids()).resolves.toEqual(["agent-one"])

    const changed = nextChange(agents)
    kubernetes.add({
      ...sandbox("agent-worse"),
      status: { podIPs: "10.42.0.13" },
    })
    await changed
    await expect(ids()).resolves.toEqual(["agent-one"])
  })

  it("stops the watch on close()", async () => {
    kubernetes.add(sandbox("agent-one"))
    const agents = open()
    await agents.list()
    await expect.poll(() => kubernetes.watches()).toBe(1)
    let heard = 0
    agents.watch(() => {
      heard += 1
    })

    agents.close()
    await expect.poll(() => kubernetes.watches()).toBe(0)
    const requests = kubernetes.requests.length
    kubernetes.add(sandbox("agent-two"))
    await new Promise((resolve) => setTimeout(resolve, 300))

    expect(heard).toBe(0)
    expect(kubernetes.requests).toHaveLength(requests)
  })
})

describe("createKubernetesMaker", () => {
  it("makes each Agent a Sandbox of the template's blueprint, stamped with its name and creating Session", async () => {
    const blueprint = {
      podTemplate: {
        metadata: { labels: { team: "agents" } },
        spec: { containers: [{ name: "agent", image: "agent:1" }] },
      },
      volumeClaimTemplates: [{ metadata: { name: "home" } }],
      service: false,
    }
    kubernetes.addTemplate("claude-agent", {
      ...blueprint,
      networkPolicyManagement: "Unmanaged",
    })
    kubernetes.add(
      sandbox("agent-creator", {
        annotations: { [ROLE_ANNOTATION]: "creator" },
      })
    )
    const maker = createKubernetesMaker({
      namespace: NAMESPACE,
      template: "claude-agent",
      kubeConfig: kubernetes.kubeConfig,
    })

    const agentId = await maker.create({
      name: "Inbox Helper!",
      description: "Reads the inbox",
      creatorSessionId: "session-7",
    })

    expect(agentId).toBe("inbox-helper-x1")
    const response = await fetch(
      new URL(
        `/apis/agents.x-k8s.io/v1beta1/namespaces/${NAMESPACE}/sandboxes`,
        kubernetes.kubeConfig.getCurrentCluster()!.server
      )
    )
    const { items } = (await response.json()) as { items: FakeSandbox[] }
    const made = items.find(({ metadata }) => metadata.name === agentId)!
    expect(made.metadata).toMatchObject({
      generateName: "inbox-helper-",
      labels: { [AGENT_LABEL]: "true" },
      annotations: {
        [NAME_ANNOTATION]: "Inbox Helper!",
        [DESCRIPTION_ANNOTATION]: "Reads the inbox",
        [CREATOR_SESSION_ANNOTATION]: "session-7",
      },
    })
    expect(made.spec).toEqual({
      ...blueprint,
      podTemplate: {
        ...blueprint.podTemplate,
        metadata: { labels: { team: "agents", [AGENT_LABEL]: "true" } },
      },
    })
    const listed = await open().list()
    expect(
      listed.map(({ agentId, creator, creatorSessionId }) => ({
        agentId,
        creator,
        creatorSessionId,
      }))
    ).toEqual([
      { agentId: "agent-creator", creator: true, creatorSessionId: undefined },
      { agentId, creator: undefined, creatorSessionId: "session-7" },
    ])
  })
})

describe("createKubernetesSchedules", () => {
  const nightly: Schedule = {
    id: "nightly",
    cron: "0 23 * * *",
    timezone: "Europe/London",
    title: "Nightly steward",
    prompt: "Run the nightly steward.",
  }
  const weekly: Schedule = { ...nightly, id: "weekly", cron: "0 9 * * 1" }

  it("keeps an Agent's schedules in an annotation, written at the version it read", async () => {
    kubernetes.add(
      sandbox("agent-one", { annotations: { [NAME_ANNOTATION]: "One" } })
    )
    const schedules = createKubernetesSchedules({
      namespace: NAMESPACE,
      kubeConfig: kubernetes.kubeConfig,
    })
    const listed = open()
    const schedulesListed = async () =>
      (await listed.list()).map((entry) => entry.schedules)

    await expect(
      schedules.update("agent-one", () => [nightly])
    ).resolves.toEqual([nightly])
    await expect.poll(schedulesListed).toEqual([[nightly]])

    // A write between the read and the patch makes the patch conflict; the
    // update reads again, and keeps both.
    let calls = 0
    const both = await schedules.update("agent-one", (current) => {
      calls += 1
      if (calls === 1)
        kubernetes.change("agent-one", (stored) => {
          stored.metadata.annotations = {
            ...stored.metadata.annotations,
            [DESCRIPTION_ANNOTATION]: "Changed meanwhile",
          }
        })
      return [...current, weekly]
    })
    expect(calls).toBe(2)
    expect(both).toEqual([nightly, weekly])
    await expect.poll(schedulesListed).toEqual([[nightly, weekly]])
    expect((await listed.list())[0]?.description).toBe("Changed meanwhile")

    await schedules.update("agent-one", () => [])
    await expect.poll(schedulesListed).toEqual([undefined])
    const { metadata } = kubernetes.change("agent-one", () => {})
    expect(metadata.annotations).not.toHaveProperty(SCHEDULES_ANNOTATION)
  })
})
