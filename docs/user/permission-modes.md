# Permission modes

Permission modes control when an agent needs your approval to act. New chats use the mode in
**Settings → General → New chats → Permissions** or the project's own default when configured.

Check the mode under the message box before you send. The public build starts in **Auto**.
In builds that remember your choice, changing it in a chat also changes the computer's default
and any permissions override for that project. Check **New chats** again after switching to
**Full access**. In builds that start in **Full access**, the picker changes only this chat.

| Mode                  | Behavior                                                                              |
| --------------------- | ------------------------------------------------------------------------------------- |
| **Supervised**        | Requests approval for commands and file changes.                                      |
| **Auto-accept edits** | Approves file edits automatically; other actions can still require approval.          |
| **Auto**              | Uses the provider's automatic review to approve routine actions and ask about others. |
| **Full access**       | Allows commands and edits without approval prompts.                                   |

Approve or reject requests in the conversation to let the agent continue. Permission modes do
not prevent the agent from asking questions about the task.

You can change the mode while an agent works. A more permissive mode counts from the next turn. A
stricter one ends the running turn on Claude, Cursor, Grok, and other agents that take their
permissions when they start; send a message to go on. Codex applies it from the next turn.

## Provider differences

Providers enforce permissions differently. Some read-only actions can proceed in **Supervised**.
**Auto** uses automatic review on Codex, Claude, Cursor, and Grok; providers without an equivalent,
including OpenCode and Antigravity, fall back to asking. On Grok, commands its review blocks come
to you for approval.

Muse Code offers only **Supervised** and **Full access**. A Muse chat already set to another mode
runs in **Supervised**.

Grok offers no **Auto-accept edits**. A Grok chat already set to it runs in **Supervised**. Grok
file-change approvals offer **Allow all edits this session**. Its command approvals have no
session-wide choice, because Grok would remember that command for the whole project.

In Claude Code's **Auto** mode, Claude reviews routine tool calls. When Claude asks for a decision,
SSHCode shows the approval request. This also applies when Claude falls back to its default mode.

For ACP Registry agents with compatible approval levels, the thread's permission mode also sets
the agent's approval level. See [ACP Registry permissions](./providers-acp.md#permissions-and-terminals).

Antigravity can still send native approval requests in **Full access**. It only offers remembered
approvals for actions that support them.

See the [provider guides](./install.md#providers) for setup and provider-specific limits.
