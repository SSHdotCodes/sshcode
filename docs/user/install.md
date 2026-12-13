# Install SSHCode

SSHCode runs coding agents on your computer and lets you control them from its
desktop, web, or mobile app. Set up the machine where the agents will work first.

## Requirements

You need an installed, authenticated provider before starting a thread. You can
launch SSHCode and configure providers afterwards.

## Desktop app

Download the disk image from the repository's Releases page when one is published,
or build it from source as the [README](../../README.md#build-from-source) describes.
Drag SSHCode onto Applications. The app is ad hoc signed and not notarized: the first
time, open it, then choose **Open Anyway** in System Settings → Privacy & Security.

Each update comes as a new disk image. Drag the new SSHCode onto Applications and
choose Replace; chats and settings are kept in `~/.sshcode`.

After an update, macOS may ask once for your Mac login password so SSHCode can
use its "sshcode-shared Safe Storage" keychain item. Choose **Always Allow**. macOS
treats each ad hoc signed build as a new app, so it asks again after the next update.

When you install a downloaded update while an agent is working, the app waits
for working chats to finish, up to 30 minutes, then restarts. Chats only
waiting on background work count as finished. To restart sooner, click the
update button again; **Cancel** on the notice or in **Settings → General →
About** stops waiting.

### The `sshcode` command

The desktop app includes the `sshcode` command-line tool. To run it from any
terminal, open **Settings → General → About** and choose **Install** next to
**sshcode command**. **Remove** takes it off again.

### Open a project from a terminal

With the desktop app already running on the same machine:

```bash
sshcode app
```

This opens a new thread for the current directory, adding the project if needed.
Pass a path, such as `sshcode app ../my-project`, to open another directory.

## Server only

To run agents on a machine without the desktop app (a Linux box you reach from your
phone, for example), build the server from source with Node.js 24 and
[Vite+](https://viteplus.dev/guide/):

```bash
vp i && vp run build:desktop
node apps/server/dist/bin.mjs
```

Update it with `git pull` and a rebuild. Where SSHCode's messages and guides say
`sshcode <command>`, run `node apps/server/dist/bin.mjs <command>` from the checkout.
SSHCode is not published on npm, so never use `npx sshcode`.

## Mobile app

The phone app is built from source; see the [mobile README](../../apps/mobile/README.md)
for a free Apple ID or a paid developer account. The phone connects to a server on
another machine: follow [remote access](./remote-access.md) to pair it.

## Providers

Open **Settings → Providers** in the web or desktop app, select the environment,
and enable the provider you want. Installation, login, and configuration belong
to that environment's machine, even when you connect from a phone or another
computer.

| Provider                          | Install and authenticate                                                                                                                                  |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Codex                             | [Connect with ChatGPT](./providers-codex.md#connect-with-chatgpt), or install [Codex CLI](https://developers.openai.com/codex/cli) and run `codex login`. |
| Claude                            | Install [Claude Code](https://claude.com/product/claude-code), then run `claude auth login`.                                                              |
| Cursor                            | Install [Cursor CLI](https://cursor.com/cli), then run `agent login`.                                                                                     |
| [Grok Build](./providers-grok.md) | Install [Grok Build CLI](https://x.ai/cli), then run `grok login`.                                                                                        |
| OpenCode                          | Install [OpenCode](https://opencode.ai), then run `opencode auth login`.                                                                                  |
| Antigravity                       | Install and sign in with Google from SSHCode's provider settings.                                                                                         |
| Pi                                | Install [Pi](./providers-pi.md#set-up-pi) with Node.js 22.19 or newer, then run `pi` and `/login`.                                                        |
| Muse Code                         | Install [Muse Code](https://dev.meta.ai/docs/muse-code) on the server, run `muse login`, then enable it in Settings → Providers.                          |

Provider CLIs must be on the server's `PATH`. If SSHCode cannot find one, set its
**Binary path** in provider settings, especially when using a version manager.
Cursor's executable is `cursor-agent`, although its login command is
`agent login`. Codex connected through ChatGPT and Antigravity can use their
managed runtimes without a `PATH` entry.

SSHCode warns when a provider version has known compatibility problems with your
release. Check **Settings → Providers** on that environment for the recommended
version or range. When its package manager supports installing a specific version,
you can install the recommendation there. Otherwise use the provider's installer
on the environment's machine. An unlisted version is unverified.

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

For provider-specific setup and accounts, see [Codex](./providers-codex.md),
[Claude](./providers-claude.md), [OpenCode](./providers-opencode.md),
[Antigravity](./providers-antigravity.md), [Pi](./providers-pi.md), and
[Muse Code](./providers-muse.md).

## Next steps

- [Working with threads](./thread-sidebar.md): start tasks and organize parallel work.
- [Permission modes](./permission-modes.md): choose when agents ask before acting.
- [Remote access](./remote-access.md): connect from another device.
- [Running in the background](./background-service.md): keep a Linux or macOS host available.
- [Updating](./updating.md): update the app and connected servers.
