# T3 Connect

T3 Connect uses Clerk for cloud identity. The relay manages environment links,
credentials for reaching environments, and managed tunnel allocations. After
bootstrap, clients send application traffic through the environment's tunnel
hostname; the relay Worker does not proxy their HTTP or WebSocket sessions.
The one exception is automation webhooks: the relay forwards
`/v1/hooks/:environmentId/:hookId/:token` to the environment's tunnel so
senders get a stable URL. It keeps bodies and tokens out of its traces and
leaves token and signature verification to the environment
([forwarder](../../infra/relay/src/hooks/HookForwarder.ts)).

By default the forwarder stores nothing. An environment can opt in to having
the relay hold requests while it is offline
(`hold_webhooks_while_offline` on its link). Only then does the relay store the
raw request, including the hook token in the path, in a Durable Object for
that environment, with SQLite storage. The object pushes held requests back
through the tunnel from its alarm, oldest first, and backs off while the
environment stays away. When the tunnel reconnects, the environment asks the
relay to deliver right away. Requests are deleted once the environment
answers, after 24 hours, or when no user has the environment linked. The relay
still never checks the token; delivery goes through the same environment route.
Every forward carries `x-t3-relay-delivery-id`, so a request that reached the
environment before a timeout and is delivered again later runs once
([inbox object](../../infra/relay/src/hooks/HookInboxObject.ts)).

A Durable Object, not Postgres or Queues, because held requests are write-once,
read-once bodies of up to 1 MiB that need per-environment order, caps, and
retry timing. Queues cap messages at 128 KB and cannot hold one environment's
requests back while it is away.

Clerk, deployment, and native authentication setup live in the
[Connect setup runbook](../operations/connect-setup.md).

## The relay is a trusted broker

An authenticated cloud user still needs an active environment link. The relay
asks that environment to mint a one-time bootstrap credential bound to the
client's DPoP key. The client exchanges it directly with the environment for an
[environment session](./environment-auth.md). The relay never receives that
session token, and possessing the bootstrap credential alone does not permit
redeeming it without the client's private key.

Both sides authenticate this exchange. The environment accepts only bounded,
replay-guarded relay proofs for its own identity, linked user, and requested
operation. Signed environment responses bind the result to the request nonce;
mint responses also bind the credential to the client proof key. The relay
verifies those bindings before returning a credential. This prevents a different
process behind the tunnel from impersonating the linked environment. The checks
meet in the
[environment link service](../../apps/server/src/cloud/CloudLink.ts) and
[relay connector](../../infra/relay/src/environments/EnvironmentConnector.ts).

The relay holds the signing authority for mint requests. DPoP protects an honest
exchange from credential reuse; it does not make a compromised relay signing
key harmless. Keep that trust assumption explicit when changing the protocol.

Key agreement on each network hop is that hop's TLS, and signatures are
classical; the [encrypted session](#managed-routes-carry-an-encrypted-session)
runs inside those hops. The connector starts cloudflared in its post-quantum mode unless the
server's environment sets `TUNNEL_POST_QUANTUM` itself, so the tunnel refuses a
classical handshake with the edge instead of keeping P-256 as a fallback
([command builder](../../apps/server/src/cloud/tunnelConfinement.ts)). That
mode narrows the key-exchange list only; QUIC and HTTP/2 both keep working.
Clients and the server's outbound requests use their platform's TLS. Clients
sign DPoP proofs with ES256, so replacing it needs every client and server
version to follow. Relay and environment JWTs are Ed25519 between the relay and
the server ([`relayJwt.ts`](../../packages/shared/src/relayJwt.ts)), so
replacing it moves those two together.

Managed tunnels expose only a validated loopback HTTP origin. Link proof checks
reject forwarded authority headers, and the relay resolves endpoints from its
own managed allocations rather than a caller-supplied URL. Health and mint
requests must not follow redirects. These restrictions keep endpoint discovery
from turning into arbitrary relay egress or exposing another service on the
environment host.

## Managed routes carry an encrypted session

The relay and the tunnel edge both end TLS, so each hop alone lets them read
what passes. A client on a managed route therefore opens the server's encrypted
socket and sends its ordinary login inside the handshake
([session mode](../../apps/server/src/e2e/E2eSocket.ts)). RPC, HTTP, uploads
and media then reach the relay as ciphertext. Nothing is enrolled and nothing
is set up; the server setting `"e2eSocket": false` turns the route and its
`e2eSession` capability off.

What this protects, between an updated client and an updated server:

- A relay or edge that only reads or records sees ciphertext.
- A recording stays closed to a later quantum computer: protocol version 2 adds
  ML-KEM-768 to X25519 and mixes both secrets into one key derivation
  ([pattern](../../packages/shared/src/e2e/noise.ts)). Enrolment stays on
  version 1.
- Two peers that can both run version 2 cannot be held on version 1. The
  client's offer is part of the handshake prologue, the server's newest version
  comes back sealed in message 2, and each side drops a peer that could have
  run a newer one. A later version has to keep both bindings.
- The carrier cannot move a client to plaintext, on its first connection or
  later (below).
- A device paired from a link or QR code that carries the server's key (`sk`)
  checks the first handshake against it, so its first connection is
  authenticated too ([check](../../packages/client-runtime/src/connection/onboarding.ts)).

What it does not protect:

- A device that reaches an environment without a keyed pairing link (only T3
  Connect sign-in on a new device or an older link) trusts whoever answers its first
  handshake. The client remembers the server key it first sees and refuses a
  different one later. Its login cannot be replayed (below), but an active
  carrier can answer that first handshake itself. Static keys authenticate with
  X25519 alone, so the quantum protection covers recordings, not a live
  impersonation.
- The relay holds the signing authority for logins, so its operator can mint a
  login of its own and connect as a client.
- Sign-in and ticket requests, the public descriptor, Device panel streams, the
  server browser preview (`plainConnection`), and Link stay outside
  the session, as do sizes and timing.

An enrolled device with require mode closes the first two and has to stay
available. Require mode is the only thing that locks an owner out: damaged key
files lock the server only when require mode was on
([store](../../apps/server/src/e2e/E2eDeviceStore.ts)).

### No way back to plaintext through the carrier

Everything that could tell a client to drop the encryption reaches it through
the relay: the descriptor, a refused or cut socket, a refused login. So a
managed route has no unencrypted form of its own, from the first connection on
([policy](../../packages/client-runtime/src/e2e/client.ts)); the `e2eSession`
capability does not decide it. A failed encrypted socket fails the connection,
and when the environment still answers the failure carries `plaintextOffer`.
An older server therefore needs the user's choice below before a device can
reach it, and says it needs an update. These failures are never `unsupported`,
which would switch the environment off and hide the choice; the carrier can
send them. A browser without site storage can use a direct route but cannot
connect through T3 Connect.

The one way past it is the user's `PlaintextChoice`, stored on the device and
bound to the tunnel's host. With it the client still tries the encrypted socket
first and connects without it only when that fails; an encrypted connection
that opens takes the choice back. The plaintext socket's
DPoP proof carries the claim `t3plain`. The phone saves no launch hint from such
a socket. The updater for an outdated host opens a bare plaintext socket, so it
needs that choice already made for the same address; it offers none itself.

The server holds the other half. A proof key that has logged in inside a
handshake is refused on the plain RPC socket at the same address unless its
proof carries that claim, and both outcomes are logged
([check](../../apps/server/src/auth/EnvironmentAuth.ts)). The claim is signed by
the device, so the carrier cannot add it. This memory lasts as long as the
server process, and it is keyed by the address the proof names, so each LAN or
tailnet address a client has reached encrypted counts on its own. The client
rule is the guard; the server rule catches a client that breaks it.

The LAN and tailnet routes a client learns over T3 Connect sign in with the
same credential and open the same encrypted socket. No relay carries them, so
until the client has reached the server encrypted the server's own descriptor
decides, and a failed socket connects as before; after that they follow the
rules above ([notes](first-contact-notes.md)).

### The login belongs to one handshake

Message 3 is encrypted to whoever answered message 2, which on a first
connection may be the carrier with a key of its own. The login it carries is
therefore useless anywhere else: its DPoP proof names the encrypted socket and
the handshake's transcript hash, the server refuses any other proof there, and
a proof that names a handshake is refused on `/ws`
([login check](../../apps/server/src/e2e/E2eSessionLogin.ts)). Only DPoP-bound
logins can do this, so no other kind is accepted inside a handshake.

## A link outlives a connector process

CLI authorization, desired exposure, and a running connector have different
lifetimes. Linking can record intent while the server is stopped. Startup
reconciles that intent. CLI logout removes the stored cloud credential and
disables exposure without uninstalling the environment's background service.

Managed allocations belong to a user/environment pair. Provisioning checkpoints
external tunnel and DNS resources so retries can reconcile partial work. A
normal shutdown of a CLI-managed link releases its tunnel to avoid paying for
an idle resource, retaining the hostname reservation for the next startup.
It also retains the allocation record so the environment remains "offline"
rather than becoming "not authorized".

Two cases must retain the tunnel across shutdown. A link installed through a
client has no startup provisioning path and depends on its stored connector
token. An update handoff immediately starts a replacement server, and replacing
the tunnel would add routing propagation delay to every update. These exceptions
belong to [shutdown handling](../../apps/server/src/cloud/CloudLink.ts).

Release and unlink claim the allocation generation before deleting external
resources. A delayed cleanup must not delete a tunnel reused by a concurrent
restart or relink. Unlink commits authorization revocation before external
teardown, because a database failure must leave the active link usable. Failed
teardown retains enough state to retry. See the
[managed endpoint lifecycle](../../infra/relay/src/environments/ManagedEndpointProvider.ts).

## Idle tunnels are reclaimed and recovered

Cloudflare bills a tunnel whether or not a connector is attached, so a laptop
that sleeps with a linked environment leaves a paid tunnel behind. The relay's
five-minute maintenance job can reclaim those tunnels. `RELAY_TUNNEL_CLEANUP_MODE`
selects `off`, `dry-run`, or `enabled`, with `off` as the default. The mode is
read at deploy time, so changing it means a relay deploy, not a variable flip.
A candidate is a same-stage tunnel that Cloudflare reports down for at least
five minutes, or one that never connected and is at least an hour old. The
longer grace for never-connected tunnels covers a pairing still in progress.

Cleanup deletes only tunnels whose host has registered recovery. Allocations
without recovery registration belong to hosts that cannot replace a deleted
tunnel and are left alone. Allocations with no recorded tunnel ID, or a
different tunnel ID, are skipped because a provision may own them. A tunnel with
no allocation row at all is counted as `skippedOrphan` and never deleted: there
is no row to lock, so a relink that adopts it by name could race the delete.
Clear those by hand. Each sweep is bounded: at most ten list requests, 100 deletions, a
two-minute deadline, and an early stop on a Cloudflare rate limit. Each sweep
starts one budget further along the candidate list, so a block of deletes that
keep failing cannot starve the tunnels listed after them. See the
[reaper](../../infra/relay/src/environments/ManagedEndpointReaper.ts).

A host registers recovery at startup by sending its tunnel ID and loopback
origin with a short-lived signature from the environment key. Registration
touches Cloudflare only when the local host or port changed, and once per
existing allocation on the first registration after the upgrade because the
stored origin is empty. First registrations are jittered so an auto-update wave
does not hit the relay at once. The host stores a confirmed-origin marker with
the connector config, and a later boot starts the connector before registration
only when that marker matches the current config and port. If registration
cannot reach the relay for ten minutes, the host starts its stored config anyway
and keeps registering in the background until it can reconcile the origin.
If the connector exits, or `cloudflared` reports repeated tunnel
rejections, the host asks the relay for a replacement, at most once every two
minutes. The relay
provisions under the same allocation, so the hostname and DNS record survive
and clients keep their bindings. Every mutation on an allocation bumps its
`generation`, and deletion locks the row at the generation it claimed, so a
host that reconnects mid-sweep wins.

## The relay client follows the server's pin

The host runs `cloudflared` pinned by `CLOUDFLARED_VERSION` in
[`relayClient.ts`](../../packages/shared/src/relayClient.ts), and bumping it there
(version, URLs, and checksums) is the whole release step. A linked host that
starts a server with a new pin keeps its connector up on the newest older managed
release, installs the pinned one in the background, then starts a second
connector on it for the same tunnel. The old connector stops only after the new
one registers, so the swap never takes the host off the relay. If the new one
fails to spawn, the old one keeps serving and the install retries later. A host
with no relay client installs one first. A `cloudflared` on `PATH` or an explicit `T3CODE_CLOUDFLARED_PATH` is the
user's choice and is never replaced, since linking asks before downloading.

Once the pinned release registers a connection, managed releases older than the
pin are deleted except the newest of them. That one, and any newer release, can
belong to another server sharing the same T3 home, such as a rollback after a
failed update, which could not run again without it.

The version comes from running `cloudflared version`, not from the folder name.
Connectors from before `--no-autoupdate` replaced themselves in place, so a
managed folder can hold another release. Such a binary still runs as a fallback
while the pin installs. Every binary needs `CLOUDFLARED_MIN_VERSION`, the oldest
release that accepts every flag the connector is started with. Raise it whenever
a new flag is added.

## OAuth traps

Interactive clients and the headless CLI use the same Clerk application but
different credentials. The relay accepts both session-template JWTs and CLI
OAuth tokens; requiring a JWT template for the CLI would reject valid logins.
The CLI is a public OAuth client using PKCE and stores no client secret.

Loopback CLI authorization starts on the hosted `/connect` page so sign-in
completes before entering Clerk's authorize endpoint. Sending a signed-out
browser straight to that endpoint loses the authorize parameters during the
sign-in redirect. The [shared flow](../../packages/shared/src/connectAuth.ts)
preserves PKCE and state for the loopback callback.

SSH and headless sessions use Clerk's OAuth device authorization grant because
the browser cannot ordinarily reach a listener on the remote machine. The CLI
polls Clerk's token endpoint directly while the user approves a short code on
Clerk's hosted device page; the hosted app plays no part and there is no
redirect URI or PKCE. The grant must be enabled on the CLI OAuth application
or the device endpoint returns an error before any prompt is shown.
