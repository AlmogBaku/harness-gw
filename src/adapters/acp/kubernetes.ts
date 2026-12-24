import {
  CustomObjectsApi,
  KubeConfig,
  ListWatch,
  Watch,
  type KubernetesListObject,
  type KubernetesObject,
} from "@kubernetes/client-node"
import { z } from "zod"

import { backoffDelay } from "../../../lifecycle"
import { LINK_BACKOFF } from "../../core/limits"
import { callEach } from "../../core/listeners"
import type { AgentDirectory, AgentEntry } from "./agents"

/** The label that makes a Sandbox one of the gateway's Agents, set to `true`. */
export const AGENT_LABEL = "harness-gw.dev/agent"
/** The annotation holding an Agent's name; its Sandbox's name stands in. */
export const NAME_ANNOTATION = "harness-gw.dev/name"
/** The annotation holding an Agent's description, when it has one. */
export const DESCRIPTION_ANNOTATION = "harness-gw.dev/description"

const AGENT_SELECTOR = `${AGENT_LABEL}=true`

/** agent-sandbox's Sandbox resource. */
const SANDBOXES = {
  group: "agents.x-k8s.io",
  version: "v1beta1",
  plural: "sandboxes",
} as const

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
  return {
    agentId: metadata.name,
    name: annotations[NAME_ANNOTATION] || metadata.name,
    ...(description !== undefined && { description }),
    revision: metadata.resourceVersion,
    ...(host !== undefined && { host }),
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
