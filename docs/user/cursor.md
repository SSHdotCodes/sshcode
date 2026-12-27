# Cursor

SSHCode runs Cursor through its SDK in the project on the selected computer.
The Cursor editor and CLI have separate logins. You don't need to launch
`cursor-agent` for a chat.

## Sign in

In the desktop app, choose **Settings → Providers**, select the computer, then
select **Cursor**. Choose **Sign in** and finish in your browser.
On mobile, use **Settings → Provider accounts** for an already configured Cursor instance.

Each instance keeps its own login. **Cursor API key** or a configured
`CURSOR_API_KEY` overrides browser sign-in. Remove that override to use the browser.

Use **Change account** or **Sign out** in the same settings section. Both stop that
instance's running threads and keep their history. Sign-out forgets the saved credential; to revoke
the generated key before it expires, remove it from your Cursor dashboard's API keys.

## Work in a chat

You can change models between turns, attach images and steer Cursor while it
works. A message that can't steer the current turn waits in the queue.

A native Cursor subagent opens as a read-only chat with its activity and final
result. Send instructions through the parent chat. Forking starts a fresh Cursor
session with [portable context](./portable-handoffs.md). Cursor can't rewind its
native conversation.

**Full access** disables Cursor's sandbox. Restricted modes enable it. Cursor's
own review doesn't send interactive approval cards to SSHCode.

## Track usage

Cursor chat sign-in and usage reporting use different credentials. If Usage
can't find your account, check the [Cursor CLI login](./usage.md#understand-your-usage)
on the computer running the chat. On macOS you may need to enable Cursor usage.
