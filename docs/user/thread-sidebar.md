# Working with chats

## Start a chat

On web and desktop, **New chat** normally starts without a project. To stay in
the current project, **Shift-click New chat** or press `mod+shift+n`. To pick
a different one, press `Cmd/Ctrl+K` and choose **New chat in…**.

Check the project, model and permissions before sending. Choose **New worktree**
for a separate Git branch and working folder. To keep working on a branch,
right-click its chat and choose **New chat on** followed by the branch name.

### Start without a project

Press `mod+alt+n` or choose **No project** in the project picker. On mobile,
a fresh chat starts without a project on the computer you use most often.
Tap the computer in the draft to choose another before sending.

Each chat gets its own folder under `scratch` in the data folder shown in
**Settings → Storage**. Deleting the chat leaves its files in place. These
folders have no Git controls. If the data folder itself is in a Git checkout,
start in a project instead.

### Start in the background

In a desktop browser or the desktop app, press `Cmd+Enter` on macOS or `Ctrl+Enter`
on Windows and Linux to start a new chat and immediately open another draft. The
next draft keeps the workspace mode and base branch you selected. With **New
worktree**, each background submission creates its own worktree.

Use [Compare models](./composer.md#compare-models) to send the same prompt to
two to four models. Check the folder before sending. In a project without Git
the agents share the same files.

## Choose what the sidebar shows

Use **Unread** or **Needs you** to narrow the list. **All** clears the filter.
On web and desktop, use **Mark read** from a chat's menu without opening it.
Cmd/Ctrl-click several chats to mark their replies read together. Replies that
arrive after the menu opens stay unread. **Mark unread** flags work to revisit.

Under **Settings → Chats**, use **Row details** to choose which details
appear below each title. **Show chats as boxes** groups chats by what needs
your attention and adds a Board view. Turn it off for the classic list.

To group chats on web or desktop, right-click a chat and choose **Move to tab → New tab…**.
Use the same menu to pick an existing tab or **Remove from tab**.

Choose **Archive** to take a chat out of the sidebar. To bring it back, open
**Settings → Archived chats**, search for its title and choose **Unarchive**.

## Work in two chats

On web and Mac desktop, open a chat, then choose **Open beside** from another
chat's sidebar menu or the command palette. `Option/Alt-click` a sidebar chat to
open it beside the current chat. Use `mod+alt+s` to choose a chat and
`mod+alt+o` to focus the other pane.

Each pane has its own composer. Click a pane to make its chat active for
shortcuts and the files, terminal, and browser panel. You can resize, swap, stack,
or close panes from their headers. The split and its size are remembered on this
device. A narrow window shows the focused chat until there is room for both;
archiving or deleting either chat closes the split. iPhone navigation stays single-chat.

## Give a chat its own window

To keep a chat in view while you work in another one, right-click it in the sidebar, or right-click
its title, and choose **Open in new window**. In a browser it opens as a pop-up, which your browser
may ask you to allow.

The window shows one chat with its files, changes and terminal. Subagent chats you open from it stay
in that window; settings and new chats open in the main one. Links open in your default browser,
because the built-in browser panel stays with the main window.

A window icon marks the chat in the sidebar and brings its window forward. You can still open the
chat in the main window too: an unfinished message is the same in both. In the desktop app, use the
pin at the top left to keep the window above others, and windows you leave open come back after a
restart. To put a chat back, choose **Move to main window** from its title's menu or close the
window.

## Pin and reorder chats

Pin a chat from its menu to keep it above your active work.

On web and desktop, unpinning, settling, snoozing, and archiving a chat each show
a notification with **Undo** for five seconds. Undo restores the chat's previous
state, including its pinned position, and reopens an archived chat you were
viewing. Discarding an unsent draft from the sidebar works the same way: Undo brings
back its text and attachments. `mod+z` triggers the most recent Undo when no text field is focused; see
[Keybindings](./keybindings.md#commands-with-special-behavior).

On web and desktop, you can also drag files from your computer onto any chat row:
the chat opens and the files are attached in its composer, ready for
your next message. The same per-message file limits apply as when attaching
files directly; see [Attach files](./composer.md#attach-files).

On web and desktop, pinning or unpinning a chat keeps the sidebar at your current
scroll position instead of following the chat to its new place in the list.

Pinning does not prevent automatic settlement. Settling a chat removes its pin.

Drag a chat to **Pinned** or **Active** to pin, unpin or reorder it. Drag to
**Settled** to settle it. Drag a settled or snoozed chat back to wake it.
To snooze, use the menu so you can pick a time. Dragging out of **Pinned**
skips the unpin confirmation.

On mobile, open a pinned chat's menu and choose **Arrange chats**. Drag by a
handle, or use **Move up** and **Move down** in the menu. Each drop saves.
Choose **Done** to return. The order syncs across devices.

New chats appear above the active chats you have arranged. Settling clears a chat's active
position, so using **Un-settle** returns it to the top. Pinning and snoozing preserve its active
position until you move it again. Chat activity does not change the order. The settled shelf
continues to use settlement time.

To generate a fresh title from the conversation, open a chat's menu and choose
**Regenerate title**. The action is unavailable while title generation is in progress
or when the connected computer needs a server update.

### Fold working chats (beta)

Turn on **Settings → Chats → Working section (beta)** on web and desktop to move chats that are working or
monitoring into a collapsed **Working** section below the active list. A chat returns to the top
of the active list when it finishes, fails, or needs an approval or answer. The Working section
lists the chat you last sent work to first. Pinned chats stay in the pinned section. Each
device keeps its own choice.

While this is on, the active list is ordered by when each chat last came back to you, so you
cannot drag or move chats within it. Your saved order returns when you turn it off.

## Settle finished work

Choose **Settle** from its menu to move finished work out of the active list
without deleting the conversation. **Un-settle** restores it to active work
and prevents automatic settlement until new activity resumes the usual rules.
Manually settling an idle chat dismisses unanswered async questions and open
secret cards without sending an answer or restarting the agent. Settling also closes the chat's
terminals that wait at an idle prompt, and keeps their output. A terminal that
runs a command, such as a dev server, stays open.

To reclaim disk space from settled work, turn on **Run in the chat's worktree when the
chat settles** for one of the project's actions, or set `"runOnSettle": true` on a
`t3.json` script, for example `cargo clean`. It runs each time a chat in its own
worktree settles, manually or automatically, even if a terminal there still runs a
command such as a dev server. Chats in the project's main checkout skip it, and
a worktree that several chats share waits for the last of them. A worktree holding an
unmerged pull request from another repository also skips it automatically. Its terminal
closes when the command succeeds and stays open when it fails.

On web and desktop, press a chat's **Settle** button and drag up or down to
settle every chat in that section between it and the one you release on.
The **Un-settle** and **Wake** buttons work the same way in their sections.
Press `Escape` while dragging to cancel.

By default, computers settle inactive chats after three days and settle
chats whose pull request merged. A closed pull request can also settle an idle
chat. Work in progress, pending questions or approvals, and live background work
prevent automatic settlement. An open pull request does not prevent inactivity
settlement unless you turn on **Keep chats with a PR** in **Settings → Chats**,
but an old closed or merged pull request does not settle work you
resumed after it closed. Only your own messages count as resuming. A turn that
finished background work or a pull request watch starts on its own does not.

To keep one chat out of the settled shelf no matter how long it sits idle, open its menu,
choose **Auto-settle**, and pick **Disabled**. The current option is checked. Pick
**Enabled** to return to the usual rules. Manual settle, snooze, and archive still work while it
is disabled.

Change these rules in **Settings → Chats** on web, desktop, and mobile.
They continue to run when your apps are closed. On web and desktop, choose a computer at the
top to change only its rules, or **All computers** to update connected computers together.
Mixed values show where the selected computers disagree. Mobile applies these
rules to connected computers that support shared settings. Offline computers
and older servers keep their previous values. Changing a rule does not reopen
already settled chats.

## Link a pull request

The server finds the PR for each unsettled chat's saved branch, even when your
apps are closed. Settled chats keep their saved links. Update the server if
automatic branch links do not appear.

On web and desktop, right-click a pull request link in a chat and choose
**Link to chat** to select a different PR. Use **Unlink from chat** on the
same link to return to the branch PR, if one exists.
The linked pull request participates in automatic settlement.

## Find and reference work

On web and desktop, open the command palette with `Cmd/Ctrl+K` to search chats
across connected computers. Sidebar search on web, desktop, and mobile starts
message search after two characters. It combines keywords and meaning, includes
archived chats, and opens results at the matching message.

Use remembered title words, a model or harness name, or part of a file name.
You can combine a model name with a topic, such as `opus invoices`.
To find a linked pull request, enter `#83`, `PR 83`, or paste its URL.
You can enter words in any order or ask a short question. When nothing has a word as
you typed it, search looks for the closest one. Select **More results** when a
search has more history to check. Open **Find in chat** from the iPhone chat
header to search the conversation you are reading, including older messages.

If you remember the day, try `Dec 25 shipping`, `shipping on 2026-12-25`,
`shipping from today` or `the chat from yesterday about shipping`. This favors
chats last active that day on each computer and keeps other matches available.
For the previous Monday through Sunday, try `shipping last week` or `last week shipping`.

Search stays on the connected machine. If its local embedding model is unavailable,
keyword search still works. Check progress or rebuild the index in **Settings →
Storage → Search** (on mobile, **Settings → About SSHCode → Client Storage**).

In the command palette, abbreviated letters in order also work, so `kbnav` can find
“Keyboard navigation”. Exact matches on chat IDs, project names, and other fields
appear before abbreviated title matches, with recent chats first within each match tier.
Broad searches show the best 100 matches. Add more of the title to narrow the list.

On web and desktop, start a palette search with `is:working`, `is:waiting`,
`is:failed`, `is:limited`, `is:approval`, `is:input` or `is:ready` to find chats
in that state. Start with `is:subagent` to search subagents instead. For example,
`is:subagent is:working parser` finds busy subagents by title or project.
Use `has:draft` for chats with an unsent reply on this device, `has:pins` for chats
with pinned messages, or `is:muted` for chats with notifications off.
Use `pr:open` or `pr:merged` to find chats by a pull request’s last known state.
This includes pull requests found from the branch once the sidebar or pull request
list has loaded them. `pr:failing` finds open pull requests with failing checks.
These filters use the current chat list on connected computers and skip message history.
After opening a match, reopen the palette and choose the last filter at the bottom
to use it again. Only the filter stays in this window, without the words after it.

### Find a pinned reply

On web and desktop, choose **Pin message** on an agent reply. Open the pin
in the chat header to jump back to the reply or unpin it.

Choose **All chats** there or **Pinned messages** in the command palette
to see pins across connected computers, including archived chats
and subagents. Search reply previews (up to 240 characters) or enter a chat,
project or computer name. With names hidden, the list omits reply previews
and searches the names shown on screen.

### Find actions and files

The palette remembers recently used actions on this device. Start a search with
`>` to show only actions, including layout choices and settings sections.

Choose **Search project contents** and turn on **Filter files** to narrow a
search. Separate patterns with commas. For example, include `src/**/*.ts` and
exclude `*.test.ts` to search TypeScript source files under `src`. A filename
matches anywhere, a path starts at the project root, and a trailing slash
includes a folder’s contents. Turn the filter off to search the whole project.

Use **Settings → Keybindings** to find or customize shortcuts for searching files
and copying a chat reference. A copied reference uses the chat's pull request
link when available, otherwise its chat ID. See [keybindings](./keybindings.md)
for custom configuration.

To pass several chats to an agent, Cmd/Ctrl-click their sidebar rows on web
or desktop. Right-click the selection and choose **Copy chat names and IDs**.
Each line includes the computer. Paste the list into a message and say what
you want the agent to do.

## Export a chat

On web and desktop, open the chat title menu or right-click its sidebar row and
choose **Export chat**. Standard pairing doesn't grant export access. **Markdown**
lays out the conversation with expandable work entries. **JSON** saves the
complete transcript as one structured file.

Both formats include earlier turns and tool output, which can contain private
information. Attachments are listed by name. Their contents stay on the original
computer. You can export chats larger than the 50 MiB limit for attaching a chat
to a message.

## Inspect agent work

**Limited** means the provider stopped on a usage or rate limit. The conversation
keeps the provider's explanation. Retry after the limit resets, or switch to
another provider instance.
On web and desktop, press **Resume** in an empty composer to continue a limited
or interrupted turn manually.
Queued messages stay saved while the limit blocks the chat. They run after
the continuation finishes. If the queue was held by a restart, resume it then.

When the provider reports a reset time, choose **Resume at reset** to schedule a
continuation. You can cancel it from the chat. Enable **Continue stopped
chats** in **Settings → Chats** to schedule limit stops by default. It also continues
chats that stopped because an account was signed out, once you sign in again.
The computer must be running when the reset arrives; it resumes overdue
continuations after a restart. Sending a new message, archiving, or settling the
chat prevents a pending continuation from starting.

Choose **Snooze until reset** to hide the chat until its allowance returns.
Snooze and auto-resume are independent: snooze alone wakes the chat without
sending a message; enabling both wakes and continues it. **Wake now** cancels
the snooze. Enable **Snooze limited chats** in **Settings → Chats** to
snooze limit stops by default. Both switches start off. Providers without a reset time offer manual
retry and the normal snooze choices.

On web and desktop, use **Agents** to follow work delegated to subagents.
In the chat’s info panel, choose **All … on one page** to search the team,
including older reports. Combine words from a name, activity, model, computer
or status. For example, `finished retry` finds finished work mentioning a retry.
Press Enter to open a single match or Escape to clear the search.
Use the arrow at the end of a row to read or copy a saved report. You can
open several reports together and keep your search in place.

Open a finished subagent’s chat from the list or a group of reports. If there
are several results, the arrows in the header follow the list you opened,
including your filter. Settling or archiving a chat takes you to the next
result. **Back** returns to the list.

Stop on a chat also stops the subagents it delegated to. With your next message
the agent is told which ones, so it can take them up again.

You can message a subagent chat like any other. The exception is a subagent
that runs inside the agent's own program, such as one started by Claude Code
itself: message its parent chat instead. When such a subagent needs an
approval or an answer, the parent chat asks for it.

Expand a tool call in the conversation to see its full command and output.
Summaries shorten shell wrappers and can still describe the latest call after it
finishes; the call's own result shows its status.

## Message every agent at once

On web and desktop, open the command palette and choose **Broadcast a message** to
send one message to every agent that is working or waiting, on all connected
computers. Use it for things like "save your work, I'm restarting in 5 minutes".
To reach only one chat's subagents, choose **Message all subagents** from that
chat's menu.

Chats that wait for your answer or approval are listed but not ticked, because a
message does not answer them. Working agents get the message in their current turn
when they can take one. Waiting agents start a new turn. Anyone who finishes before
you send is skipped.

If some may not have got it, the dialog stays open with those and the reason. **Try
again** sends only to them, and never twice to the same chat.

To write to certain chats only, select them in the sidebar with Cmd-click or
Ctrl-click, open the menu of one of them and choose **Message**. This reaches idle
chats too: they start a new turn. **Stashed prompts** below the message puts in a
prompt you saved earlier and keeps it in the stash.

## Snooze until later

Choose **Snooze → Custom…** from a chat's menu to pick a date and time in your
local time zone, or a duration in minutes, hours, or days. Durations start when
you confirm; one day means 24 hours. On web and desktop, you can also snooze
several selected chats together. Choose **Wake chat** to bring a chat back early.

## Mute one chat

Choose **Mute notifications** from a chat's menu to stop its alerts and sounds,
including your phone's and those of its subagents. The chat still shows when it
needs you. The choice applies on all your devices until you choose
**Unmute notifications**. On web and desktop, Cmd/Ctrl-click several chats and
right-click the selection to mute or unmute them together. Each count shows how
many chats will change.

## Check several chats at once

On web and desktop, open **Overview** in the sidebar to see requests that
need you, work in progress and recently finished chats. If it's missing,
enable **Overview (prototype)** in **Settings → Chats**. With Claude or
Antigravity signed in, you can ask about your chats and use `@` to name one.

## Save ideas in Notes

Open **Notes** from the desktop sidebar or command palette, or use `mod+shift+i`.
On iPhone, tap the checklist button in the chats header; on iPad, Notes is also
in the sidebar. Ideas sync between clients connected to the same computer.
If you connect to several computers, choose the same one on both devices.

On web and desktop, select part of an agent's reply and choose **Save to Notes**.
It saves the text on the chat's computer. Choose **Open Notes** in the confirmation
to go straight to that computer's list.

Press Enter in **Add an idea…** to capture ideas in quick succession. Check off
finished ideas to move them into **Done**, where you can uncheck them or clear
completed items. Edit an idea in place, drag its handle to reorder it on desktop,
or swipe left to delete it on iPhone.

Use **Start a chat** on an idea to open a new draft without a project. Its text
is ready in the composer for you to review and send. The idea stays in Notes.
