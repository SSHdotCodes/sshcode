# Update SSHCode

Check **Settings → General → About** for the app version. **Settings → Connections**
shows the version on each connected computer. If you see an update notice,
check which computer it names.

- **Mac app.** In **Settings → General → About**, choose **Check for Updates**.
  When an update is available, choose **Download**, then **Install** when
  you're ready to restart. To update by hand, quit the app and replace it in
  Applications with the copy from [Releases](https://github.com/SSHdotCodes/sshcode/releases).
- **Server built from source.** [Update the checkout](#update-a-source-checkout)
  on the computer that runs the server.
- **Browser.** Reload after the server restarts.

When you confirm **Install** on the Mac, SSHCode waits up to 30 minutes for
working chats to finish, then restarts. Chats waiting only on background work
count as finished. While the app waits, choose **Cancel** to postpone the
restart or **Restart Now** to interrupt the remaining work. Both are in **About**.
If a workflow drawing is still saving, the automatic restart waits for it
even after the 30 minutes. Open **Workflows** to check for unsaved edits.

## Before you update

Server updates restart the connection and interrupt active agents and most of
their commands. Saved chats, settings, and project files remain.

An agent can start a long command as a durable job so it can keep running
through an update. A job that uses a temporary API address still needs the
server. Wait for it to finish before you update.

**Settings → General → Continue chats after restarts** is on by default.
At the top of General, choose the computers to change. All selected computers
must support the setting. Check the switch again when an offline computer reconnects.

SSHCode must start again on that computer to resume active chats. The setting
doesn't turn on automatic startup. Chats without saved session state need a
message to continue.

A chat that finished its turn to wait on a monitor, subagent, or background task
is woken and told that this work stopped. A background shell, such as a dev server,
does not wake it. The chat learns about it with your next message.
A chat is not resumed while it waits for your approval, answer, or secret, or
while it is archived, snoozed, or settled. To prevent a crash loop, SSHCode pauses a
chat if three automatic resumes in a row each end within ten minutes. A longer run
resets that count. After 20 automatic resumes, the chat pauses regardless of how
long each run lasted. Choose **Continue** in **Needs you** to resume it.

Before a major update, consider [keeping a recovery copy](./thread-migration.md#keeping-a-recovery-copy).
Migrated chats retain messages but can lose checkpoints, diffs and tool history.

## When versions don't match

A client and server must speak the same orchestration protocol. If they do not, the connection is
refused rather than running half-upgraded:

- An app newer than the server is blocked before connecting, with a notice telling you to update
  SSHCode on the machine named in the notice.
- A server newer than your app refuses the connection with an update message.

Update the side the notice names, then reconnect.

## Update a connected server

When **Update server** is available, keep the client open until the server
reconnects or reports a failure. On a desktop host this can close and restart
the app. If the server comes back on its old version, check for a failed update
on that computer before retrying.

The sidebar update button can cover several computers. Review the list for
skipped computers and chats that a restart will interrupt. Update any skipped
computer separately.

## Update a source checkout

SSHCode releases do not yet include a standalone server download for `sshcode update`.
Wait for running chats to finish and stop the server with **Ctrl+C**. From a
checkout that tracks the latest code, run these commands in order.

```sh
git pull --ff-only
vp i
vp run --filter ./apps/server build
node apps/server/dist/bin.mjs serve
```

If the notice offers **Copy update command**, copy it before stopping the server.
Run it in the checkout in place of the first three commands. It selects the
release tag in the notice, so use another tag to update that checkout next time.
Restart with the same options as before,
including any `--base-dir`, `--port` or `--host`. Your chats and settings stay
in the server’s data folder.

## Update providers

**Settings → Providers** shows provider updates for the selected computer.
Hover over **Update all** to see which connected environments and providers
it covers. Providers that only offer a manual update command are excluded.

For one provider, choose **Update now** on its card. If the installer fails,
open its output there. Use **Refresh provider status** after a manual install.

## Mobile updates

To update an environment from your phone, open **Settings → Environments** and
select it. **Check for updates** finds the latest release on that environment's
current release channel. Keep the app open while the environment updates and
reconnects. Hosts that cannot update remotely show instructions for updating on
the machine instead.

The same page lets you refresh provider status and update supported providers.
These controls require a connected environment and permission to operate it.
On mobile, **Settings → Maintenance** controls provider update checks and
whether chats continue after restarts. If provider update checks are disabled, enable them
there before refreshing to find newer versions. The same setting controls whether
SSHCode downloads model catalog updates, so with it off new models may not appear
until you enable it and refresh provider status.

For a mobile app built from source, install a matching build. If the build
supports background updates, choosing **Later** leaves a downloaded update
queued until the app can restart.
