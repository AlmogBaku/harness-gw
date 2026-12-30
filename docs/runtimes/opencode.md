# Run the gateway with OpenCode

The gateway attaches to one separately operated OpenCode server, keeps its
Basic-auth credentials private, and scopes every Session operation to the
configured absolute OpenCode directory. It is not a client-direct OpenCode
integration. aos-ui is the first-class client.

## Prerequisites

- Bun and an OpenCode installation authenticated with the model providers you intend to use
- An absolute external worktree for OpenCode to operate in
- Private, owner-only files for the OpenCode server password and the gateway signing keys

The worktree is native runtime state. Do not point OpenCode at the harness-gw
checkout unless that is deliberately the Agent's working directory. The gateway
neither installs OpenCode nor owns its provider credentials.

## Attach a locally operated server

Start OpenCode independently, with server authentication enabled, then create a
private gateway configuration from `examples/config.opencode.example.yaml`. Set
its `runtime.baseUrl` to the server address reachable by the gateway,
`runtime.directory` to the exact absolute worktree, `runtime.username` to the
OpenCode server username, and `runtime.passwordFile` to the matching private
password file.

```bash
# Terminal 1: OpenCode owns this process and its provider credentials.
cd /absolute/path/to/external-worktree
OPENCODE_SERVER_USERNAME=aos-ui \
OPENCODE_SERVER_PASSWORD='replace-with-a-private-secret' \
  opencode serve --hostname 127.0.0.1 --port 4096

# Terminal 2: the client talks only to this gateway.
bun run serve --config /absolute/private/path/config.opencode.yaml
```

Connect aos-ui (or any ACP v2 client) to the gateway's configured `publicOrigin`.

Never put the server password, provider credentials, directory, or native URL in
a client-facing URL or configuration.

## Native model configuration and AOS UI tools

The installation prompt in aos-ui (`shared/install/PROMPT.md`) lets an agent
perform the steps below; its OpenCode reference holds the exact commands. The
manual steps follow.

OpenCode owns provider/model configuration and credentials. AOS reads the
native model catalog and can select a model for a resumed Session, but does
not choose a default model. Reasoning-effort selection is unavailable because
OpenCode reports no reasoning ladder.

Register the aos-ui tools MCP server as a remote entry in the OpenCode `mcp`
config. Run it first (see aos-ui for the `tools-mcp:serve` script and port
details), then add the entry:

```json
{
  "mcp": {
    "aos-ui": {
      "type": "remote",
      "url": "http://127.0.0.1:4110/mcp",
      "enabled": true
    }
  }
}
```

OpenCode's v2 session engine, which AOS drives, does not expose MCP tools at the
pinned `1.19.0`. The `aos-ui` tools are therefore registered but not callable
through AOS on OpenCode until upstream exposes MCP tools to that engine. When
they are, the gateway canonicalizes their names like any other harness. Charts,
maps, and stats are [MCP App](#mcp-apps) views the gateway reads from the
registered URL itself, so that URL must reach the server from the gateway as
well as from OpenCode, and each view receives a text-only result.

The `aos-invite-link` skill can be placed at
`.opencode/skills/aos-invite-link/SKILL.md` in the worktree. An OpenCode Agent's
summary carries no `_meta`, and the gateway treats no Agent specially, so AOS
does not offer **New Agent** on OpenCode.

Set `AOS_GATEWAY_URL` for an Agent using `aos-invite-link` to the
configured operator gateway origin. The skill prefers the operator invitation
endpoint over the local CLI, so it needs network access but no signing key.

## MCP Apps

AOS renders an MCP server's App views as App cards ([MCP Apps](https://github.com/AlmogBaku/aos-ui/blob/main/docs/mcp-apps.md)).
Register the App server as a remote entry in the OpenCode `mcp` config; AOS
itself needs no entry:

```json
{
  "mcp": {
    "NAME": {
      "type": "remote",
      "url": "https://apps.example.test/mcp",
      "enabled": true
    }
  }
}
```

OpenCode keeps no App views, so the gateway reads the server list from
`GET /config` and connects to each view's server with its own MCP client:

- It reaches only enabled remote servers, and never sends them the `headers` or
  OAuth tokens OpenCode holds. A local server, or one that refuses the gateway
  without credentials, shows the tool call's textual details.
- For a server that needs headers, give the gateway its own copy under
  `mcpApps.fallback.servers.NAME.headers` in the gateway configuration
  (`src/config.ts`). Its URL must then be `https:` or loopback.
- When the gateway reaches a server at another address than OpenCode does, set
  `mcpApps.fallback.servers.NAME.url`; the gateway connects there instead.
- OpenCode stores only a tool's text output, so the view receives a text-only
  result; the tool is never called again to recover more.
- The tool shows as `mcp__NAME__TOOL`, matched against the configured server
  names even when a name contains `_`.
- A view's `ui/update-model-context` answers `unsupported`. The v2 prompt the
  gateway sends takes text, files and agents only, nothing the model reads but
  the transcript leaves out; only the older `POST /session/{id}/message` takes
  a `synthetic` text part.

MCP tools are not callable from the v2 session engine at the pinned `1.19.0`
(see above), so Apps appear once upstream exposes them. This fallback is
temporary and goes away once OpenCode serves MCP Apps itself.

## Folder

Each Agent's folder is the gateway's configured `runtime.directory`. AOS uses it
as the required `cwd` for `session/new` and `session/resume`.

## Artifacts

OpenCode 1.19.0 cannot call MCP tools, so `present_artifact` is not callable
and the App shows "Can't reach this file". `open` returns no file addresses.
There is no file read or call lookup on this runtime yet.

Images a prompt attached replay as Artifacts read back from the Session's
history (see Stored user images in `docs/protocol.md`), so the `artifacts`
capability reports available.

## Agent icons

OpenCode's Agent files stay operator-owned, so every `_hgw/agents/update`
call except a lone `position` (see [Agent order](#agent-order)) or a lone
`description` (see [Agent description](#agent-description)), `muted` included, answers ACP's `-32602` invalid params, which the SDK reads as
`AgentUpdateError` with the code `unsupported`, and `editable`,
`avatarEditable`, and `muteEditable` are `false` for every Agent.

An operator may hand-write an `avatar: ring/blue` key in the Agent file's
frontmatter. The gateway reads it from `request.body.avatar` and treats it as
the Agent's icon. Be aware of two effects:

- OpenCode forwards `request.body` to the model provider on every request, so
  the `avatar` key travels to the LLM API.
- An unknown frontmatter key causes OpenCode to load that Agent file with its
  legacy parser, which may change other frontmatter handling.

Agents without a stored icon receive a generated icon derived from their
position in the id-sorted roster. If the roster changes, the icon assignments
can shift. A stable icon requires writing the frontmatter key.

Session `createdAt` comes from `time.created`.

A follow-up ticket (ALM-16) will adopt `experimental.fs.write` once a released
OpenCode ships it, enabling the gateway to store icons without frontmatter.

## Agent order

The operator's order is stored as `agent.<id>.position`, a non-negative
integer, in OpenCode's global config, written with `PATCH /global/config`;
`positionEditable` is `true` for every Agent. The instance route,
`PATCH /config`, writes `<directory>/config.json`, which OpenCode 1.19.0 never
loads, so the global config is the only config route that keeps the key.
OpenCode merges the key into the global config file it already uses
(`opencode.jsonc`, `opencode.json`, or `config.json` under its config
directory), keeping every other key. Be aware of these effects:

- The key sits in OpenCode's machine-wide config, so it applies to an Agent
  of that name in every project the OpenCode server opens.
- OpenCode treats an Agent key it does not know as a model option, so
  `position` is sent to the model provider with every request the Agent
  makes, as a hand-written `avatar` is. A provider that rejects unknown
  request fields may then refuse the Agent's requests.
- OpenCode reloads its instances after a global config change, as it does for
  any config write.
- The native write has no compare-and-set: the gateway checks the observed
  revision against a read just before the write, and the last writer wins.

A `position` write travels alone: a patch that also carries anything else is
refused whole. The catalog reads the position back from `request.body.position`
of the native Agent, where any value that is not a non-negative integer reads
as none, and the update fails unless the re-read catalog shows the new
position.

## Agent description

An Agent's description is OpenCode's own `description` Agent key. A
`description` write stores `agent.<id>.description` in the same global config
a position goes to (see [Agent order](#agent-order)); unlike `position` it is
a key OpenCode knows, so it is not sent to the model provider. An empty
description stores an empty one, which reads as none. OpenCode's project
config and the Agent's own file win over the global config, so for an Agent
whose description is set there, the write lands but the catalog still shows
the project's, and the update fails unconfirmed. `descriptionEditable` is
`true` for every Agent.

An OpenCode Agent has no name apart from its id, so `displayNameEditable` is
`false` and a `displayName` write is refused.

## Agent archive

OpenCode's own `disable` Agent key is the archive. `archived: true` stores
`agent.<id>.disable: true` in the same global config a position goes to (see
[Agent order](#agent-order)), and `archived: false` stores `false`. OpenCode
deletes nothing: it drops a disabled Agent from its Agent list and no longer
runs it, and the Agent's Sessions stay listed and readable.

Because OpenCode no longer lists a disabled Agent, the catalog also reads
OpenCode's resolved config (`GET /config`) and lists every Agent it disables
as an archived entry: named by its id, with the config's description and
`hidden`, `selectable: false`, and no write but `archived: false`. Only those
keys of the config are read; the rest, which may hold provider credentials,
is never kept or logged. The update fails unless the re-read catalog shows
the Agent archived, or listed again. OpenCode's project config and the
Agent's own file win over the global config, so an Agent they disable is
listed archived but cannot be unarchived from here: the write lands and the
update fails unconfirmed. `archiveEditable` is `true` for every Agent when
the client can both read and write the config.

## Messages sent during a turn

A message sent while the Agent works goes straight to OpenCode, which stores it
at once and inserts it before the running work's next model response (its
default `steer` delivery). The turn that takes it in goes on, and the prompt is
answered at that moment. The gateway keeps nothing of its own: it reads the
waiting list from OpenCode's Session log, as the prompts admitted and not yet
inserted, so the list holds every client's messages and survives a gateway or
OpenCode restart.

OpenCode 1.19 has no call that takes a waiting message back or changes it:

- **Stop cannot cancel a waiting message.** It interrupts the running work. What
  waited stays listed, and OpenCode inserts it before the next message anyone
  sends.
- No row of the list offers Remove or Steer.
- A message leaves the list without being answered only when another client
  reverts the Session to an earlier message, or deletes it.

Message ids start with `msg_`, the only form OpenCode's prompt route accepts.
OpenCode orders messages by its own log and never by id. A row stored under an
id of another form still reads.

## Capability limits

- OpenCode lists a Session from its create. One the gateway created and nobody prompted is left out of every list, and once nothing holds it (at once after `session/close`, else after 300 s) the gateway deletes it, after OpenCode's own reads show no message and no running turn; see `docs/protocol.md`, Session lifecycle methods. The adapter reads a Session's models only once its native row names a model. OpenCode names one only when a model is set on the Session, never from a prompt, and OpenCode 1.19 has no route that reports the model a Session without one will run (it resolves the configured `model`, else the newest supported one, privately). So a Session nobody set a model on has no `configOptions`, in its `session/new` answer or later, and no model picker. OpenCode's unreleased `GET /api/model/default` would let the adapter report it.
- AOS reads the native Agent catalog, archives Agents through OpenCode's `disable` (see [Agent archive](#agent-archive)), creates, renames, pins, archives, and deletes Sessions, and projects Session Todos, but Agent visibility, Agent icon writes, Activity, and context accounting are unavailable when OpenCode has no exact matching operation. Voice becomes available when the gateway `voice` block is configured; see [Use voice](https://github.com/AlmogBaku/aos-ui/blob/main/docs/chat-voice.md).
- Runs support streaming, reconnect, Stop, attachments, questions, and permissions. Edit/regenerate is unavailable, and so is steering on request (see [Messages sent during a turn](#messages-sent-during-a-turn)).
- OpenCode bounds no question or answer, so an answer is sent as written: any typed text where the question takes it, and every choice of a multi-select beside typed text, with an empty value dropped and a value given twice sent once. Question, header, and option text is read up to 512 KiB a field; the question card shows a header's first 256 characters.
- A compaction OpenCode runs during a turn shows again, with its summary, when the Session is reloaded. One still open when its turn ends closes as cancelled.
- Sessions cannot be forked. A child Session OpenCode's `task` tool makes outside the gateway stays out of every list and search, and naming it by id answers not found.
- The adapter follows no work past its turn: a shell the operator runs is a terminal that ends with its call, and no child Session is followed, so every `state_update` carries `background: []`. Listing a process OpenCode left running past its call would need OpenCode to report that process's output and its exit on the Session's event stream, naming the process, and to stop one on request.
- An invitation can resolve only an existing OpenCode Session titled `aos-invite:<ref>`. OpenCode cannot create that reserved Session safely because its pinned API has no title-bearing creation and a separate rename is not atomic; a new invitation therefore cannot create a Session on first Send.
- AOS never restarts OpenCode automatically. Restart it under operator control after changing its configuration, once active work has finished.

## Verify

```bash
bunx vitest run src/adapters/opencode
```

Native live acceptance has not been run. It requires approved disposable Agents and real model credentials; mocked tests do not prove a live OpenCode journey.

For connection problems, see [Troubleshooting](https://github.com/AlmogBaku/aos-ui/blob/main/docs/troubleshooting.md).
