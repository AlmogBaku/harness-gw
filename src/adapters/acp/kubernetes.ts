import {
  ApiException,
  CustomObjectsApi,
  KubeConfig,
  ListWatch,
  PatchStrategy,
  setHeaderOptions,
  Watch,
  type KubernetesListObject,
  type KubernetesObject,
} from "@kubernetes/client-node"
import { z } from "zod"

import { backoffDelay } from "../../../lifecycle"
import { LINK_BACKOFF } from "../../core/limits"
import { callEach } from "../../core/listeners"
import type {
  AgentChats,
  AgentDirectory,
  AgentEntry,
  AgentMaker,
  AgentMarks,
  AgentSchedules,
  Schedule,
  SessionMarks,
} from "./agents"

/** The label that makes a Sandbox one of the gateway's Agents, set to `true`. */
export const AGENT_LABEL = "harness-gw.dev/agent"
/** The annotation holding an Agent's name; its Sandbox's name stands in. */
export const NAME_ANNOTATION = "harness-gw.dev/name"
/** The annotation holding an Agent's description, when it has one. */
export const DESCRIPTION_ANNOTATION = "harness-gw.dev/description"
/** The annotation that marks the creator Agent, set to `creator`. */
export const ROLE_ANNOTATION = "harness-gw.dev/role"
/** The annotation naming the Session whose create-Agent call made the Agent. */
export const CREATOR_SESSION_ANNOTATION = "harness-gw.dev/creator-session"
/** The annotation holding an Agent's schedules, as a JSON array. */
export const SCHEDULES_ANNOTATION = "harness-gw.dev/schedules"
/** The annotation holding its pinned and unread Sessions, as JSON. */
export const MARKS_ANNOTATION = "harness-gw.dev/session-marks"

/** The annotation holding an Agent's chat channels, separated by spaces. */
export const CHAT_CHANNELS_ANNOTATION = "harness-gw.dev/chat-channels"
/** The annotation naming the Session that listens to them. */
export const CHAT_SESSION_ANNOTATION = "harness-gw.dev/chat-session"

const AGENT_SELECTOR = `${AGENT_LABEL}=true`

/** agent-sandbox's Sandbox resource. */
const SANDBOXES = {
  group: "agents.x-k8s.io",
  version: "v1beta1",
  plural: "sandboxes",
} as const

/** agent-sandbox's SandboxTemplate resource. */
const TEMPLATES = {
  group: "extensions.agents.x-k8s.io",
  version: "v1beta1",
  plural: "sandboxtemplates",
} as const

/**
 * The workload fields a SandboxTemplate shares with a Sandbox, its blueprint,
 * as agent-sandbox's own claim controller copies them.
 */
const BLUEPRINT = [
  "podTemplate",
  "volumeClaimTemplates",
  "persistentVolumeClaimRetentionPolicy",
  "service",
  "failedPodPolicy",
] as const

/** A failure this long after the one before it backs off from the start. */
const BACKOFF_RESET_MS = 60_000

/** The fields of a Sandbox an entry is made of. */
const sandboxSchema = z.object({
  metadata: z.object({
    name: z.string().min(1),
    resourceVersion: z.string().min(1),
    annotations: z.record(z.string(), z.string()).optional(),
  }),
  status: z
    .object({
      conditions: z
        .array(z.object({ type: z.string(), status: z.string() }))
        .optional(),
      podIPs: z.array(z.string().min(1)).optional(),
    })
    .optional(),
})

/** One stored schedule, as the schedule tools write it. */
const scheduleSchema = z.object({
  id: z.string().min(1),
  cron: z.string().min(1),
  timezone: z.string().min(1),
  title: z.string().min(1),
  prompt: z.string().min(1),
  agent: z.string().min(1).optional(),
})

const marksSchema = z.object({
  pinned: z.array(z.string()),
  unread: z.array(z.string()),
})

/** What an annotation's JSON holds; nothing for one missing or malformed. */
function annotated<T>(schema: z.ZodType<T>, stored: string | undefined) {
  if (!stored) return undefined
  try {
    return schema.safeParse(JSON.parse(stored)).data
  } catch {
    return undefined
  }
}

const schedulesOf = (annotations: Record<string, string> = {}): Schedule[] =>
  annotated(z.array(scheduleSchema), annotations[SCHEDULES_ANNOTATION]) ?? []

/** One Sandbox as its entry, or `undefined` for one malformed. */
function entryOf(object: unknown): AgentEntry | undefined {
  const parsed = sandboxSchema.safeParse(object)
  if (!parsed.success) return undefined
  const { metadata, status } = parsed.data
  const annotations = metadata.annotations ?? {}
  const description = annotations[DESCRIPTION_ANNOTATION]
  const ready = status?.conditions?.some(
    ({ type, status }) => type === "Ready" && status === "True"
  )
  const host = ready ? status?.podIPs?.[0] : undefined
  const creatorSessionId = annotations[CREATOR_SESSION_ANNOTATION]
  const schedules = schedulesOf(annotations)
  const chatChannels = (annotations[CHAT_CHANNELS_ANNOTATION] ?? "")
    .split(/\s+/u)
    .filter(Boolean)
  const chatSessionId = annotations[CHAT_SESSION_ANNOTATION]
  const marks = annotated(marksSchema, annotations[MARKS_ANNOTATION])
  return {
    agentId: metadata.name,
    name: annotations[NAME_ANNOTATION] || metadata.name,
    ...(description !== undefined && { description }),
    revision: metadata.resourceVersion,
    ...(host !== undefined && { host }),
    ...(annotations[ROLE_ANNOTATION] === "creator" && { creator: true }),
    ...(creatorSessionId && { creatorSessionId }),
    ...(schedules.length > 0 && { schedules }),
    ...(chatChannels.length > 0 && { chatChannels }),
    ...(chatSessionId && { chatSessionId }),
    ...(marks && { marks }),
  }
}

const byAgentId = (a: AgentEntry, b: AgentEntry) =>
  a.agentId < b.agentId ? -1 : a.agentId > b.agentId ? 1 : 0

/**
 * client-node's Watch as the directory's informer drives it. The informer
 * opens a watch only once it holds a list, so the first open is the first
 * sync. A setup that fails (an unreadable token, a failing exec credential)
 * reaches `done` as any other failure does: thrown, it would escape a restart
 * the informer makes by itself and leave it stopped with nothing to retry.
 * Once the directory is closed it opens no watch, and ends one that lands.
 */
class DirectoryWatch extends Watch {
  readonly #directory: Readonly<{ opened(): void; closed(): boolean }>

  constructor(
    config: KubeConfig,
    directory: Readonly<{ opened(): void; closed(): boolean }>
  ) {
    super(config)
    this.#directory = directory
  }

  override async watch(...args: Parameters<Watch["watch"]>) {
    if (this.#directory.closed()) return new AbortController()
    this.#directory.opened()
    try {
      const request = await super.watch(...args)
      if (this.#directory.closed()) request.abort()
      return request
    } catch (error) {
      args[3](error)
      return new AbortController()
    }
  }
}

export type KubernetesDirectoryOptions = Readonly<{
  /** The namespace the gateway's Agents run in; the only one it reads. */
  namespace: string
  /** Defaults to the pod's service account, or else `KUBECONFIG`. */
  kubeConfig?: KubeConfig
}>

function defaultKubeConfig() {
  const config = new KubeConfig()
  config.loadFromDefault()
  return config
}

/**
 * The Agents of the `acp` runtime as the Sandboxes labelled {@link AGENT_LABEL}
 * in one namespace, one always-running Sandbox (one pod) each. A cache fed by
 * client-node's informer holds them: it lists, then watches from the list's
 * resource version, resumes a watch that ends from where it left off, and
 * lists again when the API answers 410 Gone. A start that fails or a watch
 * that drops starts again on backoff with full jitter.
 */
export function createKubernetesDirectory({
  namespace,
  kubeConfig = defaultKubeConfig(),
}: KubernetesDirectoryOptions): AgentDirectory {
  const api = kubeConfig.makeApiClient(CustomObjectsApi)
  const listeners = new Set<() => void>()
  let closed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  /** Failures since the backoff last started over. */
  let failures = 0
  let failedAt = Number.NEGATIVE_INFINITY

  const firstSync = Promise.withResolvers<void>()
  // A directory closed before it synced rejects only the lists waiting.
  firstSync.promise.catch(() => {})

  // What `makeInformer` builds, with a DirectoryWatch for its plain Watch.
  const informer = new ListWatch<KubernetesObject>(
    `/apis/${SANDBOXES.group}/${SANDBOXES.version}/namespaces/${encodeURIComponent(namespace)}/${SANDBOXES.plural}`,
    new DirectoryWatch(kubeConfig, {
      opened: () => firstSync.resolve(),
      closed: () => closed,
    }),
    async () =>
      (await api.listNamespacedCustomObject({
        ...SANDBOXES,
        namespace,
        labelSelector: AGENT_SELECTOR,
      })) as KubernetesListObject<KubernetesObject>,
    false,
    AGENT_SELECTOR
  )

  /**
   * The informer stops on any error but 410, and reports it; it starts again
   * on backoff, as a start that rejects does.
   */
  const start = () => {
    informer.start().catch(retry)
  }
  const retry = () => {
    if (closed || timer !== undefined) return
    const now = performance.now()
    if (now - failedAt > BACKOFF_RESET_MS) failures = 0
    failedAt = now
    timer = setTimeout(
      () => {
        timer = undefined
        start()
      },
      backoffDelay(failures++, LINK_BACKOFF)
    )
  }
  informer.on("error", retry)
  informer.on("change", () => {
    if (!closed) callEach(listeners, undefined, "agents.listener_failed")
  })
  start()

  return {
    async list() {
      await firstSync.promise
      if (closed) throw new Error("The Agent directory is closed")
      return informer
        .list()
        .flatMap((object) => entryOf(object) ?? [])
        .sort(byAgentId)
    },
    watch(listener) {
      if (closed) return () => {}
      const subscription = () => listener()
      listeners.add(subscription)
      return () => {
        listeners.delete(subscription)
      }
    },
    close() {
      if (closed) return
      closed = true
      clearTimeout(timer)
      timer = undefined
      listeners.clear()
      firstSync.reject(new Error("The Agent directory is closed"))
      informer.stop().catch(() => {})
    },
  }
}

export type KubernetesMakerOptions = Readonly<{
  namespace: string
  /** The operator's SandboxTemplate in `namespace` that each new Agent copies. */
  template: string
  kubeConfig?: KubeConfig
}>

const templateSchema = z.object({
  spec: z.looseObject({
    podTemplate: z.looseObject({
      metadata: z.looseObject({}).optional(),
    }),
  }),
})

const createdSchema = z.object({
  metadata: z.object({ name: z.string().min(1) }),
})

/** A Sandbox name's start for an Agent's name: lowercase, at most 40 long. */
function namePrefix(name: string) {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .slice(0, 40)
    .replace(/^-+|-+$/gu, "")
  return `${slug || "agent"}-`
}

/**
 * Makes each Agent as a Sandbox of its own, labelled {@link AGENT_LABEL}, with
 * the template's blueprint copied whole and the Agent's name, description and
 * creating Session as annotations. Kubernetes completes the name. The pod gets
 * the label too, so the policies that select Agents select it.
 */
export function createKubernetesMaker({
  namespace,
  template,
  kubeConfig = defaultKubeConfig(),
}: KubernetesMakerOptions): AgentMaker {
  const api = kubeConfig.makeApiClient(CustomObjectsApi)
  return {
    async create({ name, description, creatorSessionId }) {
      const { spec } = templateSchema.parse(
        await api.getNamespacedCustomObject({
          ...TEMPLATES,
          namespace,
          name: template,
        })
      )
      const blueprint: Record<string, unknown> = {}
      for (const field of BLUEPRINT)
        if (spec[field] !== undefined)
          blueprint[field] = structuredClone(spec[field])
      const podTemplate = blueprint.podTemplate as typeof spec.podTemplate
      const labels = (podTemplate.metadata?.labels ?? {}) as object
      podTemplate.metadata = {
        ...podTemplate.metadata,
        labels: { ...labels, [AGENT_LABEL]: "true" },
      }
      const created = await api.createNamespacedCustomObject({
        ...SANDBOXES,
        namespace,
        body: {
          apiVersion: `${SANDBOXES.group}/${SANDBOXES.version}`,
          kind: "Sandbox",
          metadata: {
            generateName: namePrefix(name),
            labels: { [AGENT_LABEL]: "true" },
            annotations: {
              [NAME_ANNOTATION]: name,
              ...(description ? { [DESCRIPTION_ANNOTATION]: description } : {}),
              [CREATOR_SESSION_ANNOTATION]: creatorSessionId,
            },
          },
          spec: blueprint,
        },
      })
      return createdSchema.parse(created).metadata.name
    },
  }
}

export type KubernetesSchedulesOptions = Readonly<{
  namespace: string
  kubeConfig?: KubeConfig
}>

/**
 * Keeps each Agent's schedules in an annotation on its Sandbox. An update
 * reads the Sandbox, then patches it at the version it read, so a write that
 * landed between the two is never lost: the update reads again, once.
 */
export function createKubernetesSchedules({
  namespace,
  kubeConfig = defaultKubeConfig(),
}: KubernetesSchedulesOptions): AgentSchedules {
  const api = kubeConfig.makeApiClient(CustomObjectsApi)
  return {
    async update(agentId, change) {
      for (let attempt = 1; ; attempt += 1) {
        const { metadata } = sandboxSchema.parse(
          await api.getNamespacedCustomObject({
            ...SANDBOXES,
            namespace,
            name: agentId,
          })
        )
        const schedules = change(schedulesOf(metadata.annotations))
        try {
          await api.patchNamespacedCustomObject(
            {
              ...SANDBOXES,
              namespace,
              name: agentId,
              body: {
                metadata: {
                  resourceVersion: metadata.resourceVersion,
                  annotations: {
                    [SCHEDULES_ANNOTATION]:
                      schedules.length > 0 ? JSON.stringify(schedules) : null,
                  },
                },
              },
            },
            setHeaderOptions("Content-Type", PatchStrategy.MergePatch)
          )
          return schedules
        } catch (error) {
          if (
            attempt === 1 &&
            error instanceof ApiException &&
            error.code === 409
          )
            continue
          throw error
        }
      }
    },
  }
}

/**
 * Keeps each Agent's marks in an annotation on its Sandbox. The gateway is
 * their only writer, so a write needs no version.
 */
export function createKubernetesMarks({
  namespace,
  kubeConfig = defaultKubeConfig(),
}: KubernetesSchedulesOptions): AgentMarks {
  const api = kubeConfig.makeApiClient(CustomObjectsApi)
  return {
    async write(agentId: string, marks: SessionMarks) {
      const none = marks.pinned.length + marks.unread.length === 0
      await api.patchNamespacedCustomObject(
        {
          ...SANDBOXES,
          namespace,
          name: agentId,
          body: {
            metadata: {
              annotations: {
                [MARKS_ANNOTATION]: none ? null : JSON.stringify(marks),
              },
            },
          },
        },
        setHeaderOptions("Content-Type", PatchStrategy.MergePatch)
      )
    },
  }
}

/** Keeps each Agent's chat Session in an annotation on its Sandbox. */
export function createKubernetesChats({
  namespace,
  kubeConfig = defaultKubeConfig(),
}: KubernetesSchedulesOptions): AgentChats {
  const api = kubeConfig.makeApiClient(CustomObjectsApi)
  return {
    async keep(agentId, sessionId) {
      await api.patchNamespacedCustomObject(
        {
          ...SANDBOXES,
          namespace,
          name: agentId,
          body: {
            metadata: { annotations: { [CHAT_SESSION_ANNOTATION]: sessionId } },
          },
        },
        setHeaderOptions("Content-Type", PatchStrategy.MergePatch)
      )
    },
  }
}
