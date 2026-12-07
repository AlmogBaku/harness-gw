# Tailscale

The gateway can run an embedded Tailscale node and give each listener a
**tailnet path** beside its **direct path**:

- The **direct path** is the listener's own port (`listen`, `guest.listen`).
  It always exists, reads no Tailscale identity headers, and on the operator
  listener gives every request the shared principal `operator`. Whatever sits
  in front of it is your own reverse proxy.
- The **tailnet path** exists when the listener's `tailscale.<listener>.mode`
  is `serve` (the tailnet) or `funnel` (the tailnet and the public internet).
  On the operator listener it identifies each operator as the principal
  `operator:<login>`: every tailnet login, or, with
  `tailscale.operatorCapability` set, only a login granted that app
  capability.

The fields are in [configuration](configuration.md#tailscale). This page is
what the tailnet needs. The library, `libtailscale.so`, ships in the image and
sits beside `harness-gw` in the release archive; keep the two files together.
Mount the state directory (`tailscale.stateDir`) and
the auth-key file (`tailscale.authKeyFile`) however you run the gateway: the
directory must be writable by the gateway user and survive restarts, and the
key file owner-only. The examples use the tailnet `tail1234.ts.net`, the
node `aos`, the login `dana@example.com`, and the capability
`example.com/cap/aos-operator`.

On a personal tailnet nothing in the tailnet policy file needs to change:
sign the node in ([Approve the node](#approve-the-node)), turn on HTTPS
([3](#3-turn-on-https)), and leave `operatorCapability` out. Steps 1 and 2 are
for a tailnet shared with other people.

The node's name is `tailscale.hostname`, or, when that is absent, the machine's
hostname with `-harness-gw` added, such as `build-01-harness-gw`. In a container on a bridge
network the machine's hostname is the container id, so name the node there:
set `tailscale.hostname`, or give the container a hostname (Compose
`hostname:`).

## 1. Tag the node, if you want to

The node asks for no tag. It joins the tailnet as whoever signs it in, or with
the tags of the auth key it signs in with, so a personal tailnet needs no
`tagOwners` entry. Clients find gateways without one: the aos-ui app asks each
device on the tailnet for `/api/v1/healthz` and keeps those that answer
`service: "harness-gw"` ([protocol](protocol.md#http-api)).

An admin may still tag the node, so that a tag rather than a person owns it,
and name the tag in grants and node attributes. Give the tag owners in the
tailnet policy file, then either:

- **Auth key.** Create the key as a tagged key (reusable or not, as you
  prefer), write it to an owner-only file, and name it in
  `tailscale.authKeyFile`. The key's tags govern; an untagged key joins the
  node as the key owner's device.
- **Admin console.** Sign the node in, then edit its tags in the admin console.

The examples below use `tag:harness-gw` where a tag is wanted; any tag works.

## 2. Grant the operator app capability, on a shared tailnet

Without `tailscale.operatorCapability`, every tailnet login the policy lets
reach the node is an operator. That fits a personal tailnet, where that is you
alone. On a tailnet shared with other people, set the key and grant the
capability to the people who operate this gateway:

```json
"grants": [
  {
    "src": ["dana@example.com"],
    "dst": ["tag:harness-gw"],
    "ip": ["443", "8443", "10000"],
    "app": { "example.com/cap/aos-operator": [{}] }
  }
]
```

With the key set, a login that reaches the gateway without the grant is
refused 403 `forbidden`. With it or without it, a request with no login (a
tagged device, or anyone through Funnel) is refused 401 `unauthenticated`, and
`/api/v1/healthz` and `/api/v1/mcp-apps/keys` stay open. Serve forwards the capability header only when
the key is set. It removes any identity header a client sends before it sets
its own, and only the node can reach the endpoint that reads them.

## 3. Turn on HTTPS

Serve and Funnel need HTTPS certificates: in the admin console, under DNS,
enable MagicDNS and HTTPS certificates.

## 4. Allow Funnel, if a listener uses it

A listener in `funnel` mode needs the `funnel` node attribute for the node:
its tag, or, for an untagged node, the login that owns it:

```json
"nodeAttrs": [
  { "target": ["tag:harness-gw"], "attr": ["funnel"] }
]
```

Funnel reaches the public internet with no login, so an operator listener in
`funnel` mode answers every Funnel request 401; it suits the guest listener,
whose guests use invitations.

## Approve the node

A node with no auth key, or one whose key was refused or has expired, waits
for a person to sign it in. The gateway logs its sign-in URL
(`tailscale.sign_in_required`) and offers it in two ways, both on the
operator listener:

- **CLI.** On the gateway's host, `harness-gw tailscale login --config
  <path>` (in the image: `docker exec <gateway> harness-gw tailscale login`,
  which finds the configuration through `HARNESS_GW_CONFIG_FILE`) prints the sign-in link, reads the node's state every 2 s until it
  is on the tailnet, and then prints its address, such as
  `https://aos.tail1234.ts.net`. A node that already runs prints its address at
  once; a configuration with no node fails with a hint to add the `tailscale`
  block. `harness-gw tailscale status --config <path>` prints the state once,
  and fails only when the gateway is unreachable. Both read the configuration
  file the flag or `HARNESS_GW_CONFIG_FILE` names, never a discovered one, and
  ask the gateway on the operator listener's direct port (`listen`), over
  loopback.
- **Workspace.** aos-ui reads the state (`GET /api/v1/tailscale`,
  [protocol](protocol.md#tailscale-node-state)) through the SDK client's
  `tailscale()` and shows a notice with the sign-in link while the node waits
  for one.

The node's state is one of:

| `state`       | Means                                                                                              |
| ------------- | -------------------------------------------------------------------------------------------------- |
| `off`         | No `tailscale` block, or no listener on the tailnet: no node runs                                  |
| `starting`    | The node is starting, needs a login with no sign-in URL yet, or is getting its HTTPS certificate   |
| `needs_login` | The node waits at `loginUrl`, the https sign-in URL it returned                                    |
| `running`     | The node is on the tailnet at `url`                                                                |
| `failed`      | The node could not start, or three status reads in a row failed; `error` says why                  |

A `failed` node whose status reads answer again returns to the state they
show. The gateway reads the node's status every second for as long as it
runs. `error` is one short line with the auth key and the LocalAPI credential
masked.

### If the device is removed or signed out

If someone removes the gateway's device in the Tailscale admin console, its
key expires, or it is logged out, the gateway notices within a few seconds.
It logs `tailscale.node.signed_out`, asks the node for a new sign-in link,
and logs that link (`tailscale.sign_in_required`). The node's state becomes
`needs_login` again, so the workspace notice and
`harness-gw tailscale status` show the link. No restart is needed.

Once someone signs in with the link, the gateway resumes by itself: it sets
the Serve configuration again, gets the HTTPS certificate, and reads as
`running`. A removed device comes back as a new device, possibly under a new
address (such as `https://aos-1.tail1234.ts.net`). The gateway then accepts
the new origin in place of the old one, but update any bookmarks, the web
app's own origin configuration, and tailnet policy that names the old device.

### Who may approve it

Whoever opens the sign-in link chooses the tailnet the gateway joins, and the
node joins it as their device. That is acceptable because the operator
listener's direct path already gives every request full operator access, and
the tailnet path gives it only to logins the tailnet policy lets reach the
node, and, with `operatorCapability` set, only to those granted it.
The guest listener never offers the link: the route answers 404 there.

## How the node runs inside the gateway

- **On its own thread.** Every libtailscale call runs on a worker thread
  (`src/tailscale/worker-library.ts`, `library-worker.ts`), never on the thread
  that serves the listeners. A call that blocks holds the worker alone: the
  gateway treats it as failed after 15 s, longer than the library's own 10 s
  bound on a status read, and keeps answering requests. At shutdown the
  gateway waits up to 2 s for the node to close, then ends the worker, whatever
  call it is in.
- **Signal handlers kept.** Loading libtailscale starts the Go runtime, which
  adds `SA_ONSTACK` to every signal handler already installed. One of them is
  the handler JavaScriptCore suspends threads with for garbage collection; on
  Bun's alternate signal stack it then never completes, and the process stops
  seconds later. So on Linux the gateway reads every handler before it loads
  the library and, for each handler Go left in place but changed the flags
  of, restores the flags it had (`src/tailscale/library.ts`). A signal Go
  installed its own handler for keeps Go's.

## What the node serves

| Port    | When                           | `/api/v1/`                    | Everything else                      |
| ------- | ------------------------------ | ----------------------------- | ------------------------------------ |
| `443`   | the operator listener is on    | the operator tailnet endpoint | `operator.web`                       |
| `10000` | the guest listener is on       | the guest listener's port     | `guest.web`                          |
| `8443`  | any listener is on the tailnet | —                             | `operator.web` (the MCP App sandbox) |

A listener on the tailnet adds its own origin, `https://aos.tail1234.ts.net`
or `https://aos.tail1234.ts.net:10000`, to its origin policy. List the same
origins in the web app's own configuration.

## Risks

- libtailscale states no support level; the image and the release
  archive pin one commit.
- The node runs inside the gateway process: a crash in it stops the gateway. A
  call that blocks stops only its worker thread.
- The operator tailnet endpoint trusts the identity headers because it listens
  on loopback inside the gateway's own network namespace. Where the gateway
  shares the host's network, every local process can reach it and claim any
  login, just as every local process already reaches the direct port as the
  shared `operator`.
