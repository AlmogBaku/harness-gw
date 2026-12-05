# Tailscale

The gateway can run an embedded Tailscale node and give each listener a
**tailnet path** beside its **direct path**:

- The **direct path** is the listener's own port (`listen`, `guest.listen`).
  It always exists, reads no Tailscale identity headers, and on the operator
  listener gives every request the shared principal `operator`. Whatever sits
  in front of it is your own reverse proxy.
- The **tailnet path** exists when the listener's `tailscale.<listener>.mode`
  is `serve` (the tailnet) or `funnel` (the tailnet and the public internet).
  On the operator listener it identifies each operator: a login with the
  operator app capability is the principal `operator:<login>`.

The fields are in [configuration](configuration.md#tailscale). This page is
what the tailnet needs. Mount the state directory (`tailscale.stateDir`) and
the auth-key file (`tailscale.authKeyFile`) however you run the gateway: the
directory must be writable by the gateway user and survive restarts, and the
key file owner-only. The examples use the tailnet `tail1234.ts.net`, the
node `aos`, and the capability `example.com/cap/aos-operator`.

## 1. Tag the node

Give the gateway a tag, so it is a server rather than a person's device and
clients can find it. In the tailnet policy file:

```json
"tagOwners": {
  "tag:harness-gw": ["autogroup:admin"]
}
```

Create the auth key the gateway signs in with as a tagged key for
`tag:harness-gw` (reusable or not, as you prefer), write it to an owner-only
file, and name it in `tailscale.authKeyFile`. Without an auth key the gateway
logs a sign-in URL (`tailscale.sign_in_required`) and waits; tag the node from
the admin console after signing in.

## 2. Grant the operator app capability

A tailnet login is an operator only with the operator app capability. Grant it
to the people who operate this gateway:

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

A login that reaches the gateway without the grant is refused 403
`forbidden`; a request with no login (a tagged device, or anyone through
Funnel) is refused 401 `unauthenticated`. Serve removes any identity header a
client sends before it sets its own, and only the node can reach the endpoint
that reads them.

## 3. Turn on HTTPS

Serve and Funnel need HTTPS certificates: in the admin console, under DNS,
enable MagicDNS and HTTPS certificates.

## 4. Allow Funnel, if a listener uses it

A listener in `funnel` mode needs the `funnel` node attribute for the
gateway's tag:

```json
"nodeAttrs": [
  { "target": ["tag:harness-gw"], "attr": ["funnel"] }
]
```

Funnel reaches the public internet with no login, so an operator listener in
`funnel` mode answers every Funnel request 401; it suits the guest listener,
whose guests use invitations.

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

- libtailscale states no support level; the image pins one commit.
- The node runs inside the gateway process: a crash in it stops the gateway.
- The operator tailnet endpoint trusts the identity headers because it listens
  on loopback inside the gateway's own network namespace. Where the gateway
  shares the host's network, every local process can reach it and claim any
  login, just as every local process already reaches the direct port as the
  shared `operator`.
