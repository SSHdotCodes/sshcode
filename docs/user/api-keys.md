# API keys

Open **Settings → Providers → API keys** in SSHCode on the computer that will
use the key. On a server without the desktop app, first
[sign your browser in as its owner](#where-it-works).

Choose **Add API key**, enter the name your tool expects, paste the value into
the private field and choose **Save key**. This makes the key available to all
private chats on that computer. Its expiry defaults to **Never**.

SSHCode keeps the value in the computer's own store: Keychain on a Mac, the
desktop keyring on Linux, Credential Manager on Windows. While that store is
locked, SSHCode says it could not open the saved keys. They work again once you
unlock it on that computer.

For a test server using a temporary folder as its base directory, SSHCode keeps
keys in a file inside that folder instead. Use test values there. For your
own keys, start the server with its usual folder.

**A Linux server without a desktop keyring** holds keys in memory only. They are
gone when that computer restarts, or when SSHCode stays off for three days. The key
stays in the list, and an agent that needs it is told to have it saved again. Open
its row, choose **Replace key** and paste the value. Your approvals stay. To keep
keys across restarts, give the account that runs SSHCode an unlocked keyring, such
as GNOME Keyring, and save them once more.

To rotate a key, open its row and choose **Replace key**. The replacement keeps its expiry, location policy and approved tools. Use the same row to change an expiry, disconnect a tool or delete the key.

An agent can also request a private key card. Choose **This chat only** or **All chats**. Either way the key works in that chat and its subagents at once. Check the provider before you paste a key. When the card says commands can get the key itself, approve only code you trust. The conversation shows a short receipt when you save. You can decline the card and keep working.

If you already saved a key that fits, the card lists it under **Use a saved key**. One tap answers the card, so you don’t paste it again. **Use** approves the key for that chat, and SSHCode doesn’t copy it. **Copy** appears when an agent asks for a secret to use in its own commands or tools. SSHCode then gives that chat a private copy for up to 24 hours. Replacing or deleting the saved key doesn’t change a copy already given, so replace the key with its provider if you need to stop that copy too. Keys saved for one chat, Gemini Ultra, Modal pairs and keys set up for a proxy are never offered.

A key works without a provider SSHCode knows. SSHCode then has no address to send it to, so each command gets the key itself, only while it runs, and SSHCode filters it from what the command prints. The first time another chat wants a key you saved for all chats, one card asks, for example **Use your Parallel key in this chat?** To associate the key with a provider, ask the agent to name it. A card such as **Use SIDE_KEY with OpenRouter?** tells you whether commands in that chat can also get the key itself.

An agent that asks for the same secret twice in one chat gets your first answer. It shows a second card only when it says the value was wrong, or once the copy was used or deleted.

**Provider credentials** lists sign-ins for linked provider instances. A provider credential does not grant a chat access to a saved API key by name. Use **API keys** to give agents access.

## Where it works

Everything on this page works in the installed app, and in `sshcode serve`
started from your own account with its usual folder, on macOS and Linux. One
approval in a chat then covers every command there.

**With `sshcode serve`**, saving keys and answering key cards needs a browser
signed in as the server's owner. The link it prints opens the app without that
permission:

1. Open the printed link. In **Settings → Connections** choose **Create link**,
   tick **Manage access** as well, and create the link.
2. Open **Devices and links** and copy the new link. If it offers only a code, the
   link is the server's address followed by `/pair#token=` and the code.
3. Open the link in the same browser and choose **Use the link instead**.

Reach the server directly: on that computer, through an SSH tunnel, or at its
Tailscale IP address. T3 Connect, `tailscale serve` and other proxies can't
manage its keys.

On Windows, and in a server started with another `--base-dir`, you can save
keys, and an agent gets a command for one request to a provider SSHCode knows.
Approvals for a chat or repo, connected programs and keys for other providers
are not available there.

## Default keys for projects

In **API keys**, find **Default keys** and select **Choose** beside a provider.

Your chosen providers appear first. Open **More providers** to choose one you haven’t set up, or use **Add provider** for a service outside the list. A matching key name alone never selects a default. Your agents run on your subscriptions. Set a default when you want an agent working on an app or script to use a particular API account for that project’s requests.

Pick a saved all-chat key or paste a new one. Set the expiry in the same step. Changing a saved key’s expiry changes it everywhere you use that key. **1 year** means 365 days. Settings and the daily report warn you during the last week. A key’s expiry in SSHCode controls when SSHCode deletes its copy. The provider can expire or revoke a key sooner.

For **Modal**, select two saved keys or paste the token ID and secret together. Set the expiry once for both fields. When saved keys have different dates, SSHCode shows the earlier one and leaves both dates alone until you change the expiry. A project can use the pair only when both parts are present and current. A single Modal approval covers `MODAL_TOKEN_ID` and `MODAL_TOKEN_SECRET` together.

An agent can request the standard name, such as `OPENAI_API_KEY`, without asking you for the value again. A key granted just to that chat takes precedence. Use the plus button beside a provider for a second account that agents can request by its saved name. SSHCode never promotes it automatically. **Clear default** keeps the saved key under **Other keys**.

Check the destination before saving. SSHCode does not add instructions to keys. Give the agent any project-specific directions in your chat. For a custom provider, enter its trusted HTTPS origin.

**Project requests through SSHCode** shows counts and reported costs for the current key. It includes requests made through the temporary API address and connected jobs that report usage. Other calls may be missing. **Cost unavailable** means SSHCode received no price. A partial amount covers only the requests marked as priced.

For direct requests, SSHCode includes the project name in OpenRouter’s title or a shortened name in OpenAI’s request ID. It uses an application website or billing project ID only when your client supplies one. Choose a project name you are comfortable sharing with these providers.

## Keys for one chat

A chat-only key stays on its computer. Its subagents can use it too. A fork starts a separate chat and gets no copy.

## Approve commands in a chat

Ask the agent to prepare the defaults it needs together. On the access card, review the providers and where each key will go. **This chat** is selected initially. The approval covers commands in that chat and its subagents, including after
restarts and compaction. A fork starts a separate chat.

Most commands reach the provider through SSHCode and never hold the key. A program that reads the key from its environment gets the key itself, under the name you saved it as. The card says so before you allow, and so does the card where you paste or pick a key for a chat. One yes in a chat covers both, so the agent does not ask again for the next script or other arguments. An older approval covers only the provider. The first program that needs the key itself asks once more.

In a Git checkout you can instead choose **All chats in this repo**. For a key with a known provider, the repo’s other chats use its address. The additional permission to get the key itself applies only to the chat you approved and its subagents. Check the roots shown on the card. This includes registered worktrees. An unrelated clone or folder with a similar name does not qualify.

Open **Settings → Providers → API keys** and find **Key approvals** to review the scope, providers and date. **Revoke** stops future use and closes active SSHCode command connections. To invalidate a previously delivered copy, revoke the credential with its provider too.

A long-running command that holds its own keys can keep using them across a server restart. It stops if you revoke access, delete the key or link the chat, or if the key expires. A command using SSHCode’s temporary API address stops when the server closes that address.

## Agent use

Agents use `list_api_keys` to find keys, `request_api_key` for a missing key and `prepare_api_key` to run a command. The agent starts the returned launcher within 60 seconds, once per command. The launcher sets SDK base addresses and temporary placeholders for the selected providers. Clients can make multiple requests during that command. Only the local computer accepts the placeholders. The listener adds the key for the approved destination and refuses redirects and relayed requests.

The OpenAI and Anthropic clients use their normal base URL variables. Gemini uses the API key header. For SDKs with an explicit endpoint option, use the supplied address, for example `server_url=os.environ["MISTRAL_SERVER_URL"]` in Python. `SSHCODE_API_BASE` points to the local listener.

**Modal is different.** Its client requires the actual pair in the child process environment. Only approve code you trust. The launcher filters the output, but a program could copy a credential elsewhere. SSHCode records native command launches separately from HTTP requests. It cannot see the individual calls or charges inside a native client.

SSHCode knows the origins for common provider key names. For a custom API or proxy, an agent passes its HTTPS base and you decide on a card in the chat. An approved proxy receives the actual key on requests from that computer. Disconnecting that route restores the default provider. You can choose Gemini Ultra for Google Gemini project requests.

A service, a job, an MCP server or a custom address gets a key as a lasting connection. The agent asks on a card in its chat, for example **Let run_probe.py use your Parallel key?** **Details** shows the whole command and every public setting. **Allow** gives the key to exactly that, from any chat, until you disconnect it. For a command on the chat's computer the card may add that commands in the chat can also get the key itself. Disconnecting the program leaves that chat approval in place. To end it, revoke **Chat, commands get the key** under **Key approvals**. **Not now** tells the agent to do without. The same request waits on the key in **API keys**, and answering it in either place closes the other. It ends after a day without an answer.

- For commands, jobs and services, the connection fixes the absolute executable and arguments. SSHCode stores a digest of the arguments. A linked program, such as a virtual environment’s `python`, runs under its own name, and only while the link leads to the same file. Use absolute paths for scripts and data. Connected programs start in your home folder with a fixed search path and a clean environment. The launcher passes the key only to the approved program through its environment, standard input or a helper. **Use private file during run** is an explicit option for programs that need a file. The file is unlinked before launch and accessed through an inherited descriptor.
- MCP servers use a private stream to a registered executable or an exact HTTPS endpoint. Use `publicOptions` for public settings such as a region, project ID or API version. Keep other public command flags in the approved arguments. SSHCode compares their digest at launch. Changing the destination or these options requires a new connection. OAuth servers retain their own sign-in.
- For harnesses with a configurable API base, SSHCode gives the harness a local handle for the approved HTTPS service. The credential stays out of the agent shell. The handle expires with the session. Claude Code and Codex keep their plan sign-ins.

For a program that reads a config file, use `delivery=file` and the path variable the tool expects, such as `EXAMPLE_CONFIG`. A public `fileTemplate` can contain one `{{KEY}}` marker. For example, `{"token":"{{KEY}}"}` creates a private JSON config at launch. SSHCode supplies a path through that variable or in place of an entire `{{EXAMPLE_CONFIG}}` argument. You can review the template before connecting. SSHCode keeps the file open for the run and closes it at exit. Only approve tools you trust with the credential and their configured destinations.

## Connected programs

Only connect programs and services you trust. A program that receives a credential can use it. SSHCode filters exact values from standard output and error, including values split across reads. That cannot protect a secret a program transforms, writes to a file, or forwards elsewhere. Disconnecting stops future launches. A standalone program already running may still have the old value.

## Replace a provider key

When a provider rejects a key, choose **Replace API key** on the error card. Enter the new key and choose **Save and try again** to continue on the same model. When available, **Get API key** opens the provider's site. **Also used by** lists other affected accounts. If the key saves but sending fails, choose **Try again**.
