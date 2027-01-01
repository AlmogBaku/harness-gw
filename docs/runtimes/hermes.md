# Run the gateway with Hermes

The gateway connects to an independently operated Hermes gateway
(`hermes gateway run`) through its Webapp listener, which serves the HTTP and
WebSocket API. The gateway speaks only that Hermes gateway's session wire; the
standalone dashboard (`hermes dashboard`, `hermes serve`) is not supported, and
a listener that does not announce itself as the session authority in its first
`gateway.ready` frame is refused and the runtime reports itself unavailable.
Hermes owns profiles, Sessions, runs, tools, credentials, and durable history. Clients connect over ACP v2 WebSocket at `/api/v1/acp`. aos-ui is the
first-class client.

## Prerequisites

- A Hermes gateway reachable from harness-gw, with its Webapp listener enabled
  (`webapp.enabled`, `webapp.host`, `webapp.port`) and a non-loopback
  `webapp.public_url` (see [Sign-in](#sign-in))
- The Hermes server token, in a private, owner-readable file, and the same
  token provisioned to the Hermes gateway as `HERMES_DASHBOARD_SESSION_TOKEN`
- Bun

The adapter and its test fake follow the gateway of Hermes v0.23.6.

## Start Hermes independently

Install and configure Hermes outside the harness-gw checkout. Enable the
Webapp listener in Hermes' configuration, then start its gateway:

```yaml
webapp:
  enabled: true
  host: 127.0.0.1
  port: 9119
  public_url: https://hermes.example.test
```

```bash
hermes gateway run
```

Set `runtime.baseUrl` to an address that reaches the Webapp listener under a
`Host` Hermes accepts. Bound to loopback as above, Hermes accepts only a
loopback host or the `webapp.public_url` host and refuses every other one,
`host.docker.internal` included. A gateway on the host network uses
`http://127.0.0.1:9119`; a gateway in a container reaches Hermes by its public
URL, as the example gateway configuration does (`https://hermes.example.test`).
The listener stays on loopback, so something on the host must serve that URL:
in practice a reverse proxy on the trusted private network that forwards to
`127.0.0.1:9119` and keeps the `Host` header. The gateway dials the socket
with the token in its `?token=` query string, so that proxy must not log query
strings; host networking avoids the hop altogether.
Keep native profile state and credentials outside the gateway checkout.

Configure these in each profile that AOS serves:

- **The `acp` platform.** The gateway creates every new Session with source
  `acp`, so its guidance and its tool list come from the `acp` platform:
  `platform_hints.acp` for the AOS platform hint and `platform_toolsets.acp` for
  the tools. The list must include the `clarify` toolset; without it the Agent
  has no way to ask a question. An MCP server's name in the list makes the
  list an allowlist of MCP servers (`_merge_mcp_servers`, `tools/toolsets.py`),
  so a list that names any MCP server must name `aos-ui` too, or artifacts
  stop opening. An explicitly empty list gives the Agent no tools at all. The
  list replaces Hermes' default `acp` set rather than adding to it, so it names
  every toolset the Agent should keep: `skills` when the profile has skills,
  `todo` for Todos, and `delegation` for helpers.
  Settings under another platform name do not reach a new Session.
- **`terminal.cwd` is an absolute path.** The Hermes gateway answers
  `config.get project` with the configured value as written, where the
  standalone dashboard resolved it first. A relative value such as `.` therefore
  gives the Agent no folder, and AOS can neither list nor create its Sessions.
  An unset value answers `.` as well, so it is no alternative: every served
  profile sets one.
- **The `aos-ui` MCP server** is registered in the profile
  (`mcp_servers.aos-ui.url`; see [Register the AOS UI tools](#register-the-aos-ui-tools)).
  Without it the profile's Agent has no AOS tools and artifacts cannot open.
- **`sessions.auto_prune` and `sessions.auto_archive` stay off.** Hermes marks
  an idle `acp` Session ended, which happens whenever the gateway releases an
  idle Session. The Session stays listed and reopens on its next turn.

## Sign-in

The gateway dials `/api/ws` with the token as a `?token=` query parameter and
sends it in the `X-Hermes-Session-Token` header on REST calls. The Hermes
gateway accepts that token only when its sign-in gate is on. The gate needs a
non-loopback `webapp.public_url`; the listener itself stays bound to loopback
through `webapp.host`, so the gate does not make it reachable from elsewhere.
Hermes compares the token with `HERMES_DASHBOARD_SESSION_TOKEN`, which must be
provisioned to the Hermes gateway. Without the gate, or with another token,
Hermes refuses the socket (a close code 4401, or a rejection of the upgrade that
an authenticated REST read then shows is a refused token) and the gateway
reports that the runtime needs authentication. Do not expose a Hermes listener beyond a trusted
private network.

## Create private configuration

Copy the example outside the checkout:

```bash
cp examples/config.hermes.example.yaml /absolute/private/path/config.yaml
chmod 600 /absolute/private/path/config.yaml
```

The gateway accepts the file when it is owned by the user running it at mode
0600 or 0640, or owned by root at mode 0644; it refuses any group- or
world-writable mode.

Set these fields in the private copy:

- `listen` and `publicOrigin` for the trusted operator listener;
- `runtime.baseUrl` and `runtime.tokenFile` for the one selected Hermes runtime;
- optionally, a distinct `guest.listen`, `guest.publicOrigin`, and invitation
  signing key.

The operator listener has no application login. Anyone who can reach it can
operate every visible Agent and Session, so bind it to loopback or a trusted
private network. State-changing client requests must still use the exact
configured origin.

Secret files must be regular, non-symlinked, owner-only files. Generate each
32-byte base64url key with:

```bash
openssl rand -base64 32 | tr '+/' '-_' | tr -d '='
```

Write the Hermes token exactly as supplied by Hermes, with at most one trailing
newline. Never put it in an environment variable of harness-gw or a
client-facing URL. (The Hermes gateway reads its own copy from
`HERMES_DASHBOARD_SESSION_TOKEN`.)

## Run locally

```bash
bun run serve --config /absolute/private/path/config.yaml
```

The gateway listens on the `listen` address and port from the config.
Connect aos-ui (or any ACP v2 client) to the gateway's `publicOrigin`.

## Create a guest invitation

```bash
bun run gateway invite --config /absolute/private/path/config.yaml --agent default
```

The installed `aos-invite-link` skill uses `curl` against the operator gateway's
`/api/v1/guest-invitations` endpoint. Set `AOS_GATEWAY_URL` to a
reachable configured operator origin in the Hermes environment. This works
for native Hermes without exposing the invitation signing key.

The command prints a link, defaults to 72 hours, and generates a stable
conversation reference. Add `--ref`, `--instruction`, `--prefill`, `--title`,
`--message`, `--lang`, or `--expires-in` only when needed. Creating or opening
the link does not contact Hermes or create a Session; the first guest Send
atomically reuses or creates `aos-invite:<reference>`, as an `acp` Session. A
link made with `--instruction` sets its Session up once: the instruction is
sent to the Agent as a hidden setup message, and no guest message is sent
before the Agent has replied to it (see [Operational behavior](#operational-behavior)).

Before issuing a link, follow the [invited-chat guide](https://github.com/AlmogBaku/aos-ui/blob/main/docs/invite-chat.md) to
prepare a dedicated, narrowly skilled Hermes profile and restrict its native
tools, filesystem, network, credentials, and approval behavior for the guest
workflow.

Hermes owns native recovery policy, including auto-continue. The gateway
reattaches without submitting a new prompt. Disconnecting a client does not stop
work. After a terminal Session has no subscribers or pending interaction, the
gateway keeps it warm for five minutes and then releases only that Session's
viewer with `session.detach`. Nothing is deleted, and the shared Hermes socket
stays open.

## Register the AOS UI tools

The installation prompt in aos-ui (`shared/install/PROMPT.md`) lets an agent
perform the steps below; its Hermes reference holds the exact commands. The
manual steps follow.

aos-ui ships its own stateless MCP server with four tools: `render_chart`,
`render_map`, `render_stats`, and `present_artifact({path, title?, mimeType?})`,
where `path` is an absolute path. The first three are
[MCP Apps](https://github.com/AlmogBaku/aos-ui/blob/main/docs/mcp-apps.md) whose views draw the chart, map, or stats in the
message; `present_artifact` has an App view that shows the file; the gateway
reads it through Hermes. Each tool's description carries its usage guidance;
there is no AOS system prompt to install.

Run the tools MCP server on the Hermes host, bound to loopback (see aos-ui for
the `tools-mcp:serve` script and port details).

Register it in each profile that should use the tools. Hermes reads
`mcp_servers` from the profile's own `config.yaml`
(`~/.hermes/profiles/PROFILE/config.yaml`, or `~/.hermes/config.yaml` for the
default profile):

```yaml
mcp_servers:
  aos-ui:
    url: http://127.0.0.1:4110/mcp
```

`hermes -p PROFILE mcp add aos-ui --url http://127.0.0.1:4110/mcp` writes the
same entry interactively after probing the server; answer that it needs no
authentication. Check the connection with `hermes -p PROFILE mcp test aos-ui`.

The tools reach the model as `mcp__aos_ui__render_chart` and so on; the gateway
canonicalizes those names, so the client renders them as AOS tools. Hermes
keeps no App views, so the gateway reads the chart, map, and stats views from
the URL the profile registers ([MCP Apps](#mcp-apps)). A gateway running in a
separate process from Hermes must override that URL with its own address for the
server under `mcpApps.fallback.servers.aos-ui.url` in `src/config.ts`; the
example config sets `http://tools-mcp:4110/mcp` when running alongside a
separate tools-mcp process. The server loads on every platform the profile
serves, messaging channels such as Telegram included.

A running Hermes connects a newly added server within about a minute
and refreshes a Session's tool list between turns, so no restart is needed.
When `aos-ui` is the profile's first MCP server, run `/reload mcp now` in the
Session, or start a new Session, to pick the tools up.

### Skills

AOS UI's skills are plain Hermes skills: `shared/invite-link` (the
`aos-invite-link` skill) and `shared/agent-creator` (the `aos-agent-creator`
skill). Either copy a skill's directory into the profile's `skills/` directory,
or list a directory that holds them; Hermes finds every `SKILL.md` below each
listed directory:

```yaml
skills:
  external_dirs:
    - /absolute/path/to/aos-ui/shared
```

External directories are read-only and lose a name collision to the profile's
own skills. Hermes caches the skills index of a running process, so restart
the Hermes gateway after adding a skill.

## MCP Apps

Any MCP server whose tool declares an App view renders as an App card in AOS
([MCP Apps](https://github.com/AlmogBaku/aos-ui/blob/main/docs/mcp-apps.md)). Register the server in the profile like any other
MCP server; AOS itself needs no entry:

```bash
hermes -p PROFILE config set mcp_servers.NAME.url https://apps.example.test/mcp
hermes -p PROFILE mcp test NAME
```

A Hermes that hosts views itself (`mcp.app.view`, `mcp.app.read_resource`,
`mcp.app.call_tool` and `mcp.app.update_model_context`, from
NousResearch/hermes-agent#132426, unreleased) serves each view and its requests
over its own MCP connection, on the Session's live binding. The gateway asks it
first on every connection. Such a Hermes holds a call's view once it stores
the call's result, so the App card opens when the call completes, on any server
the call ran on. A view keeps the `_meta.ui.domain` it declares only when the
URL the gateway would dial its server at keys it (see
[Stable origins](../protocol.md#stable-origins)). A view's `ui/update-model-context` then reaches the model with
the Session's next user prompt, wrapped as the server's untrusted output and
out of the transcript.

An older Hermes answers those methods unknown (`-32601`), and the gateway reads
that connection's views itself. A view's `ui/update-model-context` then answers
`unsupported`: such a Hermes takes no prompt text its transcript leaves out. The
gateway lists the profile's servers through
`GET /api/mcp/servers?profile=PROFILE` and connects to their URLs with its own
MCP client:

- It reaches only enabled Streamable HTTP servers, and never sends them the
  credentials Hermes holds. A stdio server, or one that refuses the gateway
  without credentials, shows the tool call's textual details instead. A server
  can keep its key for the agent and still serve its views to the gateway.
- For a server that needs headers, give the gateway its own copy under
  `mcpApps.fallback.servers.NAME.headers` in the gateway configuration
  (`src/config.ts`). Its URL must then be `https:` or loopback.
- When the gateway reaches a server at another address than Hermes does, set
  `mcpApps.fallback.servers.NAME.url`; the gateway connects there instead of the
  URL the profile registers.
- The tool shows as `mcp__NAME__TOOL` with the server's original name, even
  where Hermes sanitizes or shortens it.
- The server list is cached for about 5 minutes; a tool from a server added
  since is picked up within 30 seconds.

This fallback is temporary and goes away once Hermes serves MCP Apps itself.

## Sessions and Artifacts

Sessions the gateway creates carry `source: "acp"`. An Artifact is published
by an assistant `MEDIA:/absolute/path` line, Hermes's own delivery convention.
A tool's result is never one, even when it names a file: the `MEDIA:` path a
`text_to_speech` result carries shows only once the Agent delivers it.
The gateway removes each `MEDIA:` line from the prose, validates the path, and
reads the bytes through `GET /api/fs/read-data-url`. A path that is relative,
traverses, or names a credential file such as `.env` or `auth.json` is refused.

Set `runtime.mediaArtifacts: false` to turn this off. A `MEDIA:` line then
stays in the message text as written, so every reader of the Session, guests
included, sees the file's native path. Images attached to a user message stay Artifacts either way,
because they belong to the gateway's own attachment flow rather than to Hermes's
delivery convention.

### MCP App file reads

To read a file named by a `present_artifact` call's App view, the gateway
first lists the file's folder with
`GET /api/files?path=<folder>&profile=<profile>&session_id=<sessionId>`. The
listing entry's `path` is the real path — every link followed — and that is the
path the gateway's folder rules (`src/config.ts`) judge. A listing that answers
400 is a link loop or a non-folder path (`listing_invalid`); 403 means the
folder is outside a locked root or Hermes may not read it (`listing_refused`);
404 is a missing folder (`listing_missing`); 500 is a broken link
(`listing_failed`). If the real path cannot be determined because the file is
not listed, the gateway logs `hermes.file.real_path_unknown` with reason
`not_listed`. A broken or looping link anywhere in the folder makes the whole
listing fail, blocking every file in it. A folder outside a locked Hermes root
cannot be served. On Python 3.13+ a link loop answers 500 instead of 400.

Once the real path passes, the gateway streams bytes with
`GET /api/fs/download?path=<realPath>&profile=<profile>&session_id=<sessionId>`.

To look up the call's input when the App opens, the gateway pages the stored raw
rows with `GET /api/sessions/:id/messages`. Hermes stores a call's row before
the tool runs, so a call whose turn is still live is found.

## Agent metadata

The catalog passes each profile's `ui_meta.aos` namespace, as stored, as the
Agent summary's `_meta.aos`; a profile with no such namespace, or an empty one,
carries no `_meta`. The copy is whole and unread: a client reads its own keys
there, such as the `role: creator` marker AOS UI looks for, and the profile's
visibility, editability, and pushes follow the same rules as every other
profile's. Separately, the gateway reads the namespace's `avatar`, `muted`,
and `position` for the summary's own fields (below).

Every key in `ui_meta.aos` reaches the operator's browser, so it must never hold
a path, a token, or any other private value.

## Agent icons, mute, and position

Each Agent's icon is an opaque `silhouette/tone` token stored in
`ui_meta.aos.avatar` of the profile. A stored value that does not match
`/^[a-z0-9-]{1,32}\/[a-z0-9-]{1,32}$/` reads as no icon. A muted Agent has
`ui_meta.aos.muted: true`, which the catalog reports as `summary.muted: true`;
any other value reads as not muted. The operator's order is
`ui_meta.aos.position`, a non-negative integer the catalog reports as
`position` on the entry and its summary; any other value reads as no position.
It sits in the AOS namespace rather than beside `hidden` in `hermes-bots`,
whose keys belong to the Hermes desktop's Bot Mode, which keeps no order of its
own.

The Agent revision used for the compare-and-set is composite:
`hermes-bots:N,aos:M`, where `N` and `M` are the per-namespace CAS counters
that `profiles.list` returns in `ui_meta_revisions`.

`_hgw/agents/update` writes the avatar, the mute, the position, and visibility
with one
`profiles.configure` call. That call sends only the `ui_meta` namespaces the
patch touches, each paired with its current `ui_meta_expected_revisions` entry.
The `aos` namespace is written whole from the stored keys, so every other key
in it survives and a patch carrying an avatar, a mute, and a position writes
all three. A reorder is one update per Agent that moves, each against that
Agent's own revision.
Passing `null` for the avatar removes that key, and `muted: false` removes
`muted`. The update re-lists the profiles and fails unless they show every field
it wrote.

`avatarEditable`, `muteEditable`, and `positionEditable` equal `editable` for
every profile.

Session `createdAt` comes from the Session row's `started_at` (epoch seconds).

The first time the workspace opens after the gateway is upgraded, it saves an
icon for every visible, editable Agent: one `ui_meta.aos.avatar` key per
profile, written through the same compare-and-set `profiles.configure` call
visibility uses.

## Agent description and display name

`_hgw/agents/update` with `description` writes the profile's own
`description` (in its `profile.yaml`) with one `profiles.configure` call
carrying `{ name, description }`; Hermes also marks the description as no
longer auto-written. An empty description stores an empty one, which the
catalog reads as none. Hermes applies the description apart from `ui_meta`
and keeps no compare-and-set for it, so the write travels alone, the gateway
checks the observed Agent revision against the row it reads just before, and
the last writer wins. The update fails unless Hermes reports
`applied.description: true` and the re-listed profile shows the description.
`descriptionEditable` is `true` for every profile.

The catalog's name is the profile's Bot Mode title,
`ui_meta['hermes-bots'].title`, when it is one line of at most 256
characters; otherwise the profile's `display_name`; otherwise its id. The
Hermes desktop names a profile the same way and its Edit Profile dialog
writes that title, never the profile name, so the id never changes.
`_hgw/agents/update` with `displayName` writes it the same way: one
`profiles.configure` call carrying `{ name, ui_meta: { "hermes-bots": ... },
ui_meta_expected_revisions }`, the whole `hermes-bots` namespace with only
`title` replaced, compare-and-set on its revision as visibility is. The
update fails unless the re-listed profile shows the new name.
`displayNameEditable` follows `editable`, as visibility does: a profile whose
row carries no `hermes-bots` revision offers none.

## Agent archive

A Hermes profile has no archive. Bot Mode's `hidden` only takes a profile out
of the desktop's roster, and the desktop offers no archive beside it; Hermes
deletes a profile, never archives it. So `archiveEditable` is `false` and an
`archived` write is refused. Visibility stays the way to take a profile out of
the roster.

## Operational behavior

- Native profiles form the AOS Agent catalog and can expose Agent updates (visibility, avatar, mute, position, description, and display name).
- Sessions started outside AOS, such as from the Hermes CLI or TUI or a messaging platform, appear in AOS too. Cron, kanban and tool-spawned Sessions and delegated subagents never do, and neither do finite one-shot runs (`hermes chat --oneshot`, `-q`, `-z`) unless `runtime.listOneshotSessions` is on; a one-shot Session still opens by its id.
- Activity is workspace-wide: the feed covers every Session the connection may observe.
- ACP v2 starts or resumes a run and carries its server-to-client event stream.
  Stop (`session/cancel`) and steering (`_hgw/session/steer`) travel over the
  same ACP socket; neither creates another run.
- A Session is addressed by its stored id. Hermes gives each Session a
  revision, an execution generation, and, per attached socket, a subscription
  id; the gateway keeps them and presents them on writes. A new prompt is
  `prompt.submit` with a `submission_id`, answered with the `admission_id` the
  turn is followed by. Edit and Retry are `session.mutate` `rewind` followed by
  a plain send.
- A prompt sent while a turn runs is Hermes' own to hold: the gateway submits it
  at once, and Hermes runs it after the turn, joining the plain messages that
  wait together into one turn. The waiting list is the `pending` rows Hermes
  publishes, so it is the same for every client, survives a gateway restart, and
  includes what a Hermes client queued. A row offers a steer
  (`prompt.steer_queued`) where Hermes lists that control, and can be withdrawn
  (`prompt.cancel`) until its turn starts. Stop withdraws every waiting prompt
  and then the running one. Three limits are Hermes' own:
  - A withdrawal that reaches Hermes just as the message starts stops the turn
    it started.
  - The list carries a message's text, not its attachments.
  - Messages joined into one turn are stored as one message, so they show as
    one, under the first one's id.
- A slash command sent while a turn runs waits when it is a skill, which is a
  prompt. A built-in command is refused as busy: Hermes runs it at once, outside
  any turn, so there would be no turn to show its answer in.
- Stop cancels the turn's admission with `prompt.cancel` when the gateway knows
  it, so a Stop sent before the turn's first frame names no older execution, and
  sends `session.interrupt` with the execution generation the turn runs in
  otherwise. A stale generation is refused; the gateway then reads the Session's
  status and settles the turn as it shows. A Stop that arrives while the send is
  still in flight is remembered and applied to the turn it lands.
- Every Session-scoped call carries the Session's `profile` beside its id.
- Text-only active-turn steering uses native `session.redirect`, with that generation too. Hermes may
  report the correction as immediately redirected or accepted into its native
  build-window queue; both outcomes mean the gateway must not submit another copy.
  A steer Hermes answers `stale_generation`, or `rejected` with `delivered:
  false`, reaches no turn and is reported as not applied (the same conflict a
  turn that has just ended gives); a plain `rejected` may follow delivery and is
  reported as uncertain. Neither ends or splits the turn, and neither is sent
  again.
- A steering redirect seals the current assistant generation, preserves
  completed tool results, presents the visible correction at that boundary,
  and continues under the same logical run until Hermes is authoritatively
  idle.
- A message sent through the gateway is known by its send's `admission_id`
  (`hermes-admission-…`), live and after a reload, and keeps that id when Hermes
  compacts the conversation. A message Hermes stored without one (written before
  the move to the gateway) is known by its row id (`hermes-row-…`). A turn
  recovered after a gateway restart, and a turn Hermes starts itself, use the
  same ids history does.
- Edit and Retry that bring no attachments of their own send again those of the
  message they replace: its images are staged again before the rewind and ride
  the send, and its files go as their reference lines. If staging fails, nothing
  is rewound. The turn reports what was re-sent.
- After Hermes dies uncleanly, a resume lists the turn it lost as an `unknown`
  admission, which pauses the Session's queue. The gateway acknowledges it with
  `prompt.resolve_unknown` before it uses the Session; a Hermes that refuses the
  acknowledgement leaves the Session unavailable.
- The context reading of a Session. With a Hermes agent resident, the breakdown
  Hermes returns carries its own window and is used. Without one (after a
  Hermes restart or an idle release) the reading is the last occupancy this
  gateway measured from `session.usage` for that Session, else the breakdown's
  estimate against the window measured for that model. With no window known,
  there is no reading.
- A steered message is the exception: it has one id live and another after a reload. Live, its
  `user_message` carries the steer's request id, which Edit and Retry name
  it by; a reload replays it under the id of the row Hermes stored it as.
  Hermes' `session.redirect` answer carries only its status and text
  (`_apply_correction`, `tui_gateway/methods_session_interrupt.py`), and no
  event names the row, so the gateway cannot give the live message the
  stored id, nor the stored row the live one. A client that holds the
  live message and then reloads sees it under the stored id.
- Questions and approvals arrive as `clarify.request` and `approval.request` events (and in the `prompts` a resume answer lists, so a reload or a reconnect shows the ones still open) and are answered with `clarify.respond` and `approval.respond`. Images are staged with `image.attach_bytes` and sent as the prompt's `attachments`; files are staged with `file.attach`. Artifacts and Todos are projected from native Hermes interfaces when present. The `aos-ui` tools appear only in profiles that register the MCP server.
- An Agent that adds, turns on, turns off or removes an MCP server with `manage_connections` is asked about as an approval (`connection.request`, answered with `connection.respond`). Anything else that tool asks for (a sign-in, an API key, an app or a plugin to choose) is declined at once, because only Hermes' own card can take it: do that setup in Hermes, then start a new chat.
- AOS needs `display.tool_progress` left at its default (`all`). With `off`, live tool calls are withheld from the tui gateway stream and appear only after a reload. `display.show_reasoning` changes nothing in AOS: the gateway asks Hermes for each Session's thoughts whenever it attaches to one (`config.set show_reasoning`, which writes no setting), so they stream live and its live message ids match a reload's.
- Each served profile needs an existing, absolute `terminal.cwd` that is neither `.`, `auto`, `cwd`, nor a missing directory; the gateway reads it with `config.get project` and lists it as the Agent's folder. If the launch profile or `TERMINAL_CWD` sets a different path at runtime, the listed folder may not match where the Session actually runs. A named SSH profile needs a remote `terminal.cwd` that is an absolute path (`~/…` yields no folder), or AOS cannot list, start, or resume its Sessions.
- The listed folder is the Agent's. A resumed Session runs in the folder Hermes stored on its own row, which can differ.
- Hermes' gateway writes a Session's row in the commit of its `session.create`, before it answers, so a title, archive, pin, read-state write or delete reaches a Session no turn has reached as it reaches any other, over REST. Such a Session shows as untitled and idle, is left out of the list and search, and is swept once it stays unused (see below); a Session Hermes holds no record of is not found.
- When Hermes compacts a conversation, the carried-forward messages receive new row ids. A message sent through the gateway keeps its admission id; any other message is known by its row id, which a history read after a compaction returns anew, while the live id stays in the client until the page reloads.
- A compaction shows again when the Session is reloaded, without a summary, since Hermes stores none. A compaction in a turn the gateway sent is named after that turn's admission, so its live and stored dividers carry one id.
- Hermes closes a turn that ended without a reply with a failed-turn row (`display_kind: failed_turn`), and keeps none of the text a killed turn streamed. A reload shows that turn as failed with the error Hermes stored, or, where it stored none (a turn Hermes was killed in, or one stopped before any reply, which Hermes stores alike), as stopped, whether or not it showed anything before it ended. Hermes' notice is never shown as the Agent's reply.
- Operators can fork a Session (`session/fork`). The gateway runs native `session.mutate` `branch` on the Session, then releases the viewer Hermes attached this socket to the fork. The original Session is left as it was, and both stay listed. A typed `/branch` or `/fork`, Hermes aliases included, runs the same fork instead of Hermes' slash worker, and the turn answers with the new Session's title and id. A quick-command alias a user defined for `/branch` is not caught. A fork refused because the Session moved is not sent again.
- The gateway offers only the Hermes commands Hermes marks for desktop clients, and not one its catalog marks `slash_exec: false` (which `slash.exec` refuses) unless the gateway runs it itself: `/branch` (a fork), `/compress`, which is `session.mutate` `compress`, its alias `/compact` included, and `/reload skills` and `/reload mcp`, which are the Session's `skills.reload` and `reload.mcp`. `/reload mcp` reloads only once confirmed, as `/reload mcp now`; a bare `/reload`, which re-reads the terminal's `.env`, is refused as an unsupported command. A command Hermes refuses answers as an unsupported command, not as a failed turn. Commands Hermes marks as terminal, messaging, settings, or voice only, and the TUI's own commands, are not listed in `available_commands_update`, and typing one fails the turn with `HGW_COMMAND_UNSUPPORTED` ("This command is not available here."). Commands Hermes marks advanced, such as `/reload` and `/fast`, are offered: Hermes Desktop reaches them through controls of its own, which a gateway client does not have. Commands Hermes marks hidden, such as `/model`, still run when typed. A Hermes alias runs when typed but is not listed, except `/compact`, which is listed right after `/compress` with its description. Hermes offers `/new`, `/resume` and `/sessions` to desktop clients, but the gateway withholds and refuses them like every Session command (see `docs/protocol.md`). A Hermes release whose `commands.catalog` carries neither a `commands` map nor a `TUI` category lists and runs every command as before.
- A subagent `delegate_task` runs is a child Session of the turn. It is announced on `subagent.start` and completed by `subagent.complete`. Its messages are not streamed: while it works the gateway reads its transcript with `session.transcript` through the parent every 1.5 s, once more after it completes, and shows each row once; a reload reads its whole stored transcript. A child still at work when its parent's turn ends, as a background `delegate_task` leaves one, goes on as background activity while someone has the Session open: the parent's turn ends and the parent takes new prompts, and the child keeps streaming into its card and can still be stopped. A reload or a reconnect within a minute finds it still followed; with nobody watching for longer, it is reported as no longer followed, and a reload keeps showing it so, although its whole transcript replays. Stop on the child sends `subagent.interrupt`, which also stops that child's own children. A child is in the Session's `background` list from the moment the `delegate_task` call that spawned it returns while it still runs: Hermes marks no background child on its `subagent.*` frames (`SubagentEventPayload`, `tui_gateway/contracts/events.py`), but a background delegation returns its dispatch at once, while one Hermes joins in the call (`delegation.gateway_mode` inline) returns only once its children ended, so they are never listed. Closing the parent Session (`session/close`) interrupts each child that list names. A child reported `unknown` stays listed; the gateway reports one only to a Session nobody holds, so a connection meets one only replaying the journal of such a turn, and its close then has nothing to stop it by: the gateway keeps no subagent id of a child it no longer follows; a Stop of the parent's turn asks nothing of one, though Hermes itself halts a turn's running subagents as it stops (`delegate_task`: "/stop … halts running subagents"), and the child's interrupted completion then reports it. Hermes names no child in the parent's stored rows, so children are known only from turns this gateway watched: after a gateway restart, or for a turn another client ran, a reload shows none. The row a reload replays a child from carries the last state this gateway was reported, so a row of a child it was last told was at work lists that child (see `docs/protocol.md`, Background work) until Hermes reports it over, and a close then interrupts it only while the gateway still follows it. A child asks a client nothing: Hermes builds it with no question callback, decides its approvals by `delegation.subagent_auto_approve` (denied unless set), and a sudo or secret prompt is held by the gateway unrendered, as every Session's is.
- A process the `terminal` tool leaves running (`background: true`) is the terminal of its call, `<toolCallId>:terminal`: its command, and each output chunk Hermes streams as `agent.terminal.output`, during the turn and after it, from the process registry's output sink (`tui_gateway/session_notifications.py`). It is in the Session's `background` list from the call's return until it exits. Hermes sends nothing as a process exits, so while a member holds the Session and a process runs the gateway reads `process.list` every 5 s (`PROCESS_POLL_MS`, the interval Hermes' own desktop reads it at, `BACKGROUND_POLL_MS` in `apps/desktop/src/app/chat/composer/status-stack/index.tsx`): a process listed `exited` ends its terminal with its `exit_code`, and one Hermes lists no longer, as it prunes one 30 minutes after it ended, ends it with no known status. That is one `process.list` call per held Session with a running process every 5 s; a Session with none, or nobody holding it, is never read. The gateway keeps which processes it follows while nobody holds the Session, in memory, at most 64 of a Session's (`MAX_FOLLOWED_PROCESSES`), past which the oldest is followed no more and its terminal ends with no known status, and none of a Session deleted or one Hermes holds no more, so a later resume reads `process.list` once and restates each terminal, with the latest of its output Hermes holds (`output_tail`, the last 4,000 characters of the process's buffer, from the first line its cut leaves whole, and none when it has no line break) as ACP's `output` snapshot and its exit if it ended, before the resume's state; after a gateway restart it follows none. `terminal.close` only closes a desktop terminal tab and leaves the process running (`request_close_terminal`, `tools/process_registry.py`), so it ends nothing. Closing the Session (`session/close`) stops each listed process with `process.kill` (`session_id`, `process_id`), whose exit the next read reports; Hermes' `4044` (no such process) is a process already gone, and its `status: "error"` a kill it could not make, which fails the close. `session/cancel` asks nothing of one. Hermes owns a process under the Session key that started it, and `process.list` and `process.kill` take only the live Session's id, answering for that live Session's current key (`_session_processes`, `tui_gateway/server.py`); a compaction moves the live Session to its continuation's key (`_sync_session_key_after_compress`, `tui_gateway/session_compression.py`) and leaves its processes under the old one. No call asks Hermes for the processes of another key, so after a compaction the gateway ends each such terminal with no known status though its process still runs, and a close finds it gone and stops nothing. No Hermes tool call stays open past its turn: scheduled work (a `/loop`, a heartbeat, cron) reaches the Session only as a status notice and the turn it starts.
- A prompt Hermes refuses before storing it, such as a refused submit or slash command, a command sent with attachments, or a rewind conflict, answers the prompt with an error rather than a message id.
- Session rename, pin, archive, delete, and provider-owned read state (`unread` catalog row; PATCH `{unread:false}` to read, `{unread:true}` to mark unread) are available. Rename, archive and delete are REST writes (`PATCH` and `DELETE /api/sessions/:id`), each fenced on the revision and execution generation Hermes' `mutation-snapshot` route reports; model and effort are `session.mutate` `model` and `reasoning`, and a fence refused as stale is sent once more on the numbers the rejection carried, for those two only. `runtime.sessionIdleMs` controls how long the gateway keeps a warm Session attachment after the last subscriber disconnects before releasing only that Session's viewer with `session.detach`; that frees nothing, since Hermes keeps listing the Session and reopens it on its next turn. It is also how long a Session the gateway created and nobody prompted may be held by nothing before the gateway discards it, at once after `session/close` (see `docs/protocol.md`, Session lifecycle methods). The discard resumes the Session to read it: one Hermes holds no record of counts as discarded, and one that holds a message or runs a turn is kept; any other is deleted over REST. The gateway answers a Session it discarded as not found itself, however long after (it remembers the last 4096 it discarded), so a client that held one cannot bring it back.
- A Session no message ever reached is left out of the list and of search: a row with no messages and no title that is not pinned or archived and that this process does not hold. Hermes' gateway stores a Session's row when it creates it and its clients open Sessions ahead of use, so such rows are common. A sweep, run from a list read, deletes the leftovers that are provably this gateway's: created with source `acp`, the `client` label set at create, no message, untitled, with nothing running, pending or open, and idle longer than `runtime.sessionIdleMs`. It runs at most once per idle window per Agent and checks a few rows (five) a run. A Session with a title, pinned, archived, running, pending or attached, and every `aos-invite:` Session, is never hidden or deleted by it, and one any client is on is never deleted by it.
- An invitation with an instruction sets its Session up once, before the first guest message: the gateway finds the Session by the invitation's title or creates it as `acp`, sends the instruction as a hidden setup message, and waits for the Agent's reply, at most 60 s. Any question or approval the setup turn raises is declined at once. The setup turn's frames reach no viewer, live or replayed, and the guest's and the operator's history leave out its reply; the operator's history shows the instruction. An invited Session is never deleted. A Session with no rows is set up in place. "Set up" means its setup envelope is followed by a setup turn that completed; a setup that failed, ran out (it is stopped), or was cut short is rewound to before its envelope and redone in the same Session, and the open meanwhile answers that Hermes is temporarily unavailable, so the next open starts the setup again. A setup still running in a Session, started by another process, is recognised from the `pending` list of the resume answer (its text is the envelope), concealed like the gateway's own, and no guest message is let in until it ends. Only an invited Session has a setup, one a local surface owns under the invitation's title (a messaging platform's Session is never one, whatever title its user gave it): in any other Session a message that reads as the envelope is one somebody sent, shown with its reply, its frames, its plan and its prompts. A Session that holds any other message (a guest's counts whatever its text says), or that Hermes has compacted, is never set up again, even if its instruction can no longer be read. A title lookup Hermes answers `not_found` refuses the invite. An invitation without an instruction opens its Session with no setup. A title that Hermes resolves to a Session a messaging platform owns is refused, so a guest can never cause a reply to be posted to an outside chat.
- Voice controls appear for native STT/TTS interfaces and when the gateway `voice` block is configured; see [Use voice](https://github.com/AlmogBaku/aos-ui/blob/main/docs/chat-voice.md).
- Sign-in: see [Sign-in](#sign-in). Hermes closes the socket with 4401 on a refused token and with 4403 on a host or origin denial. AOS treats 4401 as `runtime_authentication_required` (latches auth until re-credential) and 4403 as `unavailable` (logged, retried). Treat an immediate WebSocket close after dial with either code as an authentication problem and check the Hermes server log. When Hermes refuses the socket upgrade itself (an HTTP error, which carries no close code), the gateway makes one authenticated REST read to tell a refused credential from an outage: a 401 is `runtime_authentication_required`, latched until the token file changes, and any other answer or none is unavailable and retried. While the link is lost, `/api/v1/healthz` names that failure kind. A listener whose first frame is not the session authority's (`session_authority: true` in `gateway.ready`) is refused and retried; nothing is written on it.
- Errors Hermes returns keep Hermes' own words as the failure's second line. A
  Session another Hermes window owns fails with `HGW_SESSION_IN_USE`; Hermes'
  active-Session limit fails with `HGW_SESSION_LIMIT`; a prompt sent while a
  turn still runs is refused with the ACP turn-in-progress error, before
  Hermes stores it. A reattach Hermes fences while it settles a
  disconnect, and an unreadable ownership registry, are retried for a few
  seconds without a visible error, then fail with `HGW_PROVIDER_UNAVAILABLE`.
  A question Hermes no longer holds open fails with `HGW_INTERACTION_EXPIRED`.
- A question's answer is bounded only by the ACP frame that carries it: any
  typed text, and every choice of a multi-select beside typed text. A question
  or approval is shown whole up to 512 KiB, which holds a batch at Hermes' own
  limits. A larger one, or one whose words cannot be shown, is not
  answered, so nothing is approved unseen: the turn waits until Hermes ends the
  prompt, at its own timeout.
- An answer Hermes cannot take yet, because the socket is down or its
  acknowledgement was lost, is held: the turn keeps running, the question is
  not asked again, and the answer is sent when Hermes lists the prompt again
  after a reconnect (in a resume answer's `prompts`) and every second until
  Hermes takes it or stops waiting.
- A Session AOS finds `waiting` whose open prompt Hermes does not list
  within about two seconds, while nothing else changes and no answer of the
  gateway's own is still on its way to it, reports
  `HGW_INTERACTION_LOST`. The turn stays running so Stop remains available;
  Stop interrupts it natively and the Session then accepts a new prompt.
- A Hermes restart resets every active run: the next attach produces
  `HGW_RESET_REQUIRED`, which clears the in-progress indicator and reloads
  history from the Hermes transcript. No prompt is re-sent. When Hermes is down
  longer than the 20 s heal grace, a turn is first reported interrupted
  (`HGW_CONNECTION_INTERRUPTED`) and, if Hermes restarted, then reset
  (`HGW_RESET_REQUIRED`): two reports, by design.

## Native routes the gateway calls

When placing an egress allowlist between the gateway and Hermes, allow these
Hermes-native routes from the gateway host:

- `GET /api/sessions` — session list
- `GET /api/sessions/search` — Session search
- `GET /api/sessions/:id`, `PATCH /api/sessions/:id`, `DELETE /api/sessions/:id` — session detail, rename, archive, read state, and delete
- `GET /api/sessions/:id/mutation-snapshot` — the revision and execution generation a PATCH or DELETE is fenced on
- `GET /api/sessions/:id/messages` — message history
- `GET /api/fs/read-data-url` — artifact byte reads
- `GET /api/mcp/servers?profile=` — MCP server list for tool names and MCP Apps
- `GET /api/tools/toolsets/{stt,tts}/config` — audio configuration
- `POST /api/audio/transcribe`, `POST /api/audio/speak` — transcription and speech
- `GET /api/ws` (WebSocket upgrade) — the gateway's session wire: Session create, resume and detach, prompts, `session.mutate` writes (rewind, branch, model, reasoning, edit policy), Stop and steer, replay, image and file staging, questions and approvals, helper transcripts, processes, profiles, and events

## Live operator checks

These checks require a disposable Session and real credentials. Run them
against a new Hermes release or before confirming a deployment.

- **Network cut 5 s mid-turn**: sever the gateway-to-Hermes connection for 5
  seconds while a long run is in progress, then restore it. The client should
  show no error; the run should resume and complete normally. The
  `HGW_CONNECTION_INTERRUPTED` event should not reach the client.
- **Network cut 30 s mid-turn**: sever for 30 seconds (beyond the 20 s heal
  grace). The turn is reported interrupted (`HGW_CONNECTION_INTERRUPTED`); if Hermes
  restarted meanwhile, it is then reported reset (`HGW_RESET_REQUIRED`) and
  history reloads. No prompt should be re-sent.
- **Hermes restart mid-turn**: stop and restart the Hermes gateway while a run
  is active. The adapter should attach to the restarted instance and emit
  `HGW_RESET_REQUIRED`, after `HGW_CONNECTION_INTERRUPTED` if the outage outlasted
  the heal grace. The run indicator should clear; history should reload.
- **Clarify and approval with mid-question reload**: start a Session that asks
  a question or approval. Reload the client mid-question. The question
  should show again, listed by the resume. Answer it; the run should continue.
- **Stop, steer, Edit and Retry**: Stop a running turn, steer another, then Edit
  and Retry a sent message. Each should take effect once; an Edit or Retry whose
  rewind Hermes refuses should report a conflict and send nothing.
- **Helper**: start a turn that delegates to a helper. Its card should appear,
  its messages should keep showing while it works, and Stop on it should end it.
- **Guest invitation with an instruction**: open the guest link. The guest should
  see nothing of the setup turn, the Agent should follow the instruction on the
  guest's first message, and reopening the link should land in the same Session.
- **Dashboard listener**: point `runtime.baseUrl` at a standalone dashboard. The
  runtime should report itself unavailable, with no Session call sent.
- **Invalid token**: set a wrong token in the config and start the gateway.
  Connection should fail immediately with a recognizable authentication error
  in the server log. No token value should appear in any client-facing
  response.
- **Confirm close code on auth rejection**: supply a bad token, or a Hermes
  gateway without sign-in, and observe the WebSocket close code or upgrade rejection. Expect a 4401 close, or an
  upgrade rejection followed by a 401 on the REST read; either latches the auth
  failure state in the gateway, and `/api/v1/healthz` shows
  `runtime_authentication_required`. 4403 (host/origin denial) retries silently; check the Hermes log
  if the gateway never comes up.

## Known limits

- Writing from AOS in a conversation begun on a messaging platform is routed by
  Hermes as a message on that platform. The reply may also be delivered to that
  platform's chat. A platform that ends its conversation after each delivery
  starts a new conversation with no memory. AOS neither prevents nor explains
  either.
- Sessions that existed before the move to the Hermes gateway are adopted by
  Hermes as `gui` (stored as `desktop`) and run with Hermes' desktop guidance,
  which mentions widgets AOS does not show. Sessions created after it are `acp`
  and unaffected.
- A helper's tool rows carry no failure flag.
- After an Edit that reaches back past a compaction, Hermes' history read returns
  archived copies of the cut-off turns. They are display only.
- With no window known for a model since this gateway started (a window is
  measured from Hermes' usage reports), a Session without a resident Hermes agent has no
  context reading.
- A question AOS cannot present (too large, or an unusable payload) is not
  answered, and its turn waits for Hermes' own timeout.
- A guest invitation whose setup keeps failing repeats the setup on every guest
  send, with no cap.

## Verify

```bash
bunx vitest run src/adapters/hermes
```

Live acceptance requires an approved profile, disposable Session, and real credentials. If authentication, WebSocket attachment, or profile discovery fails, see [Troubleshooting](https://github.com/AlmogBaku/aos-ui/blob/main/docs/troubleshooting.md).
