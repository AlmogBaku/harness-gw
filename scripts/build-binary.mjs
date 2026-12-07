/**
 * Compiles the gateway into one executable that needs neither Bun nor
 * `node_modules` on the machine that runs it:
 *
 *   bun scripts/build-binary.mjs --outfile <path> [--entry <file>]
 *     [--licenses <file>]
 *
 * `--entry` is the program to compile, `src/cli.ts` by default; CI compiles a
 * probe of the Tailscale worker the same way. `--licenses` writes the licence
 * of every package the executable holds, which those licences ask of whoever
 * hands the executable on.
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"

const root = resolve(import.meta.dir, "..")
const { values } = parseArgs({
  options: {
    outfile: { type: "string" },
    entry: { type: "string", default: "src/cli.ts" },
    licenses: { type: "string" },
  },
})
if (!values.outfile) {
  console.error(
    "usage: bun scripts/build-binary.mjs --outfile <path> [--entry <file>] [--licenses <file>]"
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
  metafile: true,
  plugins: [openclawWs],
  compile: { outfile: resolve(values.outfile) },
})
for (const log of result.logs) console.error(log)
if (!result.success) process.exit(1)

/** A package's folder, from the path of a file the executable took from it. */
const PACKAGE = /^(.*\/node_modules\/(?:@[^/]+\/)?[^/]+)\//
const LICENSE_FILE = /^(licen[cs]e|copying|notice)/i

/**
 * The name, version and licence files of every package the executable took
 * a file from. A package that ships no licence file is listed by the licence
 * its package.json names; one that names none stops the build.
 */
function licenses(inputs) {
  const folders = new Set()
  for (const input of inputs) {
    const folder = PACKAGE.exec(resolve(root, input))?.[1]
    if (folder) folders.add(folder)
  }
  return [...folders]
    .map((folder) => {
      const { name, version, license } = JSON.parse(
        readFileSync(join(folder, "package.json"), "utf8")
      )
      const files = readdirSync(folder).filter((file) =>
        LICENSE_FILE.test(file)
      )
      if (files.length === 0 && !license)
        throw new Error(`${name}@${version} names no licence`)
      const texts =
        files.length === 0
          ? ["(The package ships no licence file.)"]
          : files.map((file) => readFileSync(join(folder, file), "utf8").trim())
      return `${name}@${version} (${license})\n\n${texts.join("\n\n")}`
    })
    .sort()
    .join(`\n\n${"-".repeat(72)}\n\n`)
}

if (values.licenses) {
  if (!result.metafile) throw new Error("the build listed no inputs")
  writeFileSync(
    resolve(values.licenses),
    `${licenses(Object.keys(result.metafile.inputs))}\n`
  )
}
