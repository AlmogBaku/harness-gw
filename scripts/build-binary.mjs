/**
 * Compiles the gateway into one executable that needs neither Bun nor
 * `node_modules` on the machine that runs it:
 *
 *   bun scripts/build-binary.mjs --outfile <path> [--entry <file>]
 *
 * `--entry` is the program to compile, `src/cli.ts` by default; CI compiles a
 * probe of the Tailscale worker the same way.
 */
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"

const root = resolve(import.meta.dir, "..")
const { values } = parseArgs({
  options: {
    outfile: { type: "string" },
    entry: { type: "string", default: "src/cli.ts" },
  },
})
if (!values.outfile) {
  console.error(
    "usage: bun scripts/build-binary.mjs --outfile <path> [--entry <file>]"
  )
  process.exit(2)
}

/**
 * The OpenClaw client finds `ws` on disk as it loads, to reach the files
 * under `ws/lib` that the package does not export, and an executable has no
 * `node_modules` to look in. These lines become imports the bundler follows.
 * The client is pinned to one version, and a version that loads `ws` another
 * way stops the build here.
 */
const WS_LOADER =
  /const require = createRequire\(import\.meta\.url\);\nconst wsPackageRoot = [^\n]+\nconst WebSocket = [^\n]+\nrequire\([^\n]+\nrequire\([^\n]+\n/
const wsFile = (name) => JSON.stringify(join(root, "node_modules/ws/lib", name))
const openclawWs = {
  name: "openclaw-ws",
  setup(build) {
    build.onLoad(
      { filter: /@openclaw\/gateway-client\/dist\/index\.mjs$/ },
      async ({ path }) => {
        const source = await Bun.file(path).text()
        if (!WS_LOADER.test(source))
          throw new Error(
            `${path} no longer loads ws the way this build rewrites`
          )
        return {
          loader: "js",
          contents:
            `import __ws from ${wsFile("websocket.js")};\n` +
            `import ${wsFile("websocket-server.js")};\n` +
            `import ${wsFile("stream.js")};\n` +
            source.replace(WS_LOADER, "const WebSocket = __ws;\n"),
        }
      }
    )
  },
}

const result = await Bun.build({
  // The Tailscale worker and the library it loads are started by path
  // (src/tailscale/worker-library.ts), so each is an entry of its own, and
  // `root` fixes the path each has inside the executable.
  entrypoints: [
    values.entry,
    "src/tailscale/library-worker.ts",
    "src/tailscale/library.ts",
  ].map((file) => resolve(root, file)),
  root,
  define: { HGW_COMPILED: "true" },
  plugins: [openclawWs],
  compile: { outfile: resolve(values.outfile) },
})
for (const log of result.logs) console.error(log)
if (!result.success) process.exit(1)
