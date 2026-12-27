# ACP providers

SSHCode can run installed ACP commands or coding agents from the official
[ACP Registry](https://agentclientprotocol.com/get-started/registry). Registry agents bring their
own models, tools, and sign-in, while SSHCode provides projects, threads, checkpoints, and task
delegation.

For Google accounts, see the [built-in Antigravity setup](./providers-antigravity.md).
The `antigravity-acp` registry entry is a separate option.

SSHCode prefers the current ACP v2 preview protocol and uses its richer messages, usage, plans,
configuration, compaction, and agent-terminal updates when the agent supports them. It also
negotiates ACP v1 for Registry agents that have not migrated yet, so agents such as Pi continue to
work through the same generic integration.

## Add an agent

1. Open **Settings → Providers**.
2. Select **Add provider** and find **Choose an agent** under **ACP Registry**.
3. Search for the agent and select **Add** on its result. If the list won't load,
   choose **Enter manually** and enter its registry ID.
4. Confirm the name and instance ID, then complete the agent's sign-in step.

Search only shows agents that can run on the connected server. Registry agents are third-party
code; review an agent's source and license before adding it.

## Add a local command

In **Settings → Providers → Add provider**, select **Local ACP command**. Enter the executable
name or path on the selected environment, add one literal argument per row, then choose **Next**
to give the provider a label. For DeepSeek Harness, use `dsh` with arguments `--profile` and `acp`.

Local commands require no registry entry or download. Environment overrides apply to the command;
credentials and skills remain managed by the installed agent or its wrapper. Models and reasoning
options come from ACP, including model IDs that contain JSON. SSHCode launches the executable directly
without expanding shell expressions.

## Where agents run

Registry agents always run on the machine that hosts your SSHCode server. That stays true when you
connect through `app.t3.codes`, T3 Connect, or a relay.

Agents install under `tools/<agent-id>/<version>/` inside SSHCode's data folder. SSHCode verifies SHA-256 when the Registry entry
provides one; entries without a checksum retain the Registry's HTTPS distribution guarantee.
Registry `npx` and `uvx` packages use SSHCode-managed npm prefixes and Python tool directories at the exact
version published by the Registry. Their commands are available in a new server terminal for
sign-in and direct use. Removing an agent's last provider instance removes SSHCode-managed binary files
but keeps package installs. To use an existing local binary, set **Executable override** explicitly.

## Signing in

Open the agent's account section in **Settings → Providers** on web or desktop. Choose
**Sign in** and, if the agent offers several methods, select one. For an installed, configured
provider, mobile also offers **Settings → Provider accounts**.

Browser sign-in shows the agent's URL and waits for you to open or copy it before telling the
agent to proceed. The page opens on your device, while the agent runs on the environment.
Terminal methods run in an in-app terminal on that environment. On mobile, send responses
through the terminal response field. SSHCode reconnects after terminal login and waits for the
agent to confirm sign-in before reporting success. You can cancel or retry an expired attempt.

Browser and terminal sign-in leave credentials in the agent's own store. Agents that use API keys
through environment variables still take those keys in the instance's environment settings.
A configured environment or agent home applies to both sign-in and chat.

If the agent advertises logout, choose **Sign out**. Changing a shared agent login stops running
threads for instances of that same agent on the environment. Thread history and workspace files
are kept. ACP does not describe account isolation, so adding another instance does not guarantee
a separate account; use the agent's own configuration to isolate accounts when supported.

If an agent cannot complete its advertised flow remotely, its CLI remains available on the
server. For example, Codex supports `codex login --device-auth`, and Grok Build supports
`grok login --device-auth`.

## Models and options

The model picker lists the models the agent reports. If the agent reports none, or hides some, add
your own model IDs with **Add custom model** under **Models**.

Other settings the agent offers, such as reasoning effort or approval mode, appear in the
composer's model options menu like they do for built-in providers. Agents with their own plan and
build modes offer them in **Work mode**. Models and options that change while an agent
is running update the picker without waiting for another provider probe.

## Commands and skills

Slash commands the agent provides appear under **Provider** in the `/` menu while a session is
running. Commands the agent names with a `$` prefix appear in SSHCode's `$` skill menu instead.

## Native sessions

When an agent advertises ACP session listing and import support, expand its provider card,
choose a project, and select **List sessions**. Choosing **Import** creates a chat
backed by that native session. Importing the same agent session again returns the existing thread,
including when another client performs the import.

The thread keeps the native session's title and last-update value as provider metadata without
overwriting a title you set in SSHCode. Agents that report ACP context usage drive the composer's
context meter and cumulative cost metadata. Text resources and links render as assistant output;
binary resources, images, and audio that SSHCode cannot render yet appear as explicit placeholders
instead of disappearing.

## Permissions and terminals

Registry agents follow their own sandbox and approval rules. When an agent advertises compatible
approval levels, use the composer's lock to change them. The lock also reflects changes the agent
reports. Use **Work mode** for choices such as **Ask** and **Plan**. On Devin, those work modes
apply while selected and the approval level takes effect in **Code**.

For agents with two speed choices, click the bolt in the composer to switch speeds. The lit bolt
indicates a faster speed. Agents with more choices open a speed menu.

When a registry agent asks for approval, SSHCode answers by the thread's
[permission mode](./permission-modes.md): **Supervised** shows the request in the conversation,
**Auto-accept edits** approves edits and shows the rest, and **Auto** and **Full access** approve
automatically. File reads and searches never wait for approval.

Devin runs its commands through SSHCode's terminals, and those commands follow the thread's
permission mode. For other agents, SSHCode shows the command, output, and exit status the agent
reports but does not run or stop their terminals.

Registry agents can schedule work and use SSHCode's MCP tools. Child-task presentation depends on what
the agent exposes: ACP has no portable native subagent-lineage contract, so richer delegation views
remain agent-specific.

## Checkpoints

When you [edit an earlier prompt](./composer.md#edit-an-earlier-prompt), SSHCode
starts a fresh session and sends the retained conversation as text. Check the
confirmation to see whether you can restore files too. Repeat any important
requirements that might fall outside the [handoff limit](./portable-handoffs.md).

Registry instances are not used for SSHCode's app-owned text generation, such as thread titles, commit
messages, branch names, or pull request descriptions. Configure a text-generation-capable provider
for those actions.

## Advanced configuration

- **Executable override** runs an existing local executable instead of the managed distribution,
  keeping the registry-declared arguments and environment.
- **Authentication method** picks a specific method when the agent advertises more than one.
- **Add custom model** adds a model ID the agent does not report.
