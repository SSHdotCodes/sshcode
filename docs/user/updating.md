# Updating SSHCode

The app you use and the server running your agents can be on different machines.
When a server is behind your web or desktop app, an update notice appears in the
conversation and **Settings → Connections**. Update the machine named in that
notice.

## Update everything at once

The update button at the bottom of the sidebar updates every connected machine
in one step. It updates outdated providers, then servers that are behind, then
the desktop app you are using. Servers move to the
version your desktop app is installing, or to your web app's version. A
background service stays on its current release channel. A remote desktop app
installs the latest release from its own channel. Hover the button to see what
it will update.

While it runs, the button widens to show progress. It names a machine that is
taking longer than usual, and offers **Try again** for a server that failed. Click
it to see every machine. The desktop app restarts once each server has started
its own restart, after a short countdown. Choose **Later** to keep working and
restart from the update button when you are ready. A server still restarting
finishes on its own, and the button keeps showing it after the desktop app
restarts.

Servers that download their update appear only once that version's server
downloads are on its GitHub release. Remote desktop apps do not wait for them.
Updating a server that downloads its update is not available yet: SSHCode's releases don't include the server download this needs, so run the server from a source checkout instead. The confirmation lists each machine it skips
and why, such as a machine that is offline or needs a manual update. Use the
notice or **Settings → Connections** for those.

If a desktop app restarts on its old version, SSHCode tells you the update did
not apply. It does not install that version again on its own, even when another
device asks. Use the update button on that machine to try again.

The confirmation counts the running threads that the restarts will interrupt,
and how many can resume afterwards. See **Continue chats after restarts**
below.

## Before you update

Server updates restart the connection and can interrupt active agents and
terminal commands. Saved threads, settings, and project files remain.

**Settings → General → Continue chats after restarts** is on by default.
It resumes supported active threads after an update, crash, or machine
restart. Changes are saved to connected environments that support this setting;
update older servers first. If a supported environment was offline or has a
different value, use **Apply to all** in Settings after it connects.
SSHCode must start again on that machine;
the setting does not enable automatic startup. Terminal commands may still be
interrupted, and threads without saved provider resume state need a new message.
A thread that finished its turn to wait on a monitor, subagent, or background task
is woken and told that this work stopped. A background shell, such as a dev server,
does not wake it; the thread learns about it with your next message.
A thread is not resumed while it waits for your approval, answer, or secret, or
while it is archived, snoozed, or settled. To prevent a crash loop, T3 Code pauses a
thread if three automatic resumes in a row each end within ten minutes. A longer run
resets that count. After 20 automatic resumes, the thread pauses regardless of how
long each run lasted. Choose **Continue** in **Needs you** to resume it.

Updates from the previous orchestration system preserve conversation transcripts but cannot carry
every kind of runtime history forward. Read [Threads from older SSHCode versions](./thread-migration.md)
before continuing an important older thread.

## When versions don't match

A client and server must speak the same orchestration protocol. If they do not, the connection is
refused rather than running half-upgraded:

- An app newer than the server is blocked before connecting, with a notice telling you to update
  SSHCode on the machine named in the notice.
- A server newer than your app refuses the connection with an update message.

Update the side the notice names, then reconnect.

## Update a connected server

The offered action depends on how the server runs:

| Action                     | What to do                                                                                                                                                                                      |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Update server**          | Keep the client open while it installs and reconnects. Supported background services update remotely. For a desktop-hosted server, this also closes and relaunches the desktop app on the host. |
| **Update the desktop app** | Update the desktop app on the machine running the server, then reopen it if needed.                                                                                                             |
| **Copy update command**    | Run the command in the SSHCode source checkout on the named host. It checks out that release and rebuilds; then restart the server with your usual options.                                     |

`sshcode update` is not available yet: SSHCode's releases don't include the server download this needs, so run the server from a source checkout instead.

On the host, run:

```sh
sshcode update <client-version>
```

Replace `<client-version>` with the version shown in the notice. The command
asks before restarting the background service; if you decline, run
`sshcode service restart` when you are ready. For a server you started by hand,
stop it and start it again afterwards with your usual options such as `--host`
or `--tailscale-serve`.

If the server runs from a source checkout, update it there instead: check out the
release tag (`git fetch --tags && git checkout v<client-version>`), run
`vp i && vp run build:desktop`, then restart the server.

## If an update fails

Keep the client open until it reconnects or reports a failure. A failed service
update can roll back to the previous version. If the update still fails:

1. Retry the offered action once.
2. Check that you updated the server's machine, not only the device you are using.
3. For a command-line server, stop it and relaunch the exact version shown in the notice.

Only one server can use a SSHCode home directory at a time. If startup reports that
another server owns it, stop that server before retrying, or use a separate home
directory and pair with the running server.

## Update providers

**Settings → Providers** shows provider updates for the selected environment.
Hover over **Update all** to see which connected environments and providers
it covers. Providers that only offer a manual update command are excluded.

On paired computers enrolled in automatic harness updates, each computer checks
at startup and about every 30 minutes. It updates one managed harness at a time.
Running sessions keep their current version. New sessions use the checked
release. Pinned and separate installations stay on their own paths.

If a version or startup check fails, SSHCode keeps or restores the previous
release and reports the failure. **Undo** in Providers restores the last
version on that computer and skips that release on future automatic checks.

The model picker refreshes after an update and about every 30 minutes.
The harness can offer a model before its published details arrive.

## Compare computers

In **Settings → General → Compare computers**, hover over **Mac only** to see
which Mac app or framework a tool needs. A missing portable skill counts as a
difference. Each computer uses its own native runtime.

For paired accounts, the last model you chose in a new chat or model switch
becomes the default on both computers. The Mac supplies the other shared
preferences and instructions. A paired remote host keeps its own machine instructions.

## Mobile updates

To update an environment from your phone, open **Settings → Environments** and
select it. **Check for updates** finds the latest release on that environment's
current release channel. Keep the app open while the environment updates and
reconnects. Hosts that cannot update remotely show instructions for updating on
the machine instead.

The same page lets you refresh provider status and update supported providers.
These controls require a connected environment and permission to operate it.
Provider update checks and restart continuation preferences are in
**Settings → Maintenance**. If provider update checks are disabled, enable them
there before refreshing to find newer versions. The same setting controls whether
SSHCode downloads model catalog updates, so with it off new models may not appear
until you enable it and refresh provider status.

Install App Store or Google Play releases as usual. The mobile app can also
download updates in the background and apply them when you next leave the app.
It saves drafts and queued messages before restarting. If you keep the app open
for a long time, it may ask to install immediately; choosing **Later** leaves the
update queued for the next suitable moment.
