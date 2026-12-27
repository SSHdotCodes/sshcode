# Working with threads

Use a new thread for a separate task. Choose **New worktree** when its code changes
need a separate branch and working directory.

## Start a thread

On web and desktop, a new thread keeps the current project and carries your model
and mode selections, unless the destination project has its own model default.
Its branch and workspace mode come from your configured defaults. To continue in
an existing worktree, use **New thread in this worktree** from the branch toolbar.

When you change a new thread's project, SSHCode stays in the current environment
if that project exists there. Otherwise it selects an environment that has it.

### Start without a project

A thread does not need a project. To start one without a project, click **or
start without a project** under a new thread's heading, pick **No project** from
the project menu in that heading or from **New chat in...** in the command
palette, or press `mod+alt+n`. It starts on your current machine; before sending, pick another machine
from the machine menu to move it there. On mobile, new chats start without a
project, on the machine where you start most of your chats, even while that machine
reconnects; tap the machine chip in the draft to switch machines.

Each thread without a project works in its own folder under `~/.sshcode/scratch` (the
`scratch` folder of your SSHCode data directory), named after its date, the first words
of its first message, and a short id, like
`2026-09-25-convert-these-pngs-to-webp-a1b2c3d4`. Deleting a thread keeps its
folder, so the files the agent wrote stay until you delete them. Branch, worktree, and diff controls stay hidden because
these folders are not Git repositories. This is unavailable when the data
directory itself sits inside a Git checkout.

### Start in the background

In a desktop browser or the desktop app, press `Cmd+Enter` on macOS or `Ctrl+Enter`
on Windows and Linux to start a new thread and immediately open another draft. The
next draft keeps the workspace mode and base branch you selected. With **New
worktree**, each background submission creates its own worktree.

To send the same prompt to several models on web or desktop, **Shift-click** models
in a new thread's model picker to add or remove them. A regular click returns to a
single model. Choose a base branch and send. Each selection starts a separate thread
and worktree while you stay in the new thread composer. This requires a Git project.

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

## Pin and reorder threads

Pin a thread from its menu to keep it above your active work.

On web and desktop, unpinning, settling, snoozing, and archiving a thread each show
a notification with **Undo** for five seconds. Undo restores the thread's previous
state, including its pinned position, and reopens an archived thread you were
viewing. Discarding an unsent draft from the sidebar works the same way: Undo brings
back its text and attachments. `mod+z` triggers the most recent Undo when no text field is focused; see
[Keybindings](./keybindings.md#commands-with-special-behavior).

On web and desktop, you can also drag files from your computer onto any thread row:
the thread opens and the files are attached in its composer, ready for
your next message. The same per-message file limits apply as when attaching
files directly; see [Attach files](./composer.md#attach-files).

On web and desktop, pinning or unpinning a thread keeps the sidebar at your current
scroll position instead of following the thread to its new place in the list.

Pinning does not prevent automatic settlement. Settling a thread removes its pin.

On web and desktop, drag a thread between sections to change its state. Drag a thread up into
the pinned section to pin it at the spot you drop it; drag a pinned thread down into the active
list to unpin it. Dragging a thread onto the **Settled** header settles it, and dragging a settled
thread into the active list un-settles it. A snoozed thread can be dragged out of the snoozed
shelf, which wakes it, but threads cannot be dragged into the shelf because snoozing needs a wake
time. Dragging a pinned thread out of the pinned section does not ask for unpin confirmation.
Pinned and active boundary labels appear only while dragging, without moving the rows. The
other rows slide aside to show where the thread will land. When you cross into another section,
the dragged thread shows the action the drop performs, with its icon: **Pin**, **Unpin**,
**Settle**, **Un-settle**, or **Wake**. Its status and hover actions hide during the drag. A pinned
thread keeps its pin only while it stays in the pinned section; once it leaves, the badge takes
over. Reordering within the same section shows no badge. When there are no pins, drag to the top
edge to pin a thread. Section labels stay readable for the whole drag, and the section the
thread is over takes the accent color. Section labels also
identify empty sections and a collapsed settled shelf.

Drag within the pinned or active section to change its order. Other rows slide aside to show the
spot where the thread will land. Drops into either section keep the position you choose. The
mobile thread list is one list instead: pinned threads first, then threads that are working or
waiting on you, then everything else by latest activity, with snoozed threads collapsed at the
bottom. To change the pinned order on mobile, open a pinned thread's menu and choose **Arrange chats**. Drag a handle within or between
**Pinned** and **Active** to reorder, pin, or unpin. Drop onto the **Settled** divider to
settle a thread. The dragged card shows the action before you release it. Expand **Snoozed**
or **Settled** to drag a parked thread back into either live section. Each drop saves; **Done** returns to the thread list.
**Move up** and **Move down** are also available in the thread menu. The server
saves the order, so it survives a refresh and appears on your other connected devices.

On web and desktop, the list also animates section changes made with thread actions such as
**Pin**, **Settle**, and **Snooze**. These transitions respect your system's reduced-motion
preference. While dragging, rows follow the insertion gap without replaying a second transition
after the drop.

New threads appear above the active threads you have arranged. Settling clears a thread's active
position, so using **Un-settle** returns it to the top. Pinning and snoozing preserve its active
position until you move it again. Thread activity does not change the order. The settled shelf
continues to use settlement time.

If dragging is unavailable for one environment, update the SSHCode server running in that
environment. Pinned and active reordering require server support. Threads from older servers keep
their default order until the server is updated.

To generate a fresh title from the conversation, open a thread's menu and choose
**Regenerate title**. The action is unavailable while title generation is in progress
or when the connected environment needs a server update.

Agents connected through SSHCode can use the same server-owned metadata workflow to
rename a thread, regenerate its title, or link and unlink a pull request. These changes
appear on web, desktop, and mobile without requiring the originating browser to remain
open.

### Fold working threads (beta)

Turn on **Settings → Chats → Working section (beta)** on web and desktop to move threads that are working or
monitoring into a collapsed **Working** section below the active list. A thread returns to the top
of the active list when it finishes, fails, or needs an approval or answer. The Working section
lists the thread you last sent work to first. Pinned threads stay in the pinned section. Each
device keeps its own choice.

While this is on, the active list is ordered by when each thread last came back to you, so you
cannot drag or move threads within it. Your saved order returns when you turn it off.

## Settle finished work

Choose **Settle chat** from its menu to move finished work out of the active list
without deleting the conversation. **Un-settle chat** restores it to active work
and prevents automatic settlement until new activity resumes the usual rules.
Manually settling an idle thread dismisses unanswered async questions and open
secret cards without sending an answer or restarting the agent. Settling also closes the thread's
terminals that wait at an idle prompt, and keeps their output. A terminal that
runs a command, such as a dev server, stays open.

To reclaim disk space from settled work, turn on **Run in the thread's worktree when the
thread settles** for one of the project's actions, or set `"runOnSettle": true` on a
`t3.json` script, for example `cargo clean`. It runs each time a thread in its own
worktree settles, manually or automatically, even if a terminal there still runs a
command such as a dev server. Threads in the project's main checkout skip it, and
a worktree that several threads share waits for the last of them. Its terminal
closes when the command succeeds and stays open when it fails.

On web and desktop, press a thread's **Settle** button and drag up or down to
settle every thread in that section between it and the one you release on.
The **Un-settle** and **Wake** buttons work the same way in their sections.
Press `Escape` while dragging to cancel.

By default, environments settle inactive threads after three days and settle
threads whose pull request merged. A closed pull request can also settle an idle
thread. Work in progress, pending questions or approvals, and live background work
prevent automatic settlement. An open pull request does not prevent inactivity
settlement unless you turn on **Keep chats with a PR** in **Settings → Chats**,
but an old closed or merged pull request does not settle work you
resumed after it closed. Only your own messages count as resuming. A turn that
finished background work or a pull request watch starts on its own does not.

To keep one thread out of the settled shelf no matter how long it sits idle, open its menu,
choose **Auto-settle behavior**, and pick **Disabled**. The current option is checked. Pick
**Enabled** to return to the usual rules. Manual settle, snooze, and archive still work while it
is disabled.

Change these rules in **Settings → Chats** on web, desktop, and mobile.
They continue to run when your apps are closed. On web and desktop, choose an environment at the
top to change only its rules, or **All environments** to update connected environments together.
Mixed values show where the selected environments disagree. Mobile applies these
rules to connected environments that support shared settings. Offline environments
and older servers keep their previous values. Changing a rule does not reopen
already settled threads.

## Link a pull request

The server finds the PR for each unsettled thread's saved branch, even when your
apps are closed. Settled threads keep their saved links. Update the server if
automatic branch links do not appear.

On web and desktop, right-click a pull request link in a thread and choose
**Link to chat** to select a different PR. Use **Unlink from chat** on the
same link to return to the branch PR, if one exists.
The linked pull request participates in automatic settlement.

## Find and reference work

On web and desktop, open the command palette with `Cmd/Ctrl+K` to search threads
across connected environments. Sidebar search on web, desktop, and mobile starts
message search after two characters. It combines keywords and meaning, includes
archived chats, and opens results at the matching message.

Use remembered title words, a model or harness name, or part of a file name. You
can enter words in any order or ask a short question. When nothing has a word as
you typed it, search looks for the closest one. Select **More results** when a
search has more history to check. Open **Find in chat** from the iPhone chat
header to search the conversation you are reading, including older messages.

Search stays on the connected machine. If its local embedding model is unavailable,
keyword search still works. Check progress or rebuild the index in **Settings →
Storage → Search** (**Client Storage** on mobile).

In the command palette, abbreviated letters in order also work, so `kbnav` can find
“Keyboard navigation”. Exact matches on thread IDs, project names, and other fields
appear before abbreviated title matches, with recent chats first within each match tier.
Broad searches show the best 100 matches. Add more of the title to narrow the list.

The palette remembers recently used actions on this device. Start a search with
`>` to show only actions, including layout choices and settings sections.

Use **Settings → Keybindings** to find or customize shortcuts for searching files
and copying a thread reference. A copied reference uses the thread's pull request
link when available, otherwise its thread ID. See [keybindings](./keybindings.md)
for custom configuration.

## Inspect agent work

**Limited** means the provider stopped on a usage or rate limit. The conversation
keeps the provider's explanation. Retry after the limit resets, or switch to
another provider instance.
On web and desktop, press **Resume** in an empty composer to continue a limited
or interrupted turn manually.
Queued messages stay saved while the limit blocks the thread. They run after
the continuation finishes. If the queue was held by a restart, resume it then.

When the provider reports a reset time, choose **Resume at reset** to schedule a
continuation. You can cancel it from the thread. Enable **Continue stopped
chats** in **Settings → Chats** to schedule limit stops by default. It also continues
chats that stopped because an account was signed out, once you sign in again.
The environment must be running when the reset arrives; it resumes overdue
continuations after a restart. Sending a new message, archiving, or settling the
thread prevents a pending continuation from starting.

Choose **Snooze until reset** to hide the thread until its allowance returns.
Snooze and auto-resume are independent: snooze alone wakes the thread without
sending a message; enabling both wakes and continues it. **Wake now** cancels
the snooze. Enable **Snooze limited threads** in thread behavior settings to
snooze limit stops by default. Providers without a reset time offer manual
retry and the normal snooze choices.

On web and desktop, use **Agents** to follow work delegated to subagents.
Stop on a thread also stops the subagents it delegated to.

You can message a subagent thread like any other. The exception is a subagent
that runs inside the agent's own program, such as one started by Claude Code
itself: message its parent thread instead. When such a subagent needs an
approval or an answer, the parent thread asks for it.

Expand a tool call in the conversation to see its full command and output.
Summaries shorten shell wrappers and can still describe the latest call after it
finishes; the call's own result shows its status.

## Message every agent at once

On web and desktop, open the command palette and choose **Broadcast a message** to
send one message to every agent that is working or waiting, on all connected
computers. Use it for things like "save your work, I'm restarting in 5 minutes".
To reach only one thread's subagents, choose **Message all subagents** from that
thread's menu.

Threads that wait for your answer or approval are listed but not ticked, because a
message does not answer them. Working agents get the message in their current turn
when they can take one. Waiting agents start a new turn. Anyone who finishes before
you send is skipped.

If some may not have got it, the dialog stays open with those and the reason. **Try
again** sends only to them, and never twice to the same thread.

## Snooze until later

Choose **Snooze → Custom…** from a thread's menu to pick a date and time in your
local time zone, or a duration in minutes, hours, or days. Durations start when
you confirm; one day means 24 hours. On web and desktop, you can also snooze
several selected threads together. Choose **Wake chat** to bring a thread back early.

## Mute one chat

Choose **Mute notifications** from a thread's menu to stop its alerts and sounds,
including your phone's and those of its subagents. The thread still shows when it
needs you. The choice applies on all your devices until you choose
**Unmute notifications**.

## Save ideas in Notes

Open **Notes** from the desktop sidebar or command palette, or use `mod+shift+i`.
On iPhone, tap the checklist button in the threads header; on iPad, Notes is also
in the sidebar. Ideas sync between clients connected to the same environment.
If you connect to several environments, choose the same one on both devices.

Press Enter in **Add an idea…** to capture ideas in quick succession. Check off
finished ideas to move them into **Done**, where you can uncheck them or clear
completed items. Edit an idea in place, drag its handle to reorder it on desktop,
or swipe left to delete it on iPhone.

Use **Start a chat** on an idea to open a new draft without a project. Its text
is ready in the composer for you to review and send. The idea stays in Notes.
