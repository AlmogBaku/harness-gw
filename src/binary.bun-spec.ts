/**
 * The gateway as one executable (scripts/build-binary.mjs), run as a real
 * process. Runs under `bun test` because only Bun compiles one.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

const REPOSITORY_ROOT = join(import.meta.dir, "..")
/** The folder a built `libtailscale.so` is in; CI names the image's. */
const LIBTAILSCALE_DIR = process.env.HGW_LIBTAILSCALE_DIR

let dir: string

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "harness-gw-binary-"))
})
afterAll(() => rm(dir, { recursive: true, force: true }))

function build(outfile: string, entry?: string) {
  const built = Bun.spawnSync({
    cmd: [
      process.execPath,
      "scripts/build-binary.mjs",
      "--outfile",
      outfile,
      ...(entry ? ["--entry", entry] : []),
    ],
    cwd: REPOSITORY_ROOT,
    stderr: "pipe",
  })
  expect(built.stderr.toString()).toBe("")
  expect(built.exitCode).toBe(0)
}

describe("the gateway executable", () => {
  it("checks a configuration with no Bun or node_modules beside it", async () => {
    const binary = join(dir, "harness-gw")
    build(binary)
    const token = join(dir, "token")
    await writeFile(token, "token\n", { mode: 0o600 })
    const config = join(dir, "config.yaml")
    await writeFile(
      config,
      `version: 1
deploymentId: binary-spec
listen: { host: 127.0.0.1, port: 4100 }
publicOrigin: http://127.0.0.1:3000
runtime:
  id: hermes-default
  kind: hermes
  baseUrl: http://127.0.0.1:9
  tokenFile: ${token}
  sessionIdleMs: 300000
`,
      { mode: 0o600 }
    )

    const checked = Bun.spawnSync({
      cmd: [binary, "config", "check", "--config", config],
      cwd: dir,
      env: {},
      stderr: "pipe",
    })

    expect(checked.stderr.toString()).toBe("")
    expect(checked.stdout.toString()).toContain("configuration is valid")
    expect(checked.exitCode).toBe(0)
  }, 60_000)

  it.skipIf(!LIBTAILSCALE_DIR)(
    "loads libtailscale from beside itself, on the worker thread",
    async () => {
      const probe = join(dir, "probe", "tailscale-worker-probe")
      build(probe, "test/support/tailscale-worker-probe.ts")
      await copyFile(
        join(LIBTAILSCALE_DIR!, "libtailscale.so"),
        join(dir, "probe", "libtailscale.so")
      )

      // From another folder, and with no library path, so only the
      // executable's own folder can supply the library.
      const probed = Bun.spawnSync({
        cmd: [probe, join(dir, "state")],
        cwd: tmpdir(),
        env: {},
        stderr: "pipe",
      })

      expect(probed.stderr.toString()).toBe("")
      expect(probed.stdout.toString()).toBe("ok\n")
      expect(probed.exitCode).toBe(0)
    },
    60_000
  )
})
