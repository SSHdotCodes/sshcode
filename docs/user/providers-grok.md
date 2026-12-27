# Grok

SSHCode uses Grok Build's login and configuration on the computer running your chat.
See [provider setup](./install.md#providers) for installation and shared provider settings.
An empty **GROK_HOME path** uses the instance's `GROK_HOME` environment variable,
or `~/.grok` when unset. A configured path takes precedence.

## A second subscription for the same chats

Grok keeps one login per home directory. To use a second account's limits on
chats you already have:

1. Choose Grok in **Settings → Providers → Add provider**, set **GROK_HOME path** (for
   example `~/.grok-second`) and turn on **Share chats with the main Grok folder**.
   The accounts share chats, skills, plugins and the CLI install. Edit shared
   settings, sandbox rules and folder trust in the main Grok folder. SSHCode
   keeps local copies in the second folder so Grok can open sandboxed chats.
   Existing account-specific files take precedence. Each login, its caches,
   hooks, built-in bundles and memory stay in its own folder.
2. Sign in once for that directory, with the second account:
   `GROK_HOME=~/.grok-second grok login`

Both instances then have their own account and usage limits. A chat can move
between them from its model picker and resume the same Grok session. Shared chat
history is counted once in Usage. When connecting remotely, sign in on the machine
running Grok.
