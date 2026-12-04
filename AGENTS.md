# harness-gw agent guide

## Commits and releases

release-please reads the commit messages on `main` to choose the next version,
so every commit is a [Conventional Commit](https://www.conventionalcommits.org/):
`type(scope): summary`, with `feat`, `fix`, `perf`, `refactor`, `docs`,
`test`, `style`, `build`, `ci`, `chore` or `revert` as the type. `bun install` points
git at `.githooks`, whose `commit-msg` hook runs commitlint; CI runs the same
check over every commit a pull request adds. The format is checked; what a
message claims is not, so choose its type by the rule below.

The version's major is a promise about the wire (`docs/protocol.md`, Version):
a client connects only to a gateway of its own major.

- **Major:** a change a client built on the previous release cannot use: a
  changed or removed ACP method, `_hgw/*` method, `_meta.hgw` field or event,
  or any breaking change to `@harness-gw/sdk`'s exports. Mark it with `!`
  after the type and a `BREAKING CHANGE:` footer saying what a client must do,
  for example `feat(protocol)!: rename session/focus`. Use `!` for nothing
  else: a change to the gateway's configuration, CLI, routes or a native
  adapter that leaves the wire alone is not a major, however large.
- **Minor (`feat`):** something a client may use and an older client may
  ignore. A client uses a new method or field only when the gateway lists it
  in `_meta.hgw.extensions`.
- **Patch (`fix`, `perf`):** nothing on the wire changes.
- Other types release nothing on their own.

Never edit `package.json`'s `version`, `.release-please-manifest.json` or
`CHANGELOG.md` by hand, and never push a `v*` tag yourself: merging the release
pull request does both. Releases, deploys and merges belong to the
maintainers.
