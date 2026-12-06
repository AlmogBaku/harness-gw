import { Worker } from "node:worker_threads"

import type { TailscaleLibrary } from "./library"

/** `TailscaleLibrary`, each call answered later. */
export type AsyncTailscaleLibrary = {
  [Method in keyof TailscaleLibrary]: (
    ...args: Parameters<TailscaleLibrary[Method]>
  ) => Promise<ReturnType<TailscaleLibrary[Method]>>
}

/** A library whose calls run on a worker thread, which `terminate` ends. */
export type WorkerTailscaleLibrary = AsyncTailscaleLibrary & {
  /** Ends the worker, whatever call it is in, without waiting for it. */
  terminate(): void
}

/** One call the gateway posts to the worker. */
export type LibraryCall = {
  id: number
  method: keyof TailscaleLibrary
  args: unknown[]
}

/** What the worker loads: `module`'s `exportName`, called with `args`. */
export type LibraryWorkerData = {
  module: string
  exportName: string
  args: unknown[]
}

type WorkerMessage =
  | { loaded: true }
  | { loaded: false; message: string }
  | { id: number; ok: true; value: unknown }
  | { id: number; ok: false; message: string }

/**
 * Longer than the library's own 10 s bound on a status read, so a call that
 * answers late is still a call that answers.
 */
const CALL_TIMEOUT_MS = 15_000

export type WorkerTailscaleLibraryOptions = {
  /** The module that opens the library; the native libtailscale by default. */
  module?: string
  exportName?: string
  args?: unknown[]
  callTimeoutMs?: number
}

/**
 * Set by the build of the executable (scripts/build-binary.mjs), where a
 * module has no file of its own: the worker and the library are entries of
 * the executable, named by their paths from the repository's root.
 */
declare const HGW_COMPILED: boolean | undefined
const COMPILED = typeof HGW_COMPILED !== "undefined" && HGW_COMPILED
const WORKER = COMPILED
  ? "./src/tailscale/library-worker.ts"
  : new URL("./library-worker.ts", import.meta.url)
const LIBRARY = COMPILED
  ? "./library.ts"
  : new URL("./library.ts", import.meta.url).href

const METHODS = [
  "create",
  "setDir",
  "setHostname",
  "setAuthKey",
  "start",
  "status",
  "loopback",
  "close",
] as const satisfies readonly (keyof TailscaleLibrary)[]

/**
 * Opens the library on its own worker thread and settles once it has loaded,
 * or rejects with the reason it could not. No libtailscale call then runs on
 * the thread that serves the listeners: a call that blocks holds the worker
 * alone, and the gateway sees it as a call that failed after `callTimeoutMs`.
 */
export async function openWorkerTailscaleLibrary(
  options: WorkerTailscaleLibraryOptions = {}
): Promise<WorkerTailscaleLibrary> {
  const {
    module = LIBRARY,
    exportName = "openTailscaleLibrary",
    args = [],
    callTimeoutMs = CALL_TIMEOUT_MS,
  } = options
  const worker = new Worker(WORKER, {
    workerData: { module, exportName, args } satisfies LibraryWorkerData,
  })
  // The listeners keep the process alive; a worker stuck in a call must not.
  worker.unref()
  /** Ends the worker; one stuck in a call may take its time, and no one waits. */
  const stop = () => {
    worker.terminate().catch(() => undefined)
  }

  const pending = new Map<
    number,
    { resolve(value: unknown): void; reject(err: Error): void }
  >()
  let nextId = 0
  let ended: Error | undefined
  const end = (err: Error) => {
    ended ??= err
    for (const call of pending.values()) call.reject(ended)
    pending.clear()
  }

  await new Promise<void>((resolve, reject) => {
    worker.on("message", (message: WorkerMessage) => {
      if ("loaded" in message) {
        if (message.loaded) resolve()
        else reject(new Error(message.message))
        return
      }
      const call = pending.get(message.id)
      if (!call) return
      pending.delete(message.id)
      if (message.ok) call.resolve(message.value)
      else call.reject(new Error(message.message))
    })
    worker.on("error", (err: Error) => {
      end(err)
      reject(err)
    })
    worker.on("exit", (code) => {
      const err = new Error(`tailscale worker exited with code ${code}`)
      end(err)
      reject(err)
    })
  }).catch((err: unknown) => {
    stop()
    throw err
  })

  const call = (method: keyof TailscaleLibrary, values: unknown[]) =>
    new Promise<unknown>((resolve, reject) => {
      if (ended) return reject(ended)
      const id = nextId++
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(
          new Error(
            `tailscale ${method} did not answer within ${callTimeoutMs} ms`
          )
        )
      }, callTimeoutMs)
      timer.unref?.()
      pending.set(id, {
        resolve(value) {
          clearTimeout(timer)
          resolve(value)
        },
        reject(err) {
          clearTimeout(timer)
          reject(err)
        },
      })
      worker.postMessage({ id, method, args: values } satisfies LibraryCall)
    })

  const library = Object.fromEntries(
    METHODS.map((method) => [
      method,
      (...values: unknown[]) => call(method, values),
    ])
  ) as AsyncTailscaleLibrary
  return {
    ...library,
    terminate() {
      end(new Error("tailscale worker terminated"))
      stop()
    },
  }
}
