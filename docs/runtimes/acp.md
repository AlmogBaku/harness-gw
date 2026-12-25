# Run the gateway with ACP agents on Kubernetes

The `acp` runtime serves Agents that are ACP agents themselves. Each Agent is
one agent-sandbox `Sandbox`: an always-running pod whose home is its own
volume. sandboxd, agent-sandbox's process service, runs in each pod. The
gateway asks sandboxd to start the agent program (`claude-agent-acp` by
default, which runs Claude Code) and is that program's ACP v2 client, over
its stdin and stdout. aos-ui is the first-class client.

```text
aos-ui ──ACP v2──► harness-gw ──sandboxd (gRPC): start, stdin, stdout──► Sandbox pod
                       │                                                 sandboxd
                       │                                                 └► claude-agent-acp
                       │                                                    └► Claude Code
                       ├──Kubernetes API: list, watch and create Sandboxes
                       └──sandboxd (REST): write starting files and attachments
```

The gateway stores nothing of its own. Sessions, their history and Claude
Code's settings live in the Agent's home, so they survive a pod restart.

## Prerequisites

- A Kubernetes cluster with [agent-sandbox](https://github.com/kubernetes-sigs/agent-sandbox)
  v1.0.15 or later. k3s or k3d is enough. The cluster must enforce
  NetworkPolicy; k3s does with its embedded controller.
- An Agent image built from `examples/acp/agent.Dockerfile`, in a registry
  the cluster pulls from. No image is published.
- A credential Claude Code accepts, such as an Anthropic API key.

The gateway runs in the same cluster. It reaches each Agent at its pod
address, which a host outside the cluster cannot route to.

## Deploy on k3d or k3s

The reference deployment is `examples/acp/`: the Agent image, the Agents'
namespace with the template, one Agent and the creator Agent (`agents.yaml`),
and the gateway (`gateway.yaml`).
With k3s, install it by its own instructions and skip the `k3d` lines; push
the image to a registry the cluster pulls from in place of the import.

```bash
k3d cluster create agents
kubectl apply -f https://github.com/kubernetes-sigs/agent-sandbox/releases/download/v1.0.15/sandbox.yaml

docker build -t harness-gw-acp-agent:dev - < examples/acp/agent.Dockerfile
k3d image import harness-gw-acp-agent:dev -c agents

kubectl create namespace agents
kubectl create namespace harness-gw

# One token that every sandboxd accepts and the gateway sends. Keep the file
# private and out of the checkout.
umask 077
head -c 32 /dev/urandom | base64 > /absolute/private/path/sandboxd-token
kubectl -n agents create secret generic sandboxd-token \
  --from-file=token=/absolute/private/path/sandboxd-token
kubectl -n harness-gw create secret generic sandboxd-token \
  --from-file=token=/absolute/private/path/sandboxd-token

# Claude Code's credential, read only by the Agents.
kubectl -n agents create secret generic claude-credential \
  --from-file=api-key=/absolute/private/path/anthropic-api-key

# The gateway's configuration, from examples/config.acp.example.yaml.
kubectl -n harness-gw create configmap harness-gw \
  --from-file=config.yaml=/absolute/private/path/config.acp.yaml

kubectl apply -f examples/acp/agents.yaml -f examples/acp/gateway.yaml
kubectl -n harness-gw port-forward svc/harness-gw 4100:4100
```

Set the configuration's `publicOrigin` to aos-ui's origin, then connect aos-ui
(or any ACP v2 client) to the gateway. The manifests name the gateway image
by its major, `ghcr.io/almogbaku/harness-gw:1`; the `acp` runtime needs the
first release that has it.

What the reference deployment holds:

| Part                        | What it does                                                                                                                            |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| The gateway's Role          | `get`, `list`, `watch`, `create`, `patch` on `sandboxes`, `get` on `sandboxtemplates`, in the Agents' namespace. No pods, no Secrets.   |
| `sandboxd-from-gateway`     | A NetworkPolicy: only the gateway's pods reach an Agent's sandboxd ports. Every other way in is closed.                                 |
| `claude-agent`              | The SandboxTemplate each new Agent copies. Its own NetworkPolicy is off, because it would not cover the Sandboxes the gateway creates.  |
| The gateway's NetworkPolicy | No pod reaches the operator listener, which has no authentication of its own. `kubectl port-forward` still does.                        |
| `sandboxd-token`            | The bearer token sandboxd requires. The image starts sandboxd only with its token file.                                                 |
| `claude-credential`         | Claude Code's credential, in the Agents' namespace only. The gateway's configuration and logs never hold it.                            |
| The gateway's init step     | Copies the token into memory as an owner-only file, because the gateway reads secrets only from such files and a mounted Secret is not. |
| `NODE_EXTRA_CA_CERTS`       | Makes the compiled gateway trust the cluster's own CA, for the Kubernetes API.                                                          |

## Agents

- Every `Sandbox` in `runtime.namespace` labelled `harness-gw.dev/agent=true`
  is an Agent. Put the label on its pod template too, so the network policy
  covers its pod.
- The Agent's id is the Sandbox's name. Its name is the
  `harness-gw.dev/name` annotation, else the Sandbox's name, and its
  description is the `harness-gw.dev/description` annotation.
- The gateway sets the Agent's `_meta.aos.role` to `"creator"` from the
  `harness-gw.dev/role: creator` annotation, and its
  `_meta.aos.creatorSessionId` from the `harness-gw.dev/creator-session`
  annotation.
- The Agent's schedules are the `harness-gw.dev/schedules` annotation, which
  the schedule tools write.
- The Agent's pinned and unread Sessions are the
  `harness-gw.dev/session-marks` annotation, which only the gateway writes.
- To add an Agent, apply another Sandbox like the one in `agents.yaml`. The
  gateway watches the namespace, and the Agent appears without a restart.
- Agents are read-only in the catalog: a rename, icon, order or archive is
  refused, as `docs/protocol.md` describes for an Agent update a runtime does
  not support.
- Delete the pod and agent-sandbox starts a new one on the same volume, with
  the Agent's home and its Sessions. Delete the Sandbox and the Agent goes
  away; what becomes of its volume is agent-sandbox's choice.

## The gateway's tools

Every Session gets the gateway's tool server, which claude-agent-acp names
`harness-gw`: Claude Code calls its tool `open_session` as
`mcp__harness-gw__open_session`. Each tool acts on the calling Session's own
Agent, or makes a new one. A Session a guest was invited to can call only
`open_session`, so an interview there can report to the operator.

| Tool              | What it does                                                                             |
| ----------------- | ---------------------------------------------------------------------------------------- |
| `create_agent`    | Creates an Agent; see [Create an Agent](#create-an-agent). Only with `runtime.template`. |
| `create_schedule` | Adds a schedule to the Agent; see [Schedules](#schedules).                               |
| `list_schedules`  | Lists the Agent's schedules, each with its next run.                                     |
| `delete_schedule` | Deletes one of the Agent's schedules, by its id.                                         |
| `open_session`    | Opens a new Session on the Agent with a title, and sends its first prompt.               |

`open_session` and each scheduled run open the Session as the operator, as
aos-ui would, also when a guest's Session calls `open_session` and writes its
prompt. Its first turn runs at once, and the person finds the Session in the
Agent's Session list. A custom agent named in the call becomes the
Session's `agent` setting before the prompt; a name the Agent does not have
fails the run before its prompt.

### Schedules

A schedule is a cron expression of five fields (minute, hour, day of month,
month, day of week), the IANA timezone it is read in, a title, a prompt of
up to 4000 characters, and optionally a custom agent. At each time, the
gateway opens a Session titled with the title and the run's local date and
time, such as `Nightly steward · 2026-03-02 23:00`, and sends the prompt.

- The schedules live on the Agent's Sandbox, so they outlive the gateway and
  the Agent's pod. An Agent keeps at most 32.
- The gateway runs them while it runs. A time at which it was not running is
  skipped, not made up later.
- Run one gateway replica: two would each open a Session at every time.
- The tools need no approval: a schedule only opens Sessions of the Agent
  that made it.

## Chat channels

A [Claude Code channel](https://code.claude.com/docs/en/channels) is a plugin
that brings messages of a chat service, such as Telegram, into a Session and
lets Claude answer there. The gateway keeps one Session of an Agent open for
its channels, so messages arrive whether or not anybody has aos-ui open:

```bash
kubectl -n agents annotate sandbox my-agent \
  harness-gw.dev/chat-channels="plugin:telegram@claude-plugins-official"
```

- The value lists channels as Claude Code's `--channels` does, separated by
  spaces.
- Install each channel's plugin in the Agent's home, with the
  [channels mod](https://github.com/AlmogBaku/claude-public-channels), version
  0.3.2 or later, which delivers the messages. Set up a plugin that is not from
  a marketplace with the mod's `wrap.mjs`.
- The Session is titled `Chats`, and is listed from its first message on. The
  gateway records it in the `harness-gw.dev/chat-session` annotation and opens
  it again after a restart of the gateway or the pod. Delete it, and the
  gateway makes a new one.
- Everybody who writes shares that Session. Limit who may write in the
  channel's own settings.
- The Agent's other Sessions do not start its channels, so they do not have
  the channels' tools.
- While the gateway or the pod is down, no message arrives. Whether the chat
  service delivers it later is up to the channel.
- After Stop, messages wait until somebody writes in the Session.
- aos-ui shows a message that arrives only once the Session is loaded again,
  and with the text Claude Code puts around it.
- A changed list applies within 30 seconds of the Session's turn ending. Without
  the annotation, the gateway closes the Session and keeps it stored.

## Create an Agent

With `runtime.template` set, the tool `create_agent` creates an Agent from a
name, a description and starting files.

- The person approves every call, in the turn that made it, whatever Claude
  Code's permission mode. Claude Code may ask first under its own permission
  rules. When no turn of the person's runs, as for a subagent that works on
  after its turn, the call is refused.
- The gateway creates a Sandbox with the template's pod template, volumes and
  service, labelled and named as an Agent, and waits up to 5 minutes for it to
  turn ready. Nothing in the call can change the image, the resources or the
  environment.
- The starting files go into the new Agent's home through sandboxd's file
  service. A path is relative to the home, and an existing file is never
  overwritten. Starting files are the way to give the Agent its
  `CLAUDE.md`, `.claude/settings.json`, custom agents in `.claude/agents/`
  and skills in `.claude/skills/`.
- The new Agent records the Session that created it, which aos-ui shows as
  the Agent's creator.

The gateway deletes no Agent. To remove an Agent, delete its Sandbox.

### The creator Agent

aos-ui's New Agent opens a Session on the creator Agent: the Sandbox
annotated `harness-gw.dev/role: creator`, which aos-ui keeps out of the
roster. `agents.yaml` holds one. Give it aos-ui's agent creator skill, which
interviews the person and then calls `create_agent`:

```bash
# The Agent's pod has its Sandbox's name.
kubectl -n agents exec agent-creator -- mkdir -p /home/agent/.claude/skills
kubectl -n agents cp /absolute/path/to/aos-ui/shared/agent-creator \
  agent-creator:/home/agent/.claude/skills/aos-agent-creator
```

## The connection to an Agent

The gateway opens one connection to an Agent when it first needs it, and
keeps it open. It asks sandboxd to start `runtime.command` in
`runtime.folder`, sends `runtime.sandboxd.tokenFile`'s token, and speaks ACP v2
over the program's stdin and stdout. A connection that fails is tried again
with backoff. The token file is read again for every connection.

When the connection drops, sandboxd stops the program, and a turn ends with
it: the turn fails with `HGW_CONNECTION_INTERRUPTED`, and a gateway restart
ends every running turn the same way. The next prompt starts the program
again. The Session itself is stored, so nothing but the running turn is lost.

## Sessions and history

- Sessions are the agent's. claude-agent-acp stores them in Claude Code's
  directory in the Agent's home. Its Session list holds only Sessions with a
  stored message, so a Session nobody prompted is not listed, and the gateway
  closes it when it is discarded.
- An open Session's history comes from what the agent sent when the gateway
  opened it, kept current from then on. A closed Session's history comes from
  the agent's stored-Session read (`_session/read`, which claude-agent-acp
  advertises at `initialize`), which opens nothing. The gateway keeps that
  read for a minute, so the Session's later history pages reuse it. An agent
  with no such read reports history unavailable for a closed Session.
- The gateway closes an open Session on its agent 15 minutes after the gateway
  last used it, unless someone has it open, a turn or other work of the agent's
  runs in it then, it listens to [chat channels](#chat-channels), or a timer
  set inside it may still start a turn. The gateway
  knows Claude Code's timers by their tools: it keeps a Session for 7 days
  after `CronCreate`, and for 2 hours after `ScheduleWakeup`.
- A turn the agent starts by itself in an open Session, as such a timer does,
  streams to whoever has the Session open, with its approvals and questions,
  and can be stopped. With nobody there, it runs, and a question waits until
  someone opens the Session. Such a timer ends with the agent's program, so
  work that must outlive a gateway restart belongs in a
  [schedule](#schedules).
- Edit and Retry go through `session/rewind`, to the point the agent reported
  before that message. A message the agent reported no point for refuses its
  Edit and Retry with `HGW_REWIND_CONFLICT`. claude-agent-acp reports none for
  a Session's first message, so only a later message can be edited.
- An invitation resolves to the Session titled `aos-invite:<ref>` in the
  agent's Session list. When there is none, the guest's first Send creates it
  under that title, if the agent advertises `title` at `initialize`. The
  invitation's instruction goes into that Session's system prompt, appended to
  Claude Code's own, when the agent advertises `systemPrompt` at
  `initialize`. claude-agent-acp advertises both. Two Sessions with one
  invitation's title answer unavailable.
- A fork goes through `session/fork`. The gateway then closes the fork, which
  stays stored.
- A compaction shows in history. Its id after the Session is opened again
  differs from the id it had live.
- A subagent's work shows as a child Session. Its history is held only while
  its parent Session is open.
- The gateway follows no work past its turn. A subagent or a process the agent
  keeps running after the turn ends is not listed as the Session's background
  work. Such work keeps the Session open on the agent.

## Attachments

A prompt takes images, PDFs and other files: at most 16, and 25 MiB together.

- An image (PNG, JPEG, GIF or WebP), a PDF, and a text file of up to 100 KiB go
  inside the prompt, up to 20 MiB of them.
- Any other file is written to `.harness-gw/attachments/` in the Agent's home,
  and the prompt links to it for Claude to open. So is one of a kind the agent
  does not advertise in its prompt capabilities at `initialize`. This needs
  `runtime.folder` to be sandboxd's `--root-dir`, as in the reference image.
  The gateway never deletes these files.
- History shows an image as an Artifact and any other attachment by its name.
  Claude Code stores no name for an image, so history calls it `image.png`.
- A message with attachments refuses its Retry, and an Edit that attaches
  nothing new, with `HGW_REWIND_CONFLICT`: the agent does not return every
  stored file, so the gateway cannot send them again.
- A guest's attachments are not supported.
- A message sent into a running turn carries text only.

## Session options

The agent's config options are the Session's settings. The `model` option is
the model, and the `thought_level` option is the effort, offered for the
current model only. Every other option the agent sends, such as the mode or a
custom agent, is a Session setting, up to 32 of them. For a closed Session, the
gateway reads them with `session/options`. A custom agent is a file in
`.claude/agents/` in the Agent's home; a Session opened after the file is
there offers it as the `agent` setting.

Claude Code's approvals offer every choice it names, such as each mode a plan
may continue in, and show the plan, the diff or the arguments they are about;
the gateway's own approval of a new Agent offers once and deny. Claude Code's own permission mode, set
in its settings in the Agent's home or picked as the mode setting, decides
which tools ask. A question the agent asks with a form shows as a question; a
question that asks the person to open a URL is cancelled.

## MCP Apps

The agent holds the connection to its MCP servers, so the gateway asks it for
a tool's page and passes it the page's own calls. This needs an agent that
advertises `_meta.mcpApps` in its capabilities, the contract of
[claude-agent-acp #1718](https://github.com/agentclientprotocol/claude-agent-acp/pull/1718)
and
[codex-acp #813](https://github.com/agentclientprotocol/codex-acp/pull/813):
`_session/mcp/tools/list`, `_session/mcp/resources/read`,
`_session/mcp/tools/call` and `_meta.mcpApp` on a tool call. With any other
agent, a tool with a page shows as an ordinary tool call.

- The page and its calls need the Session open on the agent, so the gateway
  opens it for them. After a gateway restart, the first history page that holds
  an MCP call opens its Session too, to learn which tools have a page.
- A page calls only the tools of its own server, and none it is hidden from.
  Claude does not see the call, but the agent decides it as Claude's own: the
  permission rules apply, and where they ask, the operator gets the approval in
  the Session, between turns too. The call waits five minutes for the answer.
- A page gets no `domain` of its own and reads no files, and cannot give the
  model context (`ui/update-model-context`).

## Capability limits

- Artifacts the agent publishes, file reads and voice are unavailable. The only
  Artifacts are the images a prompt attached.
- A steer is a prompt sent while the turn runs. Claude reads it after the tool
  call it is in, and the gateway reports `queued` when that takes over a second.
- Session archive is unavailable.
- Session pins and read state are the gateway's own, shared by everyone who
  uses the Agent. Claude Code's own apps neither show nor change them. A turn's
  end marks its Session unread and viewing it marks it read. The gateway stores
  a change of read state five seconds later, so a crash can lose the last ones.
- A turn ends with its connection; see
  [The connection to an Agent](#the-connection-to-an-agent).
- An Agent whose Sandbox is not `Ready` is still listed, and its Sessions
  answer unavailable until it is. While the Kubernetes API is down, the
  runtime reports unavailable.

## Verify

```bash
bunx vitest run src/adapters/acp
```

The tests run both contract suites against an in-memory ACP agent, sandboxd's
process service and file service against fakes of them, and the Agent list,
Agent creation and schedules against a fake Kubernetes API. Live acceptance needs a
cluster, an Agent image and a real Claude credential.
