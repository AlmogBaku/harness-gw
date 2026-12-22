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
                       └──Kubernetes API: list and watch Sandboxes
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
namespace with one Agent (`agents.yaml`), and the gateway (`gateway.yaml`).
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
| The gateway's Role          | `get`, `list` and `watch` on `sandboxes` in the Agents' namespace. No pods, no Secrets, no other namespace.                             |
| `sandboxd-from-gateway`     | A NetworkPolicy: only the gateway's pods reach an Agent's sandboxd port. Every other way in is closed.                                  |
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
- To add an Agent, apply another Sandbox like the one in `agents.yaml`. The
  gateway watches the namespace, and the Agent appears without a restart.
- Agents are read-only in the catalog: a rename, icon, order or archive is
  refused, as `docs/protocol.md` describes for an Agent update a runtime does
  not support.
- Delete the pod and agent-sandbox starts a new one on the same volume, with
  the Agent's home and its Sessions. Delete the Sandbox and the Agent goes
  away; what becomes of its volume is agent-sandbox's choice.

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
  last used it, unless a turn or other work of the agent's runs in it then.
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

## Session options

The agent's config options are the Session's settings. The `model` option is
the model, and the `thought_level` option is the effort, offered for the
current model only. Every other option the agent sends, such as the mode or a
custom agent, is a Session setting, up to 32 of them. For a closed Session, the
gateway reads them with `session/options`. A custom agent is a file in
`.claude/agents/` in the Agent's home; a Session opened after the file is
there offers it as the `agent` setting.

Approvals offer once, always and deny. Claude Code's own permission mode, set
in its settings in the Agent's home or picked as the mode setting, decides
which tools ask. A question the agent asks with a form shows as a question; a
question that asks the person to open a URL is cancelled.

## Capability limits

- Prompts carry text only. Attachments, Artifacts, file reads, MCP Apps,
  voice and steering are unavailable.
- Session pins, archive and read state are unavailable.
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
process service against a fake of it, and the Agent list against a fake
Kubernetes API. Live acceptance needs a cluster, an Agent image and a real
Claude credential.
