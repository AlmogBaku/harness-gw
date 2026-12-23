/**
 * fakeKubernetes — an in-process Kubernetes API serving agent-sandbox's
 * Sandboxes in one namespace, over plain HTTP with no auth. It answers LIST,
 * GET and a merge PATCH of one Sandbox (a conflict when the patch names a
 * resource version that is not the current one), and WATCH as a stream of
 * JSON lines resumed from a resource version, LIST and WATCH filtered by an
 * equality label selector as the API filters them: a change
 * that moves a Sandbox into or out of a watch's selector reaches that watch
 * as an add or a delete. It records every request it gets, and a test adds,
 * changes and deletes Sandboxes, each change stamped with a new resource
 * version.
 *
 * Usage:
 *
 *   const kubernetes = await fakeKubernetes({ namespace: "agents" })
 *   createKubernetesDirectory({ namespace: "agents", kubeConfig: kubernetes.kubeConfig })
 *   kubernetes.add({ metadata: { name: "agent-one" } })
 */
import { createServer, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"

import { KubeConfig } from "@kubernetes/client-node"

const API_VERSION = "agents.x-k8s.io/v1beta1"
const CREATED = "2026-01-02T03:04:05Z"

/**
 * A Sandbox as a test writes it. Only its name is required, and nothing is
 * checked, so a test can store a malformed one.
 */
export type FakeSandbox = {
  metadata: {
    name: string
    labels?: Record<string, string>
    annotations?: Record<string, unknown>
    [field: string]: unknown
  }
  [field: string]: unknown
}

/** One request the fake got. */
export type FakeRequest = Readonly<{
  method: string
  path: string
  query: Readonly<Record<string, string>>
}>

type EventType = "ADDED" | "MODIFIED" | "DELETED"

/** One write, as each watch is told of it through its own selector. */
type Write = Readonly<{
  resourceVersion: number
  before?: FakeSandbox
  after?: FakeSandbox
}>

type OpenWatch = Readonly<{ response: ServerResponse; selector: string }>

/** `patch` applied to `target` as a JSON merge patch (RFC 7386). */
function mergePatch(target: unknown, patch: unknown): unknown {
  if (typeof patch !== "object" || patch === null || Array.isArray(patch))
    return patch
  const merged: Record<string, unknown> =
    typeof target === "object" && target !== null && !Array.isArray(target)
      ? { ...(target as Record<string, unknown>) }
      : {}
  for (const [key, value] of Object.entries(patch))
    if (value === null) delete merged[key]
    else merged[key] = mergePatch(merged[key], value)
  return merged
}

/** Whether `labels` hold every `key=value` of an equality selector. */
function selects(selector: string, sandbox: FakeSandbox | undefined) {
  if (!sandbox) return false
  const labels = sandbox.metadata.labels ?? {}
  return selector
    .split(",")
    .filter(Boolean)
    .every((term) => {
      const [key, value] = term.split("=")
      return key !== undefined && labels[key.trim()] === value?.trim()
    })
}

/** The event `write` makes for a watch of `selector`, if it sees one. */
function eventOf(write: Write, selector: string) {
  const was = selects(selector, write.before)
  const is = selects(selector, write.after)
  const type: EventType | undefined =
    was && is ? "MODIFIED" : is ? "ADDED" : was ? "DELETED" : undefined
  const object = write.after ?? write.before
  return type && { type, object }
}

export type FakeKubernetes = Readonly<{
  /** Points client-node at the fake. */
  kubeConfig: KubeConfig
  /** Every request so far, in the order it came. */
  requests: readonly FakeRequest[]
  /** Stores a new Sandbox and returns it as the API holds it. */
  add(sandbox: FakeSandbox): FakeSandbox
  /** Stores a SandboxTemplate with `spec`, which a GET by name answers. */
  addTemplate(name: string, spec: Record<string, unknown>): void
  /** Changes a stored Sandbox in place and returns it as the API holds it. */
  change(name: string, update: (sandbox: FakeSandbox) => void): FakeSandbox
  delete(name: string): void
  /** The watch streams open now. */
  watches(): number
  close(): Promise<void>
}>

export async function fakeKubernetes({
  namespace,
}: Readonly<{ namespace: string }>): Promise<FakeKubernetes> {
  const collection = `/apis/${API_VERSION}/namespaces/${namespace}/sandboxes`
  const templatePath = `/apis/extensions.agents.x-k8s.io/v1beta1/namespaces/${namespace}/sandboxtemplates/`
  const templates = new Map<string, Record<string, unknown>>()
  const sandboxes = new Map<string, FakeSandbox>()
  let generated = 0
  const writes: Write[] = []
  const watches = new Set<OpenWatch>()
  const requests: FakeRequest[] = []
  let resourceVersion = 100

  const send = (watch: OpenWatch, write: Write) => {
    const event = eventOf(write, watch.selector)
    if (event) watch.response.write(`${JSON.stringify(event)}\n`)
  }
  const record = (write: Write) => {
    writes.push(write)
    for (const watch of watches) send(watch, write)
  }
  const stamp = (sandbox: FakeSandbox) => {
    resourceVersion += 1
    sandbox.metadata.resourceVersion = String(resourceVersion)
    return resourceVersion
  }

  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://fake")
    const query = Object.fromEntries(url.searchParams)
    requests.push({ method: request.method ?? "", path: url.pathname, query })
    const template =
      request.method === "GET" && url.pathname.startsWith(templatePath)
        ? templates.get(url.pathname.slice(templatePath.length))
        : undefined
    if (template) {
      response.writeHead(200, { "content-type": "application/json" })
      response.end(JSON.stringify(template))
      return
    }
    if (request.method === "POST" && url.pathname === collection) {
      let body = ""
      request.on("data", (chunk: Buffer) => (body += chunk.toString()))
      request.on("end", () => {
        const sandbox = JSON.parse(body) as FakeSandbox & {
          metadata: { generateName?: string }
        }
        sandbox.metadata.name ??= `${sandbox.metadata.generateName}x${(generated += 1)}`
        response.writeHead(201, { "content-type": "application/json" })
        response.end(JSON.stringify(created.add(sandbox)))
      })
      return
    }
    const name = url.pathname.startsWith(`${collection}/`)
      ? url.pathname.slice(collection.length + 1)
      : undefined
    const named = name === undefined ? undefined : sandboxes.get(name)
    if (named && request.method === "GET") {
      response.writeHead(200, { "content-type": "application/json" })
      response.end(JSON.stringify(named))
      return
    }
    if (named && name && request.method === "PATCH") {
      let body = ""
      request.on("data", (chunk: Buffer) => (body += chunk.toString()))
      request.on("end", () => {
        const patch = JSON.parse(body) as {
          metadata?: { resourceVersion?: string }
        }
        const asked = patch.metadata?.resourceVersion
        if (asked !== undefined && asked !== named.metadata.resourceVersion) {
          response.writeHead(409, { "content-type": "application/json" })
          response.end(
            JSON.stringify({ kind: "Status", status: "Failure", code: 409 })
          )
          return
        }
        const after = created.change(name, (sandbox) => {
          const merged = mergePatch(sandbox, patch) as FakeSandbox
          for (const key of Object.keys(sandbox)) delete sandbox[key]
          Object.assign(sandbox, merged)
        })
        response.writeHead(200, { "content-type": "application/json" })
        response.end(JSON.stringify(after))
      })
      return
    }
    if (request.method !== "GET" || url.pathname !== collection) {
      response.writeHead(404, { "content-type": "application/json" })
      response.end(
        JSON.stringify({ kind: "Status", status: "Failure", code: 404 })
      )
      return
    }
    const selector = query.labelSelector ?? ""
    if (query.watch !== "true") {
      response.writeHead(200, { "content-type": "application/json" })
      response.end(
        JSON.stringify({
          apiVersion: API_VERSION,
          kind: "SandboxList",
          metadata: { resourceVersion: String(resourceVersion) },
          items: [...sandboxes.values()].filter((sandbox) =>
            selects(selector, sandbox)
          ),
        })
      )
      return
    }
    const watch = { response, selector }
    response.writeHead(200, { "content-type": "application/json" })
    response.flushHeaders()
    const from = Number(query.resourceVersion)
    if (from > 0) {
      for (const write of writes)
        if (write.resourceVersion > from) send(watch, write)
    } else {
      for (const after of sandboxes.values())
        send(watch, { resourceVersion, after })
    }
    watches.add(watch)
    response.on("close", () => watches.delete(watch))
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address() as AddressInfo

  const kubeConfig = new KubeConfig()
  kubeConfig.loadFromOptions({
    // client-node refuses plain HTTP unless TLS verification is off.
    clusters: [
      {
        name: "fake",
        server: `http://127.0.0.1:${port}`,
        skipTLSVerify: true,
      },
    ],
    users: [{ name: "fake" }],
    contexts: [{ name: "fake", cluster: "fake", user: "fake", namespace }],
    currentContext: "fake",
  })

  const stored = (name: string) => {
    const sandbox = sandboxes.get(name)
    if (!sandbox) throw new Error(`No Sandbox ${name}`)
    return sandbox
  }

  const created: FakeKubernetes = {
    kubeConfig,
    requests,
    addTemplate(name, spec) {
      templates.set(name, {
        apiVersion: "extensions.agents.x-k8s.io/v1beta1",
        kind: "SandboxTemplate",
        metadata: { name, namespace },
        spec,
      })
    },
    add(sandbox) {
      if (sandboxes.has(sandbox.metadata.name))
        throw new Error(`Sandbox ${sandbox.metadata.name} exists`)
      const after = structuredClone(sandbox)
      after.apiVersion = API_VERSION
      after.kind = "Sandbox"
      after.metadata.namespace = namespace
      after.metadata.creationTimestamp ??= CREATED
      const version = stamp(after)
      sandboxes.set(after.metadata.name, after)
      record({ resourceVersion: version, after })
      return structuredClone(after)
    },
    change(name, update) {
      const before = stored(name)
      const after = structuredClone(before)
      update(after)
      const version = stamp(after)
      sandboxes.set(name, after)
      record({ resourceVersion: version, before, after })
      return structuredClone(after)
    },
    delete(name) {
      const before = structuredClone(stored(name))
      sandboxes.delete(name)
      record({ resourceVersion: stamp(before), before })
    },
    watches: () => watches.size,
    async close() {
      for (const { response } of watches) response.destroy()
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
  return created
}
