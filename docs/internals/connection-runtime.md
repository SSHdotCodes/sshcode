# Connection runtime

Web, the desktop renderer, and mobile share one connection owner per environment
in `packages/client-runtime`. Platform code supplies storage, credentials, network
signals, and application lifecycle events. React views consume the runtime.
Keeping retries and session lifetime here prevents competing reconnect loops when
several views need the same environment.

## One transport retry owner

The [supervisor](../../packages/client-runtime/src/connection/supervisor.ts) owns
transport retry policy; resolving an endpoint and opening an RPC session are single
attempts. Transient failures retry with jittered exponential backoff, capped at
five minutes, that resets only after a connection stays up. Without jitter, every
client of a restarted server reconnects in the same second; with a short cap, a
client that can never connect retries all day. Offline states and authentication
failures wait for a wakeup instead of spending attempts on unchanged conditions.

A phone has to wait long for a slow link, yet a request sent while a computer was
away can hang just as long after it is back. So an attempt that hears nothing is
kept, and every address is dialed again beside it until one of them answers.

The five minutes only bound what a computer that stays off costs. The window and the
phone ask its direct addresses every few seconds, without credentials, both during such
a wait and beside an attempt that hears nothing, and dial as soon as one answers. T3
Connect is not asked: every client would keep its relay busy.

When T3 Connect itself fails, every client loses it at once, so those retries keep the
long, spread-out waits. When it answers that only the computer behind it is away, just
that computer's clients wait, and they retry in step with the outage.

Foregrounding, an explicit retry, and an offline report probe the established
session. A slow link needs a patient probe, but a path change can strand both
the probe and the first spare socket. The supervisor can try another spare
while both are silent. A pushed update can still arrive when requests cannot
get out, so a missed heartbeat matters even while the chat updates. Partial
replies still count as progress.

A long mobile suspension starts a spare immediately because the OS can kill a
socket without reporting closure. An offline report can be wrong, so a long
resume or explicit retry gets one fresh attempt even then. Further attempts
wait for a new path or a retry. Foregrounding also wakes a pending retry and
leaves an ordinary in-flight attempt alone.

The [registry](../../packages/client-runtime/src/connection/registry.ts) scopes
connections by environment. An involuntary disconnect retains the registration
and cached data. Explicit removal closes the scope and clears credentials,
projections, and platform-owned state such as drafts. Cloud-account changes apply
to relay registrations; they must not discard directly paired environments.

The desktop app registers its own server under the identity of the last launch, before the
server answers, so its saved chats show at once. Removing that registration deletes what the
window saved for it. So another identity on the same port is only accepted once the app's own
folder names it too; until then it is some other program.

## HTTP authorization

RPC sessions authenticate at socket upgrade, while HTTP requests need current
credentials from the
[authorization service](../../packages/client-runtime/src/authorization/service.ts).
Replacing a healthy socket for HTTP renewal would interrupt conversations and
change the transport generation without a transport failure. The driver renews
DPoP credentials before expiry; a live socket follows a timely renewal for the
same proof key, subject, and scopes. Changed scopes require a new connection.
Revoking any credential used by the socket closes it. Without renewal, expiry
closes the socket and the supervisor reconnects. HTTP requests and new upgrades
still require a valid token and proof.

Session listings must retain unrevoked connected sessions after credential expiry
so an open connection does not disappear from connection management. This does
not extend the credential's lifetime. New HTTP requests and socket upgrades still
require valid credentials.

## Transport health and data freshness are separate

A socket opening is insufficient evidence that the environment is usable. The
[RPC session](../../packages/client-runtime/src/rpc/session.ts) waits for the
initial server configuration before becoming ready. Shell and thread data then
have their own synchronization state. A failed shell subscription can coexist
with a healthy connection; labeling that state "reconnecting" promises a
transport retry that will never happen.

Cached projections remain readable offline. They must neither imply a live
connection nor overwrite newer live data during a reconnect. Loading and
resuming snapshots belongs to the shared state services, so every view agrees
on which data is current.

Servers that advertise `shellThreadFamilies` can omit idle subagent children from shell snapshots.
Live and queued runs, pending requests, and background work stay in the shell. The
[thread family](../../packages/client-runtime/src/state/threadFamilies.ts) fills a missing ancestor
when a nested child wakes. A lead can own thousands of finished subagents, so a view of one chat
mounts only its `newest` part, which names the older ones by id; the whole family is read when
someone opens that list, or for a queued operation. An ordinary parent transcript reads specific
linked shells as its rows need them. Code that
deletes data or a worktree checks the family or the server when a shell row is absent. A disk-cache
resume requires the same omission selection, and its completion marker unlocks the family
generation.

[Thread detail](../../packages/client-runtime/src/state/threads.ts) separates
subscription lifetime from cache lifetime. Mounted consumers share one live
stream, which stops when the last consumer unmounts; hidden mounted routes still
count. A registry-local cache retains state and its replay cursor for five idle
minutes so back navigation can resume without another snapshot download.

The desktop app adds one consumer: a
[keep-alive](../../apps/web/src/state/threads.ts) mounts every thread whose
session is starting or running, in each enabled environment. Opening a running
thread then needs no replay. The shell and detail streams are independent, so
the shell can report a stop before the detail loads or catches up. A stopped
thread stays mounted until its own stream is live and shows the stop, and the
stream then closes and saves the settled state.
Web and mobile do not keep threads alive.

Retain state and cursor together only after an update finishes. Cancellation must
not advance the cached cursor beyond the applied data, and an old scope must not
overwrite its successor's cache. Preserve pagination data on reuse, but clear
canceled loading state.

The [RPC boundary](../../packages/client-runtime/src/rpc/client.ts) resolves
requests against the current session at execution time. Durable subscriptions
follow replacement sessions. After a transport failure they wait for the
supervisor; an expected domain failure may resubscribe on the same healthy
session. Reconnection does not automatically replay mutations, whose retry and
idempotency rules belong to the operation.
