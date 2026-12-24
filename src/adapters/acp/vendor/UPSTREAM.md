# Vendored upstream — agent-sandbox sandboxd process service

## License

`process.proto` is licensed under the Apache License, Version 2.0, Copyright
2026 The Kubernetes Authors. The file keeps its upstream license header. The
upstream repository ships no `NOTICE` file. The license text is this
repository's own [`LICENSE`](../../../../LICENSE), which is the same license.

## Pin

Repository: `kubernetes-sigs/agent-sandbox`
Tag: `v1.0.15`

## Files (byte-identical to upstream)

The file below is a byte-identical copy of the upstream source at the pinned
tag. The sha256 column is the SHA-256 hash of the file content. The git-blob
column is the GitHub blob object hash.

| Vendor file     | Upstream path                                     | sha256                                                             | git-blob                                   |
| --------------- | ------------------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------ |
| `process.proto` | `packages/sandboxd/spec/process/v1/process.proto` | `1d27cde050a024d250456abb8d71857a1f6debfa5f6667fb7fcf1a91678cd680` | `f1bb18c2532f7575ef9abde0907bff978ad0b33d` |

`process.json` and `snapshot.test.ts` are AOS-authored files and are not
listed here.

## Generated descriptor rationale

`process.json` is `process.proto` as protobufjs JSON, with the well-known
types it imports (`google.protobuf.Duration`, `google.protobuf.Empty`). The
dialer (`../sandboxd.ts`) loads it with `@grpc/proto-loader`'s `fromJSON`
instead of reading the `.proto` at run time, because the gateway runs three
ways and only a module import works in all of them:

1. Vitest transforms every import as JavaScript, so a `.proto` imported with
   `with { type: "text" }` or `{ type: "file" }` fails to parse.
2. The compiled executable (`scripts/build-binary.mjs`) holds only what its
   imports reach, so a `.proto` read from disk by path is not there.
3. `bun run src/cli.ts` would accept either, but the other two would not.

A JSON import bundles in all three. `snapshot.test.ts` holds `process.json` to
`process.proto`: it loads both through `@grpc/proto-loader` and compares every
message, enum and service they define.

## Sync recipe

To update to a new upstream pin:

1. Fetch the upstream file verbatim:

   ```sh
   NEW_PIN=<new release tag, for example v1.0.16>
   DEST=src/adapters/acp/vendor

   gh api "repos/kubernetes-sigs/agent-sandbox/contents/packages/sandboxd/spec/process/v1/process.proto?ref=${NEW_PIN}" \
     --jq '.content' | base64 -d > "${DEST}/process.proto"
   ```

   If the new file imports a proto other than a `google/protobuf` well-known
   type, vendor that file beside it and list it in the table.

2. Regenerate `process.json` from the repository root, with the protobufjs
   that `@grpc/proto-loader` loads at run time:

   ```sh
   bun -e '
   import protobuf from "protobufjs"
   const dir = "src/adapters/acp/vendor"
   const root = new protobuf.Root().loadSync(`${dir}/process.proto`, { keepCase: true })
   await Bun.write(`${dir}/process.json`, `${JSON.stringify(root.toJSON(), null, 2)}\n`)
   '
   ```

3. Run the snapshot test to confirm the byte-identical copy and the generated
   descriptor, then the dialer test, which runs a fake sandboxd loaded from
   `process.proto` against the dialer loaded from `process.json`:

   ```sh
   bunx vitest run src/adapters/acp
   ```

   If the hash changed, update the constant in `snapshot.test.ts` and the
   table in this file with the new sha256 value and the new git-blob hash
   (from `gh api ... --jq '.sha'`).

4. Review `../sandboxd.ts` against the new file: it calls `Start`,
   `WriteStdin` and `SendSignal`, and reads the `init`, `stdout` and `exit`
   events of `StartResponse`.

5. Update the tag in this file and in the comment at the top of
   `snapshot.test.ts`.
