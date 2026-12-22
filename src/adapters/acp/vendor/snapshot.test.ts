// @vitest-environment node
// Snapshot integrity test for the vendored sandboxd proto.
//
// The constant below is the SHA-256 hash of
// packages/sandboxd/spec/process/v1/process.proto at kubernetes-sigs/agent-sandbox
// tag v1.0.15. If it fails, the vendored file was modified. To update after an
// intentional upstream sync, follow the recipe in UPSTREAM.md: re-fetch the
// file, regenerate process.json, then update the hash here and there.
//
// DO NOT edit the hash constant here without re-fetching the upstream source.
//
// process.json is the proto as protobufjs JSON, which the dialer loads so that
// no runtime has a file to read; the second test holds it to the proto.

import * as protoLoader from "@grpc/proto-loader"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import descriptor from "./process.json"

const DIR = import.meta.dirname

const UPSTREAM_HASHES: Record<string, string> = {
  "process.proto":
    "1d27cde050a024d250456abb8d71857a1f6debfa5f6667fb7fcf1a91678cd680",
}

function sha256(filePath: string): string {
  const content = readFileSync(filePath)
  return createHash("sha256").update(content).digest("hex")
}

/**
 * A package definition without its functions and serialized file
 * descriptors, which differ only in the file name each type came from.
 */
function shape(definition: protoLoader.PackageDefinition): unknown {
  return JSON.parse(
    JSON.stringify(definition, (key, value: unknown) =>
      key === "fileDescriptorProtos" ? undefined : value
    )
  )
}

describe("vendored upstream file integrity", () => {
  for (const [filename, expectedHash] of Object.entries(UPSTREAM_HASHES)) {
    it(`${filename} matches upstream blob hash`, () => {
      const actual = sha256(join(DIR, filename))
      expect(actual).toBe(expectedHash)
    })
  }

  it("process.json describes the same service as process.proto", () => {
    const options = { keepCase: true }
    const generated = protoLoader.fromJSON(
      descriptor as Parameters<typeof protoLoader.fromJSON>[0],
      options
    )
    const vendored = protoLoader.loadSync(join(DIR, "process.proto"), options)

    expect(Object.keys(generated)).toContain("process.v1.ProcessService")
    expect(shape(generated)).toEqual(shape(vendored))
  })
})
