import type { AnyMessage } from "@agentclientprotocol/sdk/experimental/v2/unstable"
import * as grpc from "@grpc/grpc-js"
import * as protoLoader from "@grpc/proto-loader"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createSandboxdDialer, createSandboxdFiles } from "./sandboxd"

const TOKEN = "synthetic-sandboxd-token"
const ADDRESS = { agentId: "agent-1", host: "127.0.0.1" }

/** One program the fake sandboxd runs: what reached its stdin, its signals. */
type Program = {
  id: number
  stdin: string
  signals: string[]
  /** Writes `text` to the program's stdout. */
  print(text: string): void
  /** Ends the program, as sandboxd does once it exits. */
  exit(code: number): void
}

type Request = Readonly<{
  process_id?: number
  input?: Uint8Array
  signal?: string
}>

/**
 * sandboxd's process service, from the vendored proto, over programs that do
 * nothing by themselves: a test reads their stdin and writes their stdout.
 */
async function startSandboxd() {
  const definition = protoLoader.loadSync(
    join(import.meta.dirname, "vendor/process.proto"),
    { keepCase: true, enums: String }
  )
  const programs: Program[] = []
  const refused = (metadata: grpc.Metadata) =>
    metadata.get("authorization")[0] === `Bearer ${TOKEN}`
      ? undefined
      : { code: grpc.status.UNAUTHENTICATED, details: "invalid bearer token" }
  const find = (request: Request) =>
    programs.find((program) => program.id === request.process_id)

  const server = new grpc.Server()
  server.addService(
    definition["process.v1.ProcessService"] as grpc.ServiceDefinition,
    {
      Start(call: grpc.ServerWritableStream<object, object>) {
        const error = refused(call.metadata)
        if (error) return call.emit("error", error)
        const program: Program = {
          id: programs.length + 1,
          stdin: "",
          signals: [],
          print: (text) => call.write({ stdout: Buffer.from(text) }),
          exit: (code) => {
            call.write({ exit: { exit_code: code } })
            call.end()
          },
        }
        programs.push(program)
        call.write({ init: { process_id: program.id } })
      },
      WriteStdin(
        call: grpc.ServerUnaryCall<Request, object>,
        callback: grpc.sendUnaryData<object>
      ) {
        const program = find(call.request)
        const error = refused(call.metadata)
        if (error || !program)
          return callback(error ?? { code: grpc.status.NOT_FOUND })
        program.stdin += Buffer.from(call.request.input ?? []).toString()
        callback(null, {})
      },
      SendSignal(
        call: grpc.ServerUnaryCall<Request, object>,
        callback: grpc.sendUnaryData<object>
      ) {
        const program = find(call.request)
        const error = refused(call.metadata)
        if (error || !program)
          return callback(error ?? { code: grpc.status.NOT_FOUND })
        // The program ignores it, so only the dialer can end the call.
        program.signals.push(String(call.request.signal))
        callback(null, {})
      },
    }
  )
  const port = await new Promise<number>((resolve, reject) =>
    server.bindAsync(
      "127.0.0.1:0",
      grpc.ServerCredentials.createInsecure(),
      (error, bound) => (error ? reject(error) : resolve(bound))
    )
  )
  return { port, programs, stop: () => server.forceShutdown() }
}

let sandboxd: Awaited<ReturnType<typeof startSandboxd>>

beforeEach(async () => {
  sandboxd = await startSandboxd()
})
afterEach(() => sandboxd.stop())

function dialer(token: () => Promise<string> = async () => TOKEN) {
  return createSandboxdDialer({
    port: sandboxd.port,
    token,
    command: ["claude-agent-acp"],
    cwd: "/home/agent",
  })
}

describe("createSandboxdDialer", () => {
  it("sends the token it reads on each dial, and rejects one sandboxd refuses", async () => {
    let token = "rotated-out-token"
    const dial = dialer(async () => token)

    await expect(
      dial(ADDRESS, new AbortController().signal)
    ).rejects.toMatchObject({ cause: { code: grpc.status.UNAUTHENTICATED } })
    expect(sandboxd.programs).toHaveLength(0)

    token = TOKEN
    await dial(ADDRESS, new AbortController().signal)
    expect(sandboxd.programs).toHaveLength(1)
  })

  it("carries a message to the program's stdin and a line it prints back", async () => {
    const agent = await dialer()(ADDRESS, new AbortController().signal)
    const [program] = sandboxd.programs
    const request: AnyMessage = {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: 2 },
    }
    const reply: AnyMessage = {
      jsonrpc: "2.0",
      id: 1,
      result: { protocolVersion: 2 },
    }

    await agent.stream.writable.getWriter().write(request)
    expect(program.stdin).toBe(`${JSON.stringify(request)}\n`)

    program.print(`${JSON.stringify(reply)}\n`)
    const { value } = await agent.stream.readable.getReader().read()
    expect(value).toEqual(reply)
  })

  it("carries a message larger than one gRPC call takes", async () => {
    const agent = await dialer()(ADDRESS, new AbortController().signal)
    const request: AnyMessage = {
      jsonrpc: "2.0",
      id: 1,
      method: "session/prompt",
      params: { data: "A".repeat(5 * 1024 * 1024) },
    }

    await agent.stream.writable.getWriter().write(request)

    expect(sandboxd.programs[0]!.stdin === `${JSON.stringify(request)}\n`).toBe(
      true
    )
  })

  it("sends SIGTERM on close and settles closed", async () => {
    const agent = await dialer()(ADDRESS, new AbortController().signal)
    const [program] = sandboxd.programs

    await agent.close()

    expect(program.signals).toEqual(["SIGNAL_SIGTERM"])
    await expect(agent.closed).resolves.toBeUndefined()
  })

  it("settles closed when sandboxd ends the call", async () => {
    const agent = await dialer()(ADDRESS, new AbortController().signal)
    const [program] = sandboxd.programs

    program.exit(0)

    await expect(agent.closed).resolves.toBeUndefined()
    expect(await agent.stream.readable.getReader().read()).toMatchObject({
      done: true,
    })
  })
})

describe("createSandboxdFiles", () => {
  it("puts each file new under its path, with the token, and fails on one sandboxd refuses", async () => {
    const puts: {
      path: string
      token?: string
      create?: string
      body: string
    }[] = []
    const server = createServer((request, response) => {
      let body = ""
      request.on("data", (chunk: Buffer) => (body += chunk.toString()))
      request.on("end", () => {
        puts.push({
          path: request.url ?? "",
          ...(request.headers.authorization && {
            token: request.headers.authorization,
          }),
          ...(request.headers["if-none-match"] && {
            create: request.headers["if-none-match"] as string,
          }),
          body,
        })
        response.writeHead(request.url?.endsWith("taken.md") ? 412 : 204)
        response.end()
      })
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const { port } = server.address() as AddressInfo
    const files = createSandboxdFiles({ port, token: async () => TOKEN })
    try {
      await files.write("127.0.0.1", [
        { path: "CLAUDE.md", content: "Answer briefly." },
        { path: ".claude/skills/my skill/SKILL.md", content: "# Skill" },
      ])
      await expect(
        files.write("127.0.0.1", [{ path: "taken.md", content: "" }])
      ).rejects.toThrow("412")
      expect(puts).toEqual([
        {
          path: "/v1/files/CLAUDE.md",
          token: `Bearer ${TOKEN}`,
          create: "*",
          body: "Answer briefly.",
        },
        {
          path: "/v1/files/.claude/skills/my%20skill/SKILL.md",
          token: `Bearer ${TOKEN}`,
          create: "*",
          body: "# Skill",
        },
        {
          path: "/v1/files/taken.md",
          token: `Bearer ${TOKEN}`,
          create: "*",
          body: "",
        },
      ])
    } finally {
      server.close()
    }
  })
})
