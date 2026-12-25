import { ndJsonStream } from "@agentclientprotocol/sdk/experimental/v2/unstable"
import * as grpc from "@grpc/grpc-js"
import * as protoLoader from "@grpc/proto-loader"
import { isIPv6 } from "node:net"
import type { AgentFiles } from "./agents"
import type { AgentDialer, AgentProcess } from "./connection"
import descriptor from "./vendor/process.json"

/** How the gateway starts the agent program through sandboxd. */
export type SandboxdDialerOptions = Readonly<{
  /** The port sandboxd's process service answers on in every sandbox. */
  port: number
  /** The bearer token sandboxd accepts, read again on every dial. */
  token: () => Promise<string>
  /** The agent program and its arguments. */
  command: readonly string[]
  /** The folder the program starts in. */
  cwd: string
}>

/** One event of a `Start` call, as `LOAD_OPTIONS` decodes it. */
type StartEvent = Readonly<{
  init?: { process_id?: number }
  stdout?: Uint8Array
  exit?: object
}>

type Done = (error: grpc.ServiceError | null) => void

/** The part of sandboxd's `process.v1.ProcessService` the dialer calls. */
type ProcessClient = grpc.Client & {
  Start(
    request: object,
    metadata: grpc.Metadata
  ): grpc.ClientReadableStream<StartEvent>
  WriteStdin(
    request: object,
    metadata: grpc.Metadata,
    done: Done
  ): grpc.ClientUnaryCall
  SendSignal(
    request: object,
    metadata: grpc.Metadata,
    options: grpc.CallOptions,
    done: Done
  ): grpc.ClientUnaryCall
}

/** The proto's own field names, as `process_id`, on both sides of the wire. */
const LOAD_OPTIONS = { keepCase: true }
/**
 * The most stdin one call carries: sandboxd's gRPC server refuses a message
 * past 4 MiB, and one ACP message holds a prompt's images and PDFs whole.
 */
const STDIN_CHUNK_BYTES = 1024 * 1024
/** How long `close()` waits for sandboxd to take the signal. */
const SIGNAL_TIMEOUT_MS = 5_000

/**
 * Starts the agent program in an Agent's pod through sandboxd's process
 * service, and carries ACP over the program's stdin and stdout; its stderr is
 * dropped. `close()` sends the program SIGTERM and then ends the call, which
 * makes sandboxd kill its process group.
 */
export function createSandboxdDialer(
  options: SandboxdDialerOptions
): AgentDialer {
  const definition = protoLoader.fromJSON(
    descriptor as Parameters<typeof protoLoader.fromJSON>[0],
    LOAD_OPTIONS
  )
  const ProcessService = grpc.makeClientConstructor(
    definition["process.v1.ProcessService"] as grpc.ServiceDefinition,
    "ProcessService"
  ) as unknown as new (
    address: string,
    credentials: grpc.ChannelCredentials
  ) => ProcessClient

  return async ({ host }, signal) => {
    signal.throwIfAborted()
    const token = await options.token()
    signal.throwIfAborted()

    const client = new ProcessService(
      `${isIPv6(host) ? `[${host}]` : host}:${options.port}`,
      grpc.credentials.createInsecure()
    )
    const metadata = new grpc.Metadata()
    metadata.set("authorization", `Bearer ${token}`)
    const call = client.Start(
      { config: { command: [...options.command], cwd: options.cwd } },
      metadata
    )

    let started!: (processId: number) => void
    let failed!: (cause: unknown) => void
    const init = new Promise<number>((resolve, reject) => {
      started = resolve
      failed = reject
    })
    const abort = () => {
      failed(signal.reason)
      call.cancel()
    }
    signal.addEventListener("abort", abort, { once: true })

    let reading = true
    let stdout!: ReadableStreamDefaultController<Uint8Array>
    const input = new ReadableStream<Uint8Array>({
      start: (controller) => {
        stdout = controller
      },
      cancel: () => {
        reading = false
      },
    })

    let ended = false
    const closed = (async () => {
      let cause: unknown
      try {
        for await (const event of call as AsyncIterable<StartEvent>) {
          if (event.init) started(event.init.process_id ?? 0)
          else if (event.stdout && reading) stdout.enqueue(event.stdout)
          else if (event.exit) break
        }
      } catch (error) {
        cause = error
      }
      ended = true
      failed(
        new Error("sandboxd ended the call before the program started", {
          cause,
        })
      )
      if (reading) stdout.close()
      call.cancel()
      client.close()
    })()

    let processId: number
    try {
      processId = await init
    } finally {
      signal.removeEventListener("abort", abort)
    }

    const output = new WritableStream<Uint8Array>({
      async write(chunk) {
        for (let at = 0; at < chunk.length; at += STDIN_CHUNK_BYTES) {
          const input = chunk.subarray(at, at + STDIN_CHUNK_BYTES)
          await unary((done) =>
            client.WriteStdin({ process_id: processId, input }, metadata, done)
          )
        }
      },
    })

    let closing: Promise<void> | undefined
    const close = () =>
      (closing ??= (async () => {
        if (!ended)
          await unary((done) =>
            client.SendSignal(
              { process_id: processId, signal: "SIGNAL_SIGTERM" },
              metadata,
              { deadline: Date.now() + SIGNAL_TIMEOUT_MS },
              done
            )
          ).catch(() => {})
        call.cancel()
        await closed
      })())

    return {
      stream: ndJsonStream(output, input),
      close,
      closed,
    } satisfies AgentProcess
  }
}

/** One unary call, as a promise of its end. */
function unary(start: (done: Done) => void): Promise<void> {
  return new Promise((resolve, reject) =>
    start((error) => (error ? reject(error) : resolve()))
  )
}

export type SandboxdFilesOptions = Readonly<{
  /** The port sandboxd's file service answers on in every sandbox. */
  port: number
  /** The bearer token sandboxd accepts, read again on every write. */
  token: () => Promise<string>
}>

/**
 * Writes files through sandboxd's file service, `PUT /v1/files/{path}`, which
 * resolves each path inside sandboxd's root and makes its missing folders.
 * Each write is create-only: a file that exists already fails the write.
 */
export function createSandboxdFiles(options: SandboxdFilesOptions): AgentFiles {
  return {
    async write(host, files, signal) {
      const origin = `http://${isIPv6(host) ? `[${host}]` : host}:${options.port}`
      for (const file of files) {
        const path = file.path.split("/").map(encodeURIComponent).join("/")
        const response = await fetch(`${origin}/v1/files/${path}`, {
          method: "PUT",
          headers: {
            authorization: `Bearer ${await options.token()}`,
            "content-type": "application/octet-stream",
            "if-none-match": "*",
          },
          body: file.content,
          ...(signal ? { signal } : {}),
        })
        await response.body?.cancel()
        if (response.status !== 204)
          throw new Error(
            `sandboxd answered ${response.status} writing ${file.path}`
          )
      }
    },
  }
}
