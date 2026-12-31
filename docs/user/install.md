# Install SSHCode

SSHCode runs coding agents on your computer and lets you control them from its
desktop, web, or mobile app. Set up the machine where the agents will work first.

## Requirements

You can open SSHCode and add a project before setting up an agent. Install
and sign in to at least one [provider](#providers) to send your first message.

## Desktop app

On an Apple silicon Mac running macOS 13 or later, download the disk image from
[Releases](https://github.com/SSHdotCodes/sshcode/releases/latest) or
[build it from source](../../README.md#build-from-source).
Drag SSHCode onto Applications. The app is ad hoc signed and not notarized: the first
time, open it, then choose **Open Anyway** in System Settings → Privacy & Security.

On first launch, leave **This computer** selected and choose **Continue**.
Set up Codex or Claude Code, or choose **Continue** again to skip this step.
If SSHCode finds projects, select some to import or choose **Do not import projects**.
If it finds none, choose **Finish**. You can [set up other agents](#providers) later.

See [Update SSHCode](./updating.md) to install an update or replace the app by hand.
Both keep your chats and settings.

After an update, macOS may ask for your Mac login password so SSHCode can use its
"sshcode-shared Safe Storage" keychain item. Choose **Always Allow**; with **Allow** it
asks again and again. If you saved API keys, macOS also asks for each of them the first
time an agent uses it. macOS treats each ad hoc signed build as a new app, so the
questions return after the next update.

## Command line

In the installed Mac app, open **Settings → General → About** and choose
**Install** beside **sshcode command**. Open a fresh terminal. **Remove** takes the
command off your path. An existing command with the same name can take
precedence.

With the desktop app running, try these on the same computer.

| Command                     | What it opens                                                                       |
| --------------------------- | ----------------------------------------------------------------------------------- |
| `sshcode app`               | A fresh chat for the current folder, adding the project if needed                   |
| `sshcode app ../my-project` | A fresh chat in another folder                                                      |
| `sshcode open .`            | The newest unarchived chat in the nearest enclosing project or worktree             |
| `sshcode open CHAT_ID`      | An existing chat by ID. Add `--computer COMPUTER_ID` if two computers have that ID. |

## Server only

Follow [Build from source](../../README.md#build-from-source) through `vp i` on the
computer where the agents will work. From the checkout, build the web app and
server, then run the server in the foreground.

```bash
vp run --filter ./apps/server build
node apps/server/dist/bin.mjs serve
```

Leave that terminal open. The default address works only on the same computer.
For a phone or a browser on another computer, choose a connection method in
[remote access](./remote-access.md) before starting the server.

1. Open the full **Pairing URL** in a browser. Keep the link private. For a fresh
   link, run `node apps/server/dist/bin.mjs pair` in a second terminal in the checkout.
2. In [setup](./welcome-wizard.md), **This computer** is the server. Choose
   **Continue**. If **Install** or **Sign in** opens a terminal, review the
   command and press **Enter** to run it. Choose **Continue** to reach project
   import. You can skip both steps.
3. Press **Ctrl+K** (**Cmd+K** on Mac), choose **Add project → Local folder** and
   select a folder on the server. Choose **New project** for a new repository,
   or start a chat without a project. If you skipped agent setup, choose
   **Set up an agent** before sending your message.

Use `node apps/server/dist/bin.mjs` in place of `sshcode` in the guides. Running
it without `serve` also opens the current directory as a project. On a fresh
install you still go through setup. SSHCode is not published on npm, so never
use `npx sshcode`.

Press **Ctrl+C** to stop the server. Run the same `serve` command again to return
to your chats. To get new code, follow [Update a source checkout](./updating.md#update-a-source-checkout).

## Mobile app

Use a browser on your phone or [build the iOS or Android app](../../apps/mobile/README.md).
The phone connects to a running computer through [remote access](./remote-access.md).
You can pair directly without a T3 Connect account.

## Providers

Open **Settings → Providers**. Pick the computer that will run the agent,
even if you're using another device. Enable the provider and sign in there.
Use **Refresh provider status** after installing a command.

| Provider                                  | How to get started                                                                       |
| ----------------------------------------- | ---------------------------------------------------------------------------------------- |
| [Codex](./providers-codex.md)             | Use **Continue with ChatGPT** if offered. Otherwise install Codex and run `codex login`. |
| [Claude](./providers-claude.md)           | Install Claude Code and run `claude auth login`.                                         |
| [Cursor](./cursor.md)                     | Choose **Sign in** or set `CURSOR_API_KEY`. A Cursor CLI login doesn't sign you in here. |
| [Grok](./providers-grok.md)               | Install Grok Build and run `grok login`.                                                 |
| [OpenCode](./providers-opencode.md)       | Install OpenCode and run `opencode auth login`.                                          |
| [Antigravity](./providers-antigravity.md) | Install and sign in with Google in provider settings.                                    |
| [Pi](./providers-pi.md#set-up-pi)         | Install Pi, run `pi` and enter `/login`.                                                 |
| Step Code                                 | Install `step` in `~/.stepcode/bin` or on your path and sign in.                         |
| [Muse Code](./providers-muse.md)          | Install Muse Code and run `muse login`.                                                  |
| [ACP Registry](./providers-acp.md)        | Choose **Add provider** and pick a registry agent.                                       |

If SSHCode cannot find a CLI, check the server's `PATH` or set **Binary path**
in that provider's settings. Managed Codex and Antigravity installs don't
need a path.

SSHCode warns when a provider version has known compatibility problems with your
release. Check **Settings → Providers** on that computer for the recommended
version or range. When its package manager supports installing a specific version,
you can install the recommendation there. Otherwise use the provider's installer
on the computer. An unlisted version is unverified.

When a provider CLI is behind its latest release, its provider card shows the
available version. **Update now** runs the installer that owns the CLI
(Homebrew, or a global npm, pnpm, Yarn, Bun, Volta, or Vite+ install), or the
CLI's own update command when SSHCode cannot tell. Update a CLI installed with
mise through mise. Cursor updates with SSHCode. Homebrew installs
compare against the version Homebrew offers, which can trail the npm release by
a few hours.

Managed Codex and Antigravity runtimes first install the release shipped with SSHCode.
When a newer compatible release is available, provider settings offer an update.
Reinstalling keeps a newer managed runtime instead of replacing it with the older shipped release.

Add another provider instance for a separate account or configuration. Each
instance can have its own environment variables, such as API keys or a custom
base URL. Mark secret values as sensitive; after saving, SSHCode does not display
their original values.

## Next steps

- [Start and organize chats](./thread-sidebar.md)
- [Connect from another device](./remote-access.md)
- [Keep a server running](./background-service.md)
- [Update the app and connected servers](./updating.md)
