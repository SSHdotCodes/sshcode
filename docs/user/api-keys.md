# API keys

Open **Settings → Providers → API keys** on Mac or **Settings → Provider accounts → API keys** on your phone. Connect directly as the owner. Choose **Add API key**, enter the public name your tool uses and paste the value into the private field. A key added here is available to all private chats and defaults to **Never**.

Keys are stored in the server host's credential vault (Keychain on macOS), including when you enter one from your iPhone. All sessions means all chats on that server. A chat key does not carry over to a fork or a delegated child thread. Metadata is kept separately from settings and the conversation. Expired keys are checked on access and deleted by a periodic sweep while the server is running; startup also sweeps keys that expired while it was stopped.

To rotate a key, open its row and choose **Replace key**. The replacement keeps its expiry and approved tools. Use the same row to change an expiry, disconnect a tool or delete the key.

An agent can also request a private key card. Choose **This chat only** for a local key, or **All chats** for the shared one. When the card names a provider, such as OpenRouter, SSHCode sends the key only to that provider, and agents can use it right away under the name they asked for. Check that the provider matches the key you paste. The conversation shows a short receipt when you save. You can decline the card and keep working.

If you already saved a key that fits, the card lists it under **Use a saved key**. One tap answers the card, so you don’t paste it again. **Use** approves the key for that chat, and SSHCode doesn’t copy it. **Copy** appears when an agent asks for a secret to use in its own commands or tools. SSHCode then gives that chat a private copy for up to 24 hours. Replacing or deleting the saved key doesn’t change a copy already given, so replace the key with its provider if you need to stop that copy too. Keys saved for one chat, Gemini Ultra, Modal pairs and keys set up for a proxy are never offered.

If a saved key has no provider yet, the card asks you to confirm one, for example **Use SIDE_KEY with OpenRouter?** SSHCode then sends that key only to that provider.

An agent that asks for the same secret twice in one chat gets your first answer. It shows a second card only when it says the value was wrong, or once the copy was used or deleted.

**Provider credentials** lists sign-ins for linked provider instances. A provider credential does not grant a chat access to a saved API key by name. Use **API keys** to give agents access.

## Default keys for projects

Your chosen providers appear first. Open **More providers** to choose one you haven’t set up, or use **Add provider** for a service outside the list. A matching key name alone never selects a default. Your agents run on your subscriptions. Set a default when you want an agent working on an app or script to use a particular API account for that project’s requests.

Pick a saved all-chat key or paste a new one. Set the expiry in the same step. Changing a saved key’s expiry changes it everywhere you use that key. **1 year** means 365 days. Settings warns you during the last week. A key’s expiry in SSHCode controls when SSHCode deletes its copy. The provider can expire or revoke a key sooner.

For **Modal**, select two saved keys or paste the token ID and secret together. Set the expiry once for both fields. When saved keys have different dates, SSHCode shows the earlier one and leaves both dates alone until you change the expiry. A project can use the pair only when both parts are present and current. A single Modal approval covers `MODAL_TOKEN_ID` and `MODAL_TOKEN_SECRET` together.

An agent can request the standard name, such as `OPENAI_API_KEY`, without asking you for the value again. A key granted just to that chat takes precedence. Use **Add account** for a second account that agents can request by its saved name. SSHCode never promotes it automatically. **Clear default** keeps the saved key under **Other keys**.

Check the destination before saving. SSHCode does not add instructions to keys. Give the agent any project-specific directions in your chat. For a custom provider, enter its trusted HTTPS origin.

**Project requests through SSHCode** shows counts and reported costs for the current key. It includes requests made through the temporary API address and connected jobs that report usage. Other calls may be missing. **Cost unavailable** means SSHCode received no price. A partial amount covers only the requests marked as priced.

For direct requests, SSHCode includes the project name in OpenRouter’s title or a shortened name in OpenAI’s request ID. It uses an application website or billing project ID only when your client supplies one. Choose a project name you are comfortable sharing with these providers.

## Approve commands in a chat

Ask the agent to prepare the defaults it needs together. In **Allow key access?**, review the providers and where each key will go. **This chat** is selected initially. The approval covers any command in that private chat and its subagents on this computer, including after restarts, compaction and continuations. A fork starts a separate chat.

In a Git checkout you can instead choose **All chats in this repo**. Check the roots shown on the card. This includes registered worktrees. An unrelated clone or folder with a similar name does not qualify. A non-default key needs approval for one command.

Open **Settings → API keys → Key approvals** to review the scope, providers and date. **Revoke** stops future use and closes active SSHCode command connections. To invalidate a previously delivered copy, revoke the credential with its provider too.

## Agent use

Agents use `list_api_keys` to find keys, `request_api_key` for a missing key and `prepare_api_key` to run a command. The agent starts the returned launcher within 60 seconds, once per command. The launcher sets SDK base addresses and temporary placeholders for the selected providers. Clients can make multiple requests during that command. Only the local computer accepts the placeholders. The listener adds the key for the approved destination and refuses redirects, relayed requests and linked chats.

The OpenAI and Anthropic clients use their normal base URL variables. Gemini uses the API key header. For SDKs with an explicit endpoint option, use the supplied address, for example `server_url=os.environ["MISTRAL_SERVER_URL"]` in Python. `SSHCODE_API_BASE` points to the local listener.

**Modal is different.** Its client requires the actual pair in the child process environment. Only approve code you trust. The launcher filters the output, but a program could copy a credential elsewhere. SSHCode records native command launches separately from HTTP requests. It cannot see the individual calls or charges inside a native client.

SSHCode knows the origins for common provider key names. For a custom API or proxy, review the proposed HTTPS base in Settings before use. An approved proxy receives the actual key on requests from the selected computer. Disconnecting that route restores the default provider. The connection uses `api` for both the tool and kind, `API_KEY` for the variable, and `env` for delivery. You can choose Gemini Ultra for Google Gemini project requests. That choice leaves Auto’s separate Decision 2 setting unchanged.

For a lasting connection, ask the agent to propose a tool and a destination. In **API keys**, open the key marked **Connection requested**, check the machine, tool and destination, and choose **Connect** or **Dismiss**. The suggestion expires after a day or a server restart. Ordinary one-use commands can run in the meantime.

- For commands, jobs and services, the connection fixes the absolute executable and arguments. SSHCode stores a digest of the arguments. Use absolute paths for scripts and data. Connected programs start in your home folder with a fixed search path and a clean environment. The launcher passes the key only to the approved program through its environment, standard input or a helper. **Use private file during run** is an explicit option for programs that need a file. The file is unlinked before launch and accessed through an inherited descriptor.
- MCP servers use a private stream to a registered executable or an exact HTTPS endpoint. Use `publicOptions` for public settings such as a region, project ID or API version. Keep other public command flags in the approved arguments. SSHCode compares their digest at launch. Changing the destination or these options requires a new connection. OAuth servers retain their own sign-in.
- For harnesses with a configurable API base, SSHCode gives the harness a local handle for the approved HTTPS service. The credential stays out of the agent shell. The handle expires with the session. Sharing or linking a chat closes its credential streams. Claude Code and Codex keep their plan sign-ins.

For a program that reads a config file, use `delivery=file` and the path variable the tool expects, such as `EXAMPLE_CONFIG`. A public `fileTemplate` can contain one `{{KEY}}` marker. For example, `{"token":"{{KEY}}"}` creates a private JSON config at launch. SSHCode supplies a path through that variable or in place of an entire `{{EXAMPLE_CONFIG}}` argument. The owner sees the template before connecting. SSHCode keeps the file open for the run and closes it at exit. Only approve tools you trust with the credential and their configured destinations.

## Connected programs

Only connect programs and services you trust. A program that receives a credential can use it. SSHCode filters exact values from standard output and error, including values split across reads. That cannot protect a secret a program transforms, writes to a file, or forwards elsewhere. Disconnecting stops future launches. A standalone program already running may still have the old value.

## Replace a provider key

When a provider rejects a key, choose **Replace API key** on the error card. Enter the new key and choose **Save and retry** to continue on the same model. The card shows where to get the key and the provider instances affected.
