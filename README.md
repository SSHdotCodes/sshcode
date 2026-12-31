# SSHCode

**Run your coding agents in one window on your Mac.**
Use Claude Code, Codex, Cursor, and more with your own accounts. Give agents a task, answer their questions, and review the code they change.

**[Download for Mac](https://github.com/SSHdotCodes/sshcode/releases/latest)** ·
[Website](https://sshcode.ssh.codes) · [First launch](#install) · [Compare with T3 Code](#whats-different-from-t3-code) ·
[Privacy](#what-sshcode-sends-and-to-whom) · [Build from source](#build-from-source)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/pictures/panorama-dusk.png">
  <img src="docs/pictures/panorama-dawn.png" alt="" width="100%">
</picture>

**0.7.4 · Apple silicon, macOS 13 or later · [Not notarized](#install) · MIT**

SSHCode is an unofficial fork of [T3 Code](https://github.com/pingdotgg/t3code).
It is not made, endorsed, or supported by T3 Tools Inc.

## What’s different from T3 Code?

Both apps let you split work across models, give each agent a separate copy of a project, review
changes, and open pull requests. Both support remote access. Here’s how SSHCode 0.7.4 compares
with [T3 Code on December 25, 2026](https://github.com/pingdotgg/t3code/tree/5c6524073417bfa8456eb7e0cd3c0f6e41f031fd).

### Adds

- **[Team board](docs/user/team-board.md)** lets agents claim files and flags edits to the same lines.
- **Broadcast** reaches the working or waiting agents you choose. Press **Cmd+K** and choose **Broadcast a message**.
- **Council** lets an agent ask two to four models the same question and compare independent answers.
- **[Mac control](docs/user/computer-use.md)** lets agents click and type in other apps. It’s off by default. Enabling it allows access to all apps unless you block specific ones.
- **[Behavior sliders](docs/user/agent-settings.md)** guide how often agents ask questions and how thoroughly they check their work.
- **[Bots](docs/user/bots.md)** start, check and tidy your chats when you ask in plain English. They’re off by default.
- **[X search](docs/user/agent-tools.md#x-posts-and-x-search)** lets agents read a linked X post. With Grok signed in, they can search X too.

### Changes

- **Chat list.** Give chats pictures. Filter by **Needs you** to find open questions. Amber means an agent needs you. Blue means it’s working.
- **Team view.** When an agent gives part of a task to other agents (subagents), see them all on one page, with requests for you first.
- **Weekly limits.** Open a plan in **Usage → Limits** for estimates by chat and model, plus daily usage when available.
- **Typing.** Autocorrect learns project terms and remembers words you restore with **Cmd+Z**.
- **Product analytics.** Off by default in SSHCode. T3 Code defaults to [Minimal](https://github.com/pingdotgg/t3code/blob/5c6524073417bfa8456eb7e0cd3c0f6e41f031fd/docs/user/telemetry.md) and offers an Off setting.
- **Two accounts.** With two accounts of one provider, new chats can start on whichever has more to spare. It’s off by default.
- **[Model rankings](docs/user/agent-tools.md#model-family-rankings).** Sort model families into tiers. Agents favor your top ones for subagents.

### Leaves out

- **Other desktop downloads.** T3 Code also ships for Intel Macs, Windows, and Linux.
- **Store apps.** Build SSHCode for iOS or Android from source. T3 Code is on the App Store and Google Play.
- **Standalone installer.** T3 Code has a command-line installer. SSHCode includes its command in the Mac app.
- **Remote setup over SSH.** T3 Code can install its server remotely. Build the SSHCode server from source.
- **Interface translations.** T3 Code has a language picker. SSHCode’s desktop interface is in English.
- **Guest links.** T3 Code can [share one chat](https://github.com/pingdotgg/t3code/blob/5c6524073417bfa8456eb7e0cd3c0f6e41f031fd/docs/user/guest-links.md) with a teammate, who needs no account.
- **Company controls.** T3 Code has [managed policies](https://github.com/pingdotgg/t3code/blob/5c6524073417bfa8456eb7e0cd3c0f6e41f031fd/docs/user/managed-policy.md) and can read keys from [1Password](https://github.com/pingdotgg/t3code/blob/5c6524073417bfa8456eb7e0cd3c0f6e41f031fd/docs/user/secrets.md).

<details>
<summary>Which agents have built-in support?</summary>

Both include Claude Code, Codex, OpenCode, Pi, Antigravity, and Muse Code. Both can also
run tools that speak the Agent Client Protocol.

- SSHCode recognizes **Step Code** as its own provider once it finds the program.
- SSHCode lists **Cursor and Grok** separately. T3 Code uses the [Cursor integration for Grok Build](https://github.com/pingdotgg/t3code/blob/5c6524073417bfa8456eb7e0cd3c0f6e41f031fd/docs/user/providers-grok.md).
- T3 Code has dedicated providers for **GitHub Copilot, Kiro, and fx**. SSHCode can run Copilot through the Agent Client Protocol.

</details>

See [T3 Code’s installation options](https://github.com/pingdotgg/t3code#install) and [SSHCode’s release notes](https://github.com/SSHdotCodes/sshcode/releases).

## Inside SSHCode

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/pictures/review-dark.webp">
  <img src="docs/pictures/review-light.webp" width="100%" alt="A chat about slow product search beside the exact lines the agent changed">
</picture>

Read the explanation and the code side by side. [Watch four subagents check a release](docs/pictures/team-light.mp4)
or [see how to broadcast a message](docs/pictures/broadcast-light.webp). These are cropped views of
SSHCode 0.7.0 with fictional projects and a scripted agent. The silent film is edited for time.

## Install

1. Download the **Apple silicon** disk image (`.dmg`) from [Releases](https://github.com/SSHdotCodes/sshcode/releases/latest). The `.sha256` file beside it is a checksum for verifying the download.
2. Open the disk image, drag **SSHCode** to **Applications**, and try to open it.
3. The app is ad hoc signed. Apple hasn’t notarized it, so macOS may block the first launch. If you trust the download, click **Done**. Go to **System Settings → Privacy & Security**, scroll down and click **Open Anyway**. macOS asks once more: click **Open Anyway** again, not **Move to Trash**, and enter an administrator’s password or use Touch ID. See [Apple’s guide](https://support.apple.com/guide/mac-help/open-a-mac-app-from-an-unknown-developer-mh40616/mac).

After an update, macOS may ask for your login password to allow keychain access again.
Each ad hoc signed build counts as a new app.

### Set up your agents

Your Mac is already selected as **This computer**. Choose **Continue** and set up Codex
or Claude Code. If a terminal opens, review the command and press **Enter** to run it.

Choose **Continue** again, even if you skipped agent setup. If SSHCode finds projects,
import the ones you want or choose **Do not import projects**. Otherwise choose **Finish**.
You’ll need one working agent to send a message. You can set one up later in a new chat
under **Set up an agent** or in **Settings → Providers**.

SSHCode is free. Your provider’s subscription or usage fees still apply.

- **Codex** can [connect with ChatGPT](docs/user/providers-codex.md) during setup. SSHCode handles installation.
- **Cursor** uses [Settings → Providers → Cursor → Sign in](docs/user/cursor.md). Its editor and command-line logins are separate. The integration requires Node.js 22.13 or later.
- **Antigravity** installs from **Settings → Providers → Antigravity**. Sign in there with Google.

<details>
<summary>Terminal commands for Claude Code, Codex, Grok Build, OpenCode, and Pi</summary>

Run the commands for your agent on the computer where it will work.

**Claude Code**

```bash
curl -fsSL https://claude.ai/install.sh | bash
claude auth login
```

**Codex** (manual setup)

```bash
curl -fsSL https://chatgpt.com/codex/install.sh | sh
codex login
```

**Grok Build**

```bash
curl -fsSL https://x.ai/cli/install.sh | bash
grok login
```

**OpenCode**

```bash
curl -fsSL https://opencode.ai/install | bash
opencode auth login
```

**Pi** requires Node.js 22.19 or later. After starting Pi, type **/login**.

```bash
npm install -g --ignore-scripts @earendil-works/pi-coding-agent
pi
```

</details>

You can also add compatible tools through the [Agent Client Protocol registry](docs/user/providers-acp.md).
If a tool isn’t detected, check its **Binary path** in provider settings.

### First steps

1. Press **Cmd+K** and choose **Add project**. Open a **Local folder**, clone a repository, or choose **New project** to start from scratch. You can also chat without a project.
2. Pick a model below the message box. For approval requests, choose [**Supervised**](docs/user/permission-modes.md). In a new project, try “Write a short README for a recipe app.” Check **Needs you** for questions and approvals.
3. In a Git project, choose **Open diff** to review the agent’s edits. Switch to **Uncommitted** to check everything awaiting a commit. To write your own message, open the arrow beside the Git action (**Git action options**), choose **Commit** and fill in **Commit message**. Leaving it blank asks an agent to write it.
4. To use your phone on the same trusted Wi-Fi, turn on **Settings → Connections → Network access** on the Mac. After the app restarts, return to **Connections** and choose **Create link**. Open the full one-time link in the phone’s browser. Keep it private. You can remove devices in **Connections**. See [remote access](docs/user/remote-access.md).

### Use the Mac app from Terminal

In **Settings → General → About**, choose **Install** next to **sshcode command**.
With the app running, type `sshcode app` in a project folder. Choose **Remove** in the
same settings to uninstall the command.

### Remove SSHCode

1. If you installed the `sshcode` command, choose **Remove** next to it in **Settings → General → About**.
2. Hold **Cmd+Q** to quit, then move **SSHCode** from Applications to the Trash.

Your chats and settings stay in `~/.sshcode` and `~/Library/Application Support/sshcode-shared`, so
you can install SSHCode again and go on. **Look inside before you delete `~/.sshcode`.** Projects you
created by name are in `projects`, and files from chats without a project are in `scratch`. Agents you
installed, such as Claude Code, are separate programs and stay too.

## Limits

- The only desktop download is for macOS on Apple silicon. There’s no standalone server download, so the built-in SSH setup and background service installer aren’t available yet.
- SSHCode isn’t published on npm. **Don’t run `npx sshcode`.** That package name doesn’t belong to this project.
- The [mobile apps](apps/mobile/README.md) require a source build. A browser can connect without installing a phone app.
- Features, permissions, and usage reports vary by agent. Check the [provider guides](docs/user).
- This is a young project. The first public release was in [November 2026](https://github.com/SSHdotCodes/sshcode/releases/tag/v0.1.0). Check the release notes before updating.

## What SSHCode sends, and to whom

The computer running SSHCode stores your chats and settings in `~/.sshcode`. The Mac app also
uses `~/Library/Application Support/sshcode-shared`. Local storage doesn’t mean offline use.

- **Agents and tools.** Your agents can send prompts, files, and command output to their providers. An agent can also write chat titles and commit messages. Tools you connect receive the input they need. The Codex `/feedback` command sends the conversation and Codex logs to OpenAI.
- **Models and updates.** SSHCode contacts GitHub for its model list, app updates, and LiteLLM’s price table. It can also read public model catalogs and prices from OpenAI, Anthropic, Google, xAI, and OpenRouter. App updates download when you choose. The app checks the Agent Client Protocol registry, npm, and vendors for agent installs and updates. While a chat is running, it reads the public status pages of Claude, Cursor and Devin if you have them turned on. Manage **Provider update checks** and **Provider incident checks** in **Settings → General**.
- **Typo fixing.** The app checks your spelling on your own device. It gets the language model for that, about 230 MB, from Hugging Face the first time a message box opens. What you type isn’t sent. Turn off **Fix typos as you type** in **Settings → Chats** to skip the download.
- **Links.** Reading an X post can contact X’s embed service, FxTwitter, and vxTwitter. **Settings → Appearance → Website icons** starts off. Turn it on and Google’s icon service receives linked site names. Sites an agent browses also receive icon requests.
- **Analytics and diagnostics.** Public builds send no product analytics or crash reports by default. Product events require both explicit activation and your own PostHog destination. `DO_NOT_TRACK=1` disables those events. OpenTelemetry diagnostics require a receiver you configure. See [telemetry settings](docs/user/telemetry.md).

### T3 Connect (optional)

You can pair directly without an account. If you use **T3 Connect**, T3 runs the hosted
sign-in and relay. Use **email** with a password or code. Social sign-in redirects to the
official T3 Code app. Sign-in alone doesn’t expose your computer. Enable the connection
separately in **Settings → Connections** and turn it off there when you’re done.

- T3 uses Clerk for sign-in. The service receives your account identity and linked computer’s name, system, version, and tunnel address. A registered phone can send its device name, system, app version, and notification token. Enabling phone activity also sends project and chat titles, status, and model information.
- Remote traffic can cross T3’s Cloudflare tunnel. Compatible clients and servers encrypt chats, files, and uploads between devices. This protection doesn’t cover the Device panel or browser preview. See the [connection guide](docs/user/remote-access.md) for coverage and pairing options.
- Webhooks (messages from other services) go through T3’s relay. If you enable offline delivery, it can hold them for up to 24 hours. Phone builds only take over-the-air updates if the builder configures an Expo project.

To host your own relay, deploy [infra/relay](infra/relay)
and replace the three `T3CODE_CLERK_*` values and `T3CODE_RELAY_URL` with yours.
To build without Connect, remove those four assignments from
[.env.example](.env.example) and leave them
unset in the build environment. Read the [security guide](SECURITY.md).

## Build from source

Use Git and Node.js 24 (24.13.1 or newer in the 24.x series). Vite+ brings the right pnpm.
For the Mac app, use an Apple silicon Mac with the Xcode command-line tools and Rust.

### Install vp

Install [Vite+](https://viteplus.dev/guide/) on macOS or Linux with
`curl -fsSL https://vite.plus | bash`. Follow the installer’s shell setup instructions,
then get the source and dependencies.

```bash
git clone https://github.com/SSHdotCodes/sshcode sshcode
cd sshcode
vp i
```

### Development

Run `vp run dev` for the server and web app, then open the full pairing link.
The first page can take a minute while Vite prepares dependencies. Development
opens the server folder as a project. To try first-time setup, follow
[Server only](#server-only) below. Use `vp run dev:desktop` for the desktop app.

### Mac disk image

```bash
node scripts/build-desktop-artifact.ts --platform mac --target dmg --arch arm64 --output-dir release
```

Open the disk image in `release/` and drag SSHCode to Applications.

### Server only

After `vp i`, build the server and its web app, then start it from the checkout.

```bash
vp run --filter ./apps/server build
node apps/server/dist/bin.mjs serve
```

Leave the terminal open. On the same computer, open the **Pairing URL** it prints to
start setup. Keep the link private. For a phone or a different computer, follow
[remote access](docs/user/remote-access.md#pair-over-a-lan-or-private-network).

Where a guide says `sshcode pair`, run `node apps/server/dist/bin.mjs pair` in a second terminal.
See [server setup](docs/user/install.md#server-only) for the first chat and updates.

### iOS and Android

Follow the [mobile build guide](apps/mobile/README.md)
to choose your own app identifier, build the native client, and pair it. For iPhone, the guide
covers a free Apple ID and paid developer accounts.

## Documentation

[User guides](docs/user) ·
[Architecture](docs/internals/overview.md) ·
[Development](docs/operations/development.md) ·
[Contributing](CONTRIBUTING.md) ·
[Security](SECURITY.md)

## License

[MIT](LICENSE), inherited from T3 Code.
Copyright © 2026 T3 Tools Inc. See the [notice](NOTICE.md)
and [asset credits](THIRD_PARTY_ASSETS.md) for
separate terms covering artwork, fonts, and brand names. The pictures on this page
were made for SSHCode.
