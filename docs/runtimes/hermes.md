# Run the gateway with Hermes

The gateway connects to an independently operated `hermes serve` HTTP/WebSocket
API. Hermes owns profiles, Sessions, runs, tools, credentials, and durable
history. Clients connect over ACP v2 WebSocket at `/api/v1/acp`. aos-ui is the
first-class client.

## Prerequisites

- An authenticated Hermes server reachable from the gateway
- A Hermes server token in a private, owner-readable file
- Bun

The minimum supported Hermes revision is `v2026.9.24`.

## Start Hermes independently

Install and configure Hermes outside the harness-gw checkout, then start its
native server:

```bash
hermes serve
```

The example gateway configuration expects Hermes at
`http://host.docker.internal:9119`. Keep native profile state and credentials
outside the gateway checkout.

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
newline. Never put it in an environment variable or a client-facing URL.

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
atomically reuses or creates `aos-invite:<reference>`.

Before issuing a link, follow the [invited-chat guide](https://github.com/AlmogBaku/aos-ui/blob/main/docs/invite-chat.md) to
prepare a dedicated, narrowly skilled Hermes profile and restrict its native
tools, filesystem, network, credentials, and approval behavior for the guest
workflow.

Hermes owns native recovery policy, including auto-continue. The gateway
reattaches without submitting a new prompt. Disconnecting a client does not stop
work. After a terminal Session has no subscribers or pending interaction, the
gateway keeps it warm for five minutes and then closes only that Session
attachment. The shared Hermes socket stays open.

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

A running `hermes serve` connects a newly added server within about a minute
and refreshes a Session's tool list between turns, so no restart is needed.
When `aos-ui` is the profile's first MCP server, run `/reload-mcp` in the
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
own skills. Hermes caches the skills index of a running server, so restart
`hermes serve` after adding a skill.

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

- It reaches only enabled Streamable HTTP servers. A stdio server, or one that
  needs credentials the gateway does not hold, shows the tool call's textual
  details instead.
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

Sessions the gateway creates carry `source: "aos-ui"`. An Artifact is published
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
profile's. Separately, the gateway reads the namespace's `avatar` and `muted`
for the summary's own fields (below).

Every key in `ui_meta.aos` reaches the operator's browser, so it must never hold
a path, a token, or any other private value.

## Agent icons and mute

Each Agent's icon is an opaque `silhouette/tone` token stored in
`ui_meta.aos.avatar` of the profile. A stored value that does not match
`/^[a-z0-9-]{1,32}\/[a-z0-9-]{1,32}$/` reads as no icon. A muted Agent has
`ui_meta.aos.muted: true`, which the catalog reports as `summary.muted: true`;
any other value reads as not muted.

The Agent revision used for the compare-and-set is composite:
`hermes-bots:N,aos:M`, where `N` and `M` are the per-namespace CAS counters
that `profiles.list` returns in `ui_meta_revisions`.

`_hgw/agents/update` writes the avatar, the mute, and visibility with one
`profiles.configure` call. That call sends only the `ui_meta` namespaces the
patch touches, each paired with its current `ui_meta_expected_revisions` entry.
The `aos` namespace is written whole from the stored keys, so every other key
in it survives and a patch carrying both an avatar and a mute writes both.
Passing `null` for the avatar removes that key, and `muted: false` removes
`muted`. The update re-lists the profiles and fails unless they show every field
it wrote.

`avatarEditable` and `muteEditable` equal `editable` for every profile.

Session `createdAt` comes from the Session row's `started_at` (epoch seconds).

The first time the workspace opens after the gateway is upgraded, it saves an
icon for every visible, editable Agent: one `ui_meta.aos.avatar` key per
profile, written through the same compare-and-set `profiles.configure` call
visibility uses.

## Operational behavior

- Native profiles form the AOS Agent catalog and can expose Agent updates (visibility, avatar, and mute).
- Native CLI or cron Sessions may appear in AOS even when the client did not create them.
- Activity is workspace-wide: the feed covers every Session the connection may observe.
- ACP v2 starts or resumes a run and carries its server-to-client event stream.
  Stop (`session/cancel`) and steering (`_hgw/session/steer`) travel over the
  same ACP socket; neither creates another run.
- Stop uses native `session.interrupt`.
- Text-only active-turn steering uses native `session.redirect`. Hermes may
  report the correction as immediately redirected or accepted into its native
  build-window queue; both outcomes mean the gateway must not submit another copy.
- A steering redirect seals the current assistant generation, preserves
  completed tool results, presents the visible correction at that boundary,
  and continues under the same logical run until Hermes is authoritatively
  idle.
- A steered message has one id live and another after a reload. Live, its
  `user_message` carries the steer's request id, which Edit and Retry name
  it by; a reload replays it under the id of the row Hermes stored it as.
  Hermes' `session.redirect` answer carries only its status and text
  (`_apply_correction`, `tui_gateway/methods_session_interrupt.py`), and no
  event names the row, so the gateway cannot give the live message the
  stored id, nor the stored row the live one. A client that holds the
  live message and then reloads sees it under the stored id.
- Questions, approvals, attachments, edit/regenerate, Artifacts, and Todos are projected from native Hermes interfaces when present. The `aos-ui` tools appear only in profiles that register the MCP server.
- AOS needs `display.tool_progress` left at its default (`all`). With `off`, live tool calls are withheld from the tui gateway stream and appear only after a reload. `display.show_reasoning` gates nothing AOS reads; it only makes the messaging gateway prepend reasoning to chat replies.
- Each served profile needs an existing `terminal.cwd` that is neither `.`, `auto`, `cwd`, nor a missing directory; the gateway reads it with `config.get project` and lists it as the Agent's folder. If the launch profile or `TERMINAL_CWD` sets a different path at runtime, the listed folder may not match where the Session actually runs. A named SSH profile needs a remote `terminal.cwd` that is an absolute path (`~/…` yields no folder), or AOS cannot list, start, or resume its Sessions.
- The listed folder is the Agent's. A resumed Session runs in the folder Hermes stored on its own row, which can differ.
- Hermes stores a new Session's row only with its first turn. Until then a title, archive, pin, or read-state write to it is refused as temporarily unavailable, and the Session stays; a delete frees it by closing its live Session. The gateway reads such a draft with a lazy `session.resume`, which writes nothing, so one Hermes no longer holds live, discarded or lost to a Hermes restart, reads and deletes as gone, where a non-lazy resume would write its key an empty row.
- When Hermes compacts a conversation, the carried-forward messages receive new row ids. History reads after a compaction return the new ids; live ids before it remain in the client until the page reloads.
- A compaction shows again when the Session is reloaded, without a summary, since Hermes stores none. Live and stored dividers match only when Hermes names the prompt's row in its `prompt.submit` answer; a Hermes release that does not can show the divider twice on a reload during the turn that compacted.
- Operators can fork a Session (`session/fork`). The gateway runs native `session.branch` on the Session's live Session and then closes the branch's live session. The fork copies the conversation's text but not its tool calls, the original Session is left as it was, and both stay listed. A typed `/branch` or `/fork`, Hermes aliases included, runs the same fork instead of Hermes' slash worker, and the turn answers with the new Session's title and id. A quick-command alias a user defined for `/branch` is not caught.
- The gateway offers only the Hermes commands Hermes marks for desktop clients. Commands Hermes marks as terminal, messaging, settings, or voice only, and the TUI's own commands, are not listed in `available_commands_update`, and typing one fails the turn with `HGW_COMMAND_UNSUPPORTED` ("This command is not available here."). Commands Hermes marks advanced, such as `/reload-mcp` and `/fast`, are offered: Hermes Desktop reaches them through controls of its own, which a gateway client does not have. Commands Hermes marks hidden, such as `/model`, still run when typed. A Hermes alias runs when typed but is not listed, except `/compact`, which is listed right after `/compress` with its description. Hermes offers `/new`, `/resume` and `/sessions` to desktop clients, but the gateway withholds and refuses them like every Session command (see `docs/protocol.md`). A Hermes release whose `commands.catalog` carries neither a `commands` map nor a `TUI` category lists and runs every command as before.
- A subagent `delegate_task` runs is a child Session of the turn. It is announced on `subagent.start` and completed by `subagent.complete`. Its live transcript comes from a lazy `session.resume` watch of the child, which carries its reply and tool names but no arguments or results; a reload reads its whole stored transcript. A child still at work when its parent's turn ends, as a background `delegate_task` leaves one, goes on as background activity while someone has the Session open: the parent's turn ends and the parent takes new prompts, and the child keeps streaming into its card and can still be stopped. A reload or a reconnect within a minute finds it still followed; with nobody watching for longer, it is reported as no longer followed, and a reload keeps showing it so, although its whole transcript replays. Stop on the child sends `subagent.interrupt`, which also stops that child's own children. A child is in the Session's `background` list from the moment the `delegate_task` call that spawned it returns while it still runs: Hermes marks no background child on its `subagent.*` frames (`SubagentEventPayload`, `tui_gateway/contracts/events.py`), but a background delegation returns its dispatch at once, while one Hermes joins in the call (`delegation.gateway_mode` inline) returns only once its children ended, so they are never listed. Closing the parent Session (`session/close`) interrupts each child that list names. A child reported `unknown` stays listed; the gateway reports one only to a Session nobody holds, so a connection meets one only replaying the journal of such a turn, and its close then has nothing to stop it by: the gateway keeps no subagent id of a child it no longer follows; a Stop of the parent's turn asks nothing of one, though Hermes itself halts a turn's running subagents as it stops (`delegate_task`: "/stop … halts running subagents"), and the child's interrupted completion then reports it. Hermes names no child in the parent's stored rows, so children are known only from turns this gateway watched: after a gateway restart, or for a turn another client ran, a reload shows none. The row a reload replays a child from carries the last state this gateway was reported, so a row of a child it was last told was at work lists that child (see `docs/protocol.md`, Background work) until Hermes reports it over, and a close then interrupts it only while the gateway still follows it. A child asks a client nothing: Hermes builds it with no question callback, decides its approvals by `delegation.subagent_auto_approve` (denied unless set), and a sudo or secret prompt is held by the gateway unrendered, as every Session's is.
- A process the `terminal` tool leaves running (`background: true`) is the terminal of its call, `<toolCallId>:terminal`: its command, and each output chunk Hermes streams as `agent.terminal.output`, during the turn and after it, from the process registry's output sink (`tui_gateway/session_notifications.py`). It is in the Session's `background` list from the call's return until it exits. Hermes sends nothing as a process exits, so while a member holds the Session and a process runs the gateway reads `process.list` every 5 s (`PROCESS_POLL_MS`, the interval Hermes' own desktop reads it at, `BACKGROUND_POLL_MS` in `apps/desktop/src/app/chat/composer/status-stack/index.tsx`): a process listed `exited` ends its terminal with its `exit_code`, and one Hermes lists no longer, as it prunes one 30 minutes after it ended, ends it with no known status. That is one `process.list` call per held Session with a running process every 5 s; a Session with none, or nobody holding it, is never read. The gateway keeps which processes it follows while nobody holds the Session, in memory, at most 64 of a Session's (`MAX_FOLLOWED_PROCESSES`), past which the oldest is followed no more and its terminal ends with no known status, and none of a Session deleted or one Hermes holds no more, so a later resume reads `process.list` once and restates each terminal, with the latest of its output Hermes holds (`output_tail`, the last 4,000 characters of the process's buffer, from the first line its cut leaves whole, and none when it has no line break) as ACP's `output` snapshot and its exit if it ended, before the resume's state; after a gateway restart it follows none. `terminal.close` only closes a desktop terminal tab and leaves the process running (`request_close_terminal`, `tools/process_registry.py`), so it ends nothing. Closing the Session (`session/close`) stops each listed process with `process.kill` (`session_id`, `process_id`), whose exit the next read reports; Hermes' `4044` (no such process) is a process already gone, and its `status: "error"` a kill it could not make, which fails the close. `session/cancel` asks nothing of one. Hermes owns a process under the Session key that started it, and `process.list` and `process.kill` take only the live Session's id, answering for that live Session's current key (`_session_processes`, `tui_gateway/server.py`); a compaction moves the live Session to its continuation's key (`_sync_session_key_after_compress`, `tui_gateway/session_compression.py`) and leaves its processes under the old one. No call asks Hermes for the processes of another key, so after a compaction the gateway ends each such terminal with no known status though its process still runs, and a close finds it gone and stops nothing. No Hermes tool call stays open past its turn: scheduled work (a `/loop`, a heartbeat, cron) reaches the Session only as a status notice and the turn it starts.
- A prompt Hermes refuses before storing it, such as a refused submit or slash command, a command sent with attachments, or a rewind conflict, answers the prompt with an error rather than a message id.
- Session rename, pin, archive, delete, and provider-owned read state (`unread` catalog row; PATCH `{unread:false}` to read, `{unread:true}` to mark unread) are available. `runtime.sessionIdleMs` controls how long the gateway keeps a warm Session attachment after the last subscriber disconnects before closing only that Session. An unsaved draft is only dropped locally then, since closing it would delete it; it is also how long a Session the gateway created and nobody prompted may be held by nothing before the gateway discards it by closing its live Session, at once after `session/close` (see `docs/protocol.md`, Session lifecycle methods). The discard finds that live Session with a lazy `session.resume`, which writes nothing: a draft Hermes no longer holds live, as after its restart, answers not found and counts as discarded, where a non-lazy resume would write its key an empty row. A row some resume already wrote for the key, as a browser's resume of the draft after a Hermes restart does, holds no message, and the discard deletes it, as OpenCode's and OpenClaw's discards delete a Session with none. Hermes lists no Session before its first turn. Hermes makes a server-minted draft anew for any `session.resume` of its key, so the gateway answers a draft it discarded as not found itself, however long after (it remembers the last 4096 it discarded), so a client that held one cannot bring it back.
- Voice controls appear for native STT/TTS interfaces and when the gateway `voice` block is configured; see [Use voice](https://github.com/AlmogBaku/aos-ui/blob/main/docs/chat-voice.md).
- The gateway authenticates the `/api/ws` WebSocket with `?token=` in the URL.
  This is upstream Hermes behavior; Hermes accepts the token query parameter
  only on loopback or when started with `--insecure`; do not expose a
  `--insecure` Hermes instance beyond a trusted private network.
  Hermes closes with 4401 on token rejection and with 4403 on host or origin
  denial. AOS treats 4401 as `runtime_authentication_required` (latches auth
  until re-credential) and 4403 as `unavailable` (logged, retried). Treat an
  immediate WebSocket close after dial with either code as an authentication
  problem and check the Hermes server log.
- Hermes refusals keep Hermes' own words as the failure's second line. A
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
  limits. A larger one, or an approval whose words cannot be shown, is
  declined, so nothing is approved unseen: Hermes treats a declined question
  as skipped and withdraws a declined approval, whose command does not run.
- An answer Hermes cannot take yet, because the socket is down or its
  acknowledgement was lost, is held: the turn keeps running, the question is
  not asked again, and the answer is sent when Hermes re-lists the request
  after a reconnect and every second until Hermes takes it or stops waiting.
- A Session AOS finds `waiting` whose open request Hermes does not re-deliver
  within about two seconds, while nothing else changes and no answer of the
  gateway's own is still on its way to it, reports
  `HGW_INTERACTION_LOST`. The turn stays running so Stop remains available;
  Stop interrupts it natively and the Session then accepts a new prompt.
- A Hermes restart resets every active run once: the next attach produces
  `HGW_RESET_REQUIRED`, which clears the in-progress indicator and reloads
  history from the Hermes transcript. No prompt is re-sent.

## Native routes the gateway calls

When placing an egress allowlist between the gateway and Hermes, allow these
Hermes-native routes from the gateway host:

- `GET /api/sessions` — session list
- `GET /api/sessions/:id`, `PATCH /api/sessions/:id`, `DELETE /api/sessions/:id` — session detail and mutations
- `GET /api/sessions/:id/messages` — message history
- `GET /api/fs/read-data-url` — artifact byte reads
- `GET /api/mcp/servers?profile=` — MCP server list for tool names and MCP Apps
- `GET /api/tools/toolsets/{stt,tts}/config` — audio configuration
- `POST /api/audio/transcribe`, `POST /api/audio/speak` — transcription and speech
- `GET /api/ws` (WebSocket upgrade) — gateway connection for profiles, runs, questions, and events

## Live operator checks

These checks require a disposable Session and real credentials. Run them
against a new pin or before confirming a deployment.

- **Network cut 5 s mid-turn**: sever the gateway-to-Hermes connection for 5
  seconds while a long run is in progress, then restore it. The client should
  show no error; the run should resume and complete normally. The
  `HGW_CONNECTION_INTERRUPTED` event should not reach the client.
- **Network cut 30 s mid-turn**: sever for 30 seconds (beyond the 20 s heal
  grace). The adapter should produce one `HGW_RESET_REQUIRED` and reload
  history. No prompt should be re-sent.
- **Hermes restart mid-turn**: stop and restart `hermes serve` while a run is
  active. The adapter should attach to the restarted instance and emit
  `HGW_RESET_REQUIRED` exactly once. The run indicator should clear; history
  should reload.
- **Clarify and approval with mid-question reload**: start a Session that asks
  a question or approval. Reload the client mid-question. The interrupt
  should reconstruct from history. Answer the question; the run should
  continue.
- **Invalid token**: set a wrong token in the config and start the gateway.
  Connection should fail immediately with a recognizable authentication error
  in the server log. No token value should appear in any client-facing
  response.
- **Confirm close code on auth rejection**: supply a bad token and observe the
  WebSocket close code. Expect 4401, which latches the auth failure state in
  the gateway. 4403 (host/origin denial) retries silently; check the Hermes log
  if the gateway never comes up.

## Verify

```bash
bunx vitest run src/adapters/hermes
```

Live acceptance requires an approved profile, disposable Session, and real credentials. If authentication, WebSocket attachment, or profile discovery fails, see [Troubleshooting](https://github.com/AlmogBaku/aos-ui/blob/main/docs/troubleshooting.md).
