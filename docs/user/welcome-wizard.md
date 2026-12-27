# Welcome wizard

SSHCode shows a setup flow when you open a new installation or connect to the
hosted app for the first time. Existing workspaces skip this flow.

## Connect your computers

Select one or more computers to set up. If you opened SSHCode directly from a
server or the desktop app, that computer is already connected and selected.
It is identified by its name, which may differ from the device running your
browser.

To work here, choose **Continue**. To add another computer, pick a connection method first.

- **T3 Connect** appears in builds configured for it. Sign in with the same account on each computer.
  [Set up the CLI](./install.md#command-line) and run `sshcode connect` on each
  computer you want to add, then start SSHCode or run `sshcode serve` so the
  computer stays available.
- **Add a computer** connects directly to a server on your network or tailnet.
  Start the server with `sshcode serve`, then run `sshcode pair --tailscale` and paste
  the pairing link. You can also run `sshcode serve --host <address>` and use
  `sshcode pair` when the server is already reachable on your network.

Saved computers and computers discovered through T3 Connect are selected by
default. Uncheck a computer to skip setup and keep it connected.
Continue when your selected computers are connected. Setup checks
agents across the selected computers, then offers project import grouped by computer.

If SSHCode cannot confirm the workspace during startup, the setup flow shows
**Still connecting** instead of opening the app. Select **Reload** to try again.

If SSHCode cannot read your saved settings, it shows **Could not read settings**.
Select **Try again** after storage becomes available. Setup does not replace
unreadable settings with defaults.

## Check your agents

SSHCode checks each selected computer for Claude Code and Codex. Choose
**Continue with ChatGPT** to set up Codex, or use an existing installation.
If setup opens a terminal, review the command and press Enter to run it.
The **Install** command uses the vendor’s installer so **Update now** works
in Settings.

For Gemini, choose **Continue** and finish setup. Then open **Settings → Providers** and enable [Antigravity](./providers-antigravity.md).

You can skip this step. A new chat without a usable agent offers **Set up an
agent**, which returns here. After setting up the agent, skip project import
to return to the same chat with your message still in the composer.

The setup terminal uses the home directory and environment configured for the
selected provider instance. Sensitive values remain redacted in Settings and
terminal metadata while the terminal process can use them.

## Import your projects

SSHCode finds directories that Claude Code or Codex has used. Git repositories
are listed first, newest activity on top. When the remote is on GitHub, the
group shows the repository as `owner/name`. Clones with the same remote share
one group. Directories that are not git repositories sit under "Other folders".

The default selection includes git repositories active within the last 30 days
with at least three conversations. Use the checkboxes, or "Select all" and
"Select none", to change the selection. Linked git worktrees, Codex scratch
directories under `Documents/Codex`, and anything under `Downloads` are not
offered.

A large or malformed history can reach the scan limit. SSHCode keeps the
projects it found and warns when projects or conversations may be missing.

If a folder cannot be added, fix the folder and try the import again, or
continue with the projects already added. A retry in the same step skips
completed imports.

Imported projects include Codex and Claude conversations active within the last
30 days. You can continue those conversations in SSHCode.

Conversation import is best effort. SSHCode keeps the first user prompt and the
newest remaining visible user and assistant messages, with 200 messages total.
It omits tool activity and attachments. For Codex, it keeps generated setup
text if it cannot tell it apart from your own message.

SSHCode reads one conversation at a time. Each pass can import up to 100
conversations per project from up to 4 GiB of files. Very long conversations
and unreadable files may be skipped. Run import again to continue a large batch.
SSHCode skips conversations it already imported unless the file changed.

You can continue without configuring agents or importing projects, or return to an earlier step
using the setup progress bar. Navigation pauses while an import is running.
