# Messages and context

Give the agent a task in the composer. Add files, quote a previous response, or
include a skill when the task needs more context.

Messages can contain up to 120,000 characters. Longer drafts stay in the composer
so you can shorten them or split them into several messages.

## Compare models

On Mac or web, start a new chat, open the composer’s **+** menu and choose **Compare models**.
Choose two to four models, then send your prompt. Each chat receives the same
attachments and context. Git folders give each chat a separate worktree. With
**No project**, each chat gets its own scratch folder. Existing non-Git projects
share their folder.

To return to a single model before sending, choose **Stop comparing** from the **+** menu.

The sidebar keeps the comparison in one row. Read the chats side by side and use
the shared composer to follow up with all of them. Answer approvals and questions
in the chat that asks. On iPhone, open the comparison and choose a member to read
or reply to it.

Choose **Continue with this** to keep working in one chat. The others stop and
move to **Settled**, where you can reopen them. Their history stays saved.

## Control a running Claude Code CLI session

On iPhone, open the **Terminal** chat tab (on Mac, the **Terminal** server in the
Discord-style sidebar). It lists open Claude Code CLI sessions with Remote Control enabled, marked
**Terminal session**, in place of your chats; choose a chat filter such as **All**
to go back. Open a session to read its output, send messages, stop a turn,
or answer a simple tool approval received while connected. Prompts that need extra
interaction, and approvals already waiting when you connect, can be answered in the CLI.

The list talks to one machine at a time. When every machine is selected, that
machine is your primary host. An older SSHCode asks you to update it and is
not contacted. Search filters the sessions on this device. A message that
fails to send stays in the composer.

The original CLI keeps running with its own tools and settings. Leave the computer
awake and the CLI open. Enable Remote Control in Claude Code with `/rc` if needed;
sessions that already enable it automatically need no extra setup. On Mac, allow
SSHCode to use the Claude Code login if macOS asks.

## Move an SSHCode chat to Terminal

On a local Mac, choose **Open in Terminal** from the chat menu or command palette
to continue a chat in its native CLI. SSHCode stops its run before opening Terminal
in the chat's folder, including its worktree. This works with your own Codex or
Claude Code installation and an existing native session. Managed and remote
runtimes aren't supported.

When you're done, quit the CLI in Terminal and choose **Bring back** in SSHCode.
The next turn resumes that session with its Terminal context. A timeline divider
marks the time away; Terminal messages aren't copied into the chat. Sending stays
locked on every device until you bring the chat back. Restarting the server clears
that lock, so quit the CLI before sending after a restart.

## Wait for background work

Ask an agent to monitor a build log, wait for a service to become ready, or watch
status changes. It can start a background monitor and end its turn, then resume
when the command prints a line or exits. A monitor also resumes the agent once
when its job keeps repeating the same error, or runs well past the time the agent
expected. Use a full-access thread in Default
mode for app-owned shell monitors. Claude Code can use its native Monitor tool.

App-owned monitors time out after one hour by default. An agent can choose up to
24 hours, or make a monitor persistent until stopped. Stop the thread, or archive
or delete it, to end its monitors. Plan mode leaves them running. After a server restart, a long job the agent
marked as durable is still running and a check it marked as restartable starts
again. Any other monitor ends, and the agent is told.

A monitor that keeps printing wakes a waiting agent less and less often, with up to
10 minutes between wakes. Ask for a wake on certain lines to hear about those sooner.

On Linux with a recent systemd, a program an agent leaves running on its own, such as a dev
server started with `nohup`, keeps running after the idle agent closes and after a server
restart. Settle, archive, or delete the thread to end it. Pressing Stop during a later turn or
signing out of the agent's account ends it too.

## Paste long text

Pasting 32 KiB or more of text adds that fragment as a text-file attachment so
the agent can inspect it without filling the model context. A smaller paste also
becomes an attachment when inserting it would exceed the message limit. On a
hardware keyboard, use `Cmd+Shift+V` on Apple devices or `Ctrl+Shift+V` elsewhere
to keep a large paste editable in the composer instead.

## Formatting

With **Rich text composer** enabled under **Settings → Chats → Advanced**,
the composer writes Markdown and shows it styled as you type. Markers such as
`**` stay in the text and show beside the styled words when your cursor is on
them. Lines starting with `- `, `1. `, `- [ ] `, `> `, `# ` or `---` become lists,
task lists, quotes, headings and rules; ` ``` ` followed by Enter opens a code
block. What you typed is what the agent receives, markers and numbering
included, and `#1234` without a space still looks up a pull request.

By default, Enter sends. Change this under **Settings → Chats → Send shortcut**.
In a list or quote, **Shift+Enter** continues it, and Shift+Enter
on an empty line leaves it; **Tab** nests a list item. In a code block, Enter
starts a new line at the current indentation, **Tab** and **Shift+Tab** indent
the selected lines, and a closing ` ``` ` followed by Enter, or two blank lines
at the end, leave the block. **Backspace** at the start of a code block turns it
back into plain lines. Choose the language in a code block's corner to change
it. Very large code blocks are shown without syntax highlighting.

## Typos

SSHCode fixes misspelled words as you type. It learns names from your project. To
undo a fix, press **Backspace** right after it or click the word.

The spelling model runs on your own device. The app downloads it once, about
230 MB, from Hugging Face. Your text isn’t sent anywhere. To switch it off, open
**Settings → Chats** and turn off **Fix typos as you type**.

## Emoji

On web and desktop, type `:ta` to find `:tada:` and other emoji. Use the arrow
keys to choose a suggestion, then press Enter or Tab to insert it. Escape closes
the suggestions. You can also open **Choose emoji** to search by name or keyword;
your recent choices stay on this device.

Shortcodes such as `:tada:` display as emoji in messages on web, desktop and
mobile. Inline code and code blocks keep their literal text. Messages containing
only one to three emoji appear larger.

## Attach files

Attach up to 100 files per message. Each image can be up to 10 MiB, with at most
80 MiB of images in one message. Other files, including videos, can be up to
50 MiB each, subject to the environment's upload support and limit. The mobile app
can send files up to 2 GiB when the environment is up to date and the connection is
end-to-end encrypted or goes straight to the machine over LAN or Tailscale. The agent
receives them on the environment's machine. Provider and model limits still
apply, including images already in the conversation. In Antigravity, Gemini can
open attached videos and hear their sound. It can also listen to WAV, M4A,
MP3, Ogg, and Opus recordings. For AAC and FLAC up to 20 MiB, SSHCode uses
FFmpeg when installed on the environment machine to repackage the audio
without re-encoding it.

You can ask an agent to send workspace files to another chat or a subagent in
the same environment, up to 50 MiB total per handoff.

On web and desktop, when your draft has two or more files or pictures, choose
**+ → Remove all attachments**. Your words, comments, and other context stay in
the message. Select **Undo** to put everything back in place, or use Cmd+Z
on Mac or Ctrl+Z on Windows and Linux while editing that draft.

Uploads begin when you add an attachment. On web and desktop, you can send while
uploads finish; the message appears as sending until its attachments are ready.
If the connection drops during an upload, the mobile app continues it after
reconnecting. If an upload fails, recover the message and retry or remove the failed
attachment.
Question answers and messages redirecting a pending approval wait for uploads
before sending. On web and desktop, pictures, pasted text, and files up to 50 MiB in
an unsent message survive a reload or restart, even during an upload.
Attach a larger file again if you reload before its upload finishes.

You can drag or paste images into the web or desktop composer. HEIC and HEIF
photos are converted to JPEG there and when selected from the mobile photo
library; photos over the image limit are also resized to fit. On mobile, you can
also send files to SSHCode through another app's system share sheet.

On iPhone and iPad, videos that exceed the upload limit are compressed on the
device with their audio. If a video still cannot fit, trim it to the suggested
duration and attach it again.

See [images and videos](#images-and-videos-in-messages) for previewing and saving media.

## Send while the agent is working

Open **Settings → Chats → Follow-up messages**. **Steer** (the default) sends
your follow-up to the running agent when it can take one. **Queue** waits for
the turn to finish. The choice syncs across supported devices. Messages already
in the queue keep their place. You can edit, reorder or remove them above the composer.
The server saves the queue.
`Cmd+Enter` on macOS or `Ctrl+Enter` on Windows and Linux uses the opposite action:
it steers when your default is Queue and queues when your default is Steer.

Some Antigravity turns support steering by interrupting and sending your follow-up.
On Antigravity 1.5 and later, if a background update is already streaming, the
agent finishes that update before replying to your steer. When an active turn
cannot accept steering, the message queues. Choose **Send now** on its queued
row to stop the current reply and send that message next.

When the agent has finished replying and is only waiting on a timer or background
work, your message reaches it at once and shows as a normal message, not a steer.
The working timer starts again from it.

Use `Cmd+Shift+Enter` on macOS or `Ctrl+Shift+Enter` on Windows and Linux to send
the oldest queued message as a steer. This leaves the current draft intact and
requires an active turn that supports steering. Change
`thread.steerQueuedMessage` in **Settings → Keybindings** to use another shortcut.

Press `Option+Up` on macOS or `Alt+Up` on Windows and Linux with the cursor at the
start of the composer to edit the most recently queued message. Change
`thread.editQueuedMessage` to use another shortcut.

On mobile, the send button shows which action it will take while the agent works. Long-press it to use the
other action for a single message, or hold `Cmd` while sending from a hardware
keyboard. The button only offers Steer when the running agent supports it.

## Queue messages offline on mobile

Mobile keeps local copies of draft attachments, so you can preview them and queue
messages while disconnected. Uploads resume when you reconnect. Drafts and queued
messages survive app restarts. Signing out of T3 Connect keeps that work on your
device until you sign back into the same account.

If a chat is deleted before its queued message is sent, **Unsent message** appears
in the chat list. Open it to restore the message and its attachments into a new
or existing chat in the same environment, or discard it.

## Custom models

On web and desktop, use **Settings → Providers**, select a provider and choose
**Add custom model** under **Models**. Give it a name and options. Only options supported by the provider integration affect turns. Antigravity
uses its account catalog and does not support custom models.

To rename a built-in model on every client, edit the server's `settings.json` in its `userdata`
directory. Add a custom model entry with the built-in model ID and a new name under that provider
instance:

```json
{
  "providerInstances": {
    "codex": {
      "driver": "codex",
      "config": { "customModels": [{ "slug": "gpt-5.5", "name": "Team GPT" }] }
    }
  }
}
```

## Choose a model

The model picker lists models by who made them: OpenAI, Anthropic, Qwen, Z.ai,
DeepSeek and so on. A model that several harnesses or gateways can run, such as
GLM-5.3 Flash through Pi, Hermes or Kimi Code, is one entry. **Runs in**, beside
the list, shows where the selected model runs; pick another to switch, and the
reasoning levels follow it. SSHCode remembers the harness you last used for that model on this device. Search and Favorites list every harness separately. On the phone,
**Runs in** is in the Options card.

Picked the wrong model or account in a chat you already started? On web and desktop,
**Undo** above the message box brings back the model, account and reasoning level the
chat had, and the model new chats start on. It stays there until you send a message.

If a run fails because the provider says the model is deprecated, retired or does
not exist, SSHCode files that model with the older models on that provider for a
week, or until a run on it succeeds. Agents stop delegating to it too.

## Model defaults

SSHCode remembers your provider, model, and model options for new threads. A
project's configured model takes precedence; resetting that project setting
returns to the remembered selection. On the phone, a machine with no default model
of its own starts new chats on the default of the machine where you start most of your
chats, when it offers that model.

Leaving reasoning level or service tier unset uses the provider's own configuration.

## Quote an assistant response

On web and desktop, select text within one assistant response and choose
**Cite in composer**. You can add a comment about the quote and write instructions
around it.

Select the quote in a draft or sent message to return to its source. If the source
is unavailable or has changed, the saved quote remains readable.

The chip shows your comment when it has one, or a short quote preview otherwise. Use the pencil
button to add or change the comment. To remove the citation, place the caret beside its chip and
delete it like other inline context. Copying, reloading, and restoring a
[stashed prompt](#prompt-stash) keep each comment
with its quote, and sending tells the agent which words were quoted and which comment you wrote.
The quoted text and comment count toward the message limit.

On iPhone, long-press an assistant response, adjust the selection, and choose
**Cite** to put the quote at the composer cursor. If the passage appears more than once
and the app can't tell which one you selected, it asks. Tap the quote's chip to add a
comment, remove it, or choose **Show in chat** to jump to the source. Sent quotes appear
as cards in your message; tap one to read it in full. Choose **Side chat** instead of
**Cite** to ask a side question about the selection without changing your draft.

On web and desktop, when a chat ends with a finished agent reply, press
`Cmd/Ctrl+K` and choose **Copy last reply** to copy its Markdown without
scrolling to the message.

## Recall a sent prompt

On web and desktop, choose **+ → Earlier prompts…** to search this chat and add a prompt
to your draft. Press `ArrowUp` in an empty composer to bring back the last prompt you sent in this thread. Press
`ArrowUp` again to go further back, and `ArrowDown` to come forward. Moving forward past the newest
prompt clears the composer. Recall walks the prompts loaded in the thread. Attachments, terminal
context, and other extras from the original message are not restored, but chat mentions can carry over. A
composer that holds an attachment or a picked element does not count as empty.

When the composer has text, the arrow keys move the caret as usual. Recall takes over only while
the text is an unedited recalled prompt, with the caret on the first visual line for `ArrowUp` or
the last visual line for `ArrowDown`, counting wrapped lines. Editing a recalled prompt turns it
into a normal draft.

## Edit an earlier prompt

On web and desktop, choose **Edit from here** beneath a sent message to rewind
the conversation to before that message. Choose **Revert and keep changes** to
leave workspace files as they are, or **Revert files too** to restore them as well.
File restore is only offered for threads running in a worktree, and it is
refused when another thread or agent session also uses that directory, a folder
inside it, or a folder that contains it, since
restoring would erase their changes. Completed subagents belonging to the reverting
thread do not block restoring that same worktree, provided they have no queued or
active work, pending requests, or background tasks. A thread that works in the project
directory rewinds the conversation only. In a folder that is not a Git repository there is
nothing to restore, so the edit always leaves files as they are. After a thread moves to another
worktree, files go back no further than where it started there. If you reverted files you still
need, they are in a Git ref as they were before the latest revert there. Its name starts with
`refs/t3/before-rewind/<worktree folder>`; `git for-each-ref refs/t3/before-rewind` lists them. The selected prompt and its attachments return to the composer for editing and
resending. Any unsent draft stays above the restored prompt.

If you stop a run and it changed no files, editing that latest message skips the
confirmation. On mobile, the same action is **Edit and resend** in a message's
menu, and a pencil appears under your latest message after you stop its run.

This removes the selected message and later conversation from the active thread
and provider history, and stops subagents those messages started. It does not undo
external actions or separate provider memory. The action is available only when the provider supports rewind.
Some agents can only rewind by starting a new session, which gets the earlier
messages as text; their confirmation says so and is never skipped.

## Change an answer

Picked the wrong answer to an agent's question? On web and desktop, select **Change**
on the answered question, choose another answer and send it. The agent gets it as a
message that names the old and the new answer: right away while it is working,
otherwise as its next turn. Work it already did with the old answer stays until it
changes it.

## Prompt stash

On web and desktop, press `Cmd+S` on macOS or `Ctrl+S` on Windows and Linux to save
the current prompt and its attachments for later. Wait for uploads to finish first.
With an empty composer, the same shortcut restores a single stash or opens the
stash menu when there are several. Search by words in a prompt or an attachment
name, then use the arrow keys and **Enter** to restore a match.

Stashes containing uploaded files must be restored in their original environment.
Those files are retained for 24 hours. After an upload expires, restore the prompt
and use **Attach again** or remove the missing file before sending.

## Voice input on iPhone

On supported iPhones with iOS 26 or later, tap the microphone in the composer.
Wait for recording to start before you speak. Confirm when you're done. The
transcript replaces the text you selected or goes where your cursor was when
you tapped the microphone. You can review it before sending.

The first use may download Apple's speech model and needs a network connection.
Later transcription works offline for that language. After ten minutes, recording
stops and transcription starts automatically. Canceling, putting the app in the
background while recording, or an audio interruption discards the recording
and preserves your existing draft. The screen stays awake while you record.

On iPhone, voice input uses the first connected microphone in **Settings → Microphone**.
The list mixes kinds (built-in, other wired, other Bluetooth, CarPlay) with wired and
Bluetooth devices you have dictated with, listed by name. Drag to rank them together:
for example, put **Other Bluetooth** above your AirPods so a new headset is preferred
while the AirPods microphone stays low. By default, CarPlay comes after the built-in
microphone.

Transcription runs on your device. SSHCode deletes the temporary audio after
transcription or cancellation; only the message text is sent when you submit.

## Queued messages

On web and desktop, the [Follow-up messages](#send-while-the-agent-is-working) setting determines whether
a message queues or steers the running agent. Hold `Cmd` on macOS or `Ctrl` on Windows and
Linux while sending to switch actions for one message.

Queued messages appear above the composer. Rows show a thumbnail of any attached image alongside
the text. Drag a row by its handle or use the handle's arrow keys to reorder it.
On desktop and web, click the handle or right-click the row to **Move to front**
or **Move to back**. You can also promote the message to a steer or remove it.
Choose **Copy queued text** to reuse the words in another chat. Attachments stay
with the original message, which keeps its place in the queue.

**Stop reply** lets the next queued message start when the reply ends. **Stop**
and **Stop everything** pause the queue, as can a server restart. Choose
**Send queued messages** in the queue to send them in order. You can edit,
reorder, or remove queued messages without starting them.

Choose the pencil on a queued message to edit its text or attachments. The original stays in
the queue until you save. The checkmark updates the message in place. **Cancel** leaves it
unchanged. If the same edit is open in the main window and the chat's own window, saving
or cancelling it in either one returns both to the chat draft.

After a reload, choose **Resume** above the composer to finish an unsaved edit. If the message
already started or was removed, choose **Restore** to use your changes in a new message.
Send or stash any current draft first. The saved copy stays until you choose **Discard**.

## Commands and skills

Type `/` for commands or `$` to add a skill from the selected environment and
provider. On mobile, both are also available before starting a thread on
**New task**.

The slash menu also includes skills unless you turn off **Show skills in slash menu**
under **Settings → Chats → Advanced**. Only skills enabled for the provider are listed.

After you add or change commands, skills, plugins, or MCP servers, use **Restart agent** in the command palette on web and desktop. The conversation
continues, and your next message starts the agent again with the new setup.

Provider commands must start the message to run. SSHCode commands such as
`/model` and `/plan`, and skill mentions, work on any line.

Type `@` followed by part of a model or provider name, such as `@opus` or `@gpt`,
to name that model for the agent. Picking it inserts `model:<instance>/<model>`
and shows a chip with its details. This does not change the thread's model.
Join search words with `:`, `/`, or `-`, for example `@gpt:codex`.

Send `/compact` in an existing conversation to reduce context usage when the
provider supports it. Web and desktop also offer compaction from the context meter.

## Goals

With Codex, Claude, Grok, OpenCode 2, Step Code, Muse Code and Qwen Code, send `/goal` followed by
what "done" means, for example `/goal all tests in packages/api pass`. The agent keeps working across
turns until it judges the goal met. The thread shows **Goal** while it works, and a
row above the composer shows the goal and its progress.

- `/goal` alone shows the current goal. `/goal clear` removes it.
- Codex, Grok, OpenCode, Step Code, Muse Code and Qwen Code also support `/goal pause` and
  `/goal resume`. Stopping a Codex, OpenCode, Step Code, Muse or Qwen goal pauses it.
- Stopping Claude ends the current turn, but the goal stays set. Claude checks it
  again at the end of your next message.
- Stopping Grok pauses the goal until your next message. Grok 2 cannot clear a goal
  it has not met yet; set a new one instead.

## Context in your message

Context you attach lands where your cursor is, as a chip inside your text: a terminal excerpt,
a review comment from a diff or file, a preview annotation, or a file. You can type before and
after a chip, move it by cutting and pasting, and delete it like a character. Hover a chip for
its brief details. Select a terminal excerpt to open its captured output, or select a review
comment, picked element, or preview annotation to open its full details. Chips read as "Terminal
excerpt, Terminal 1 lines 3-4" and similar to screen readers.

A pull request appears as its icon and number. Its color reflects whether it was open, draft,
merged, or closed when it was attached. Select it to inspect the captured title and branches,
then choose **Open pull request** to visit the pull request. On web and desktop, type `#` to browse the newest
pull requests in the current project's repository. Pull requests linked to the thread are included
from any repository and listed first, after any exact number match. Continue typing digits to filter the recent list
by any part of its pull request numbers. A complete number is also resolved directly, even when that
pull request is older than the recent list. Type a single word after `#` to search pull requests in
the repository by text. Choose a result to insert it as a chip.

Another thread can be context too. Type `@` followed by part of its title to pick one from
the same server, or on web and desktop drag a thread out of the sidebar and drop it on the
composer; a multi-selection drops together. The chip shows the thread's current title and
opens it when selected. Your prompt only carries a reference: the agent reads the thread's
history on demand, so attaching a long thread costs nothing until the agent looks. Attaching a
thread does not change it, and the agent cannot send messages to it unless you ask.

Dropping a thread from another environment attaches a saved transcript file. The source
environment must be connected and up to date. The transcript includes the visible history and
saved text context at the time of the drop; later messages and the contents of attached files
are not copied. The agent can read the saved transcript after the source disconnects. Normal
file attachment limits apply.

Images keep their thumbnail shelf above the text and also get a chip at your cursor, so you can
say exactly which image you mean. Deleting an image chip leaves the image on the shelf; removing
the thumbnail asks first when your text mentions the image more than once, then removes them all. Files
exist only as chips: deleting a file's last chip removes the file from the message.

Copy text that holds chips and paste it into another draft, in the same thread or another one,
and the chips come along with what they point to. Images and files are fetched again from the
environment they came from; while that happens the chip shows a dashed outline, and if it cannot
complete SSHCode tells you and leaves the chip for you to remove or replace. A chip whose
context is no longer available shows the same dashed outline; hover it for what to do.

Copying a message with the copy button, or copying text out of it, gives other apps readable
Markdown with a link in place of each chip. Older messages that were sent before chips still
show their context. Stashing a prompt keeps its chips and what they point to; restoring brings
them back.

On mobile, tap a chip to inspect its content. File references open the current file; attached
files show the copy that was attached to the message.

## Links in a chat

On web and desktop, **Links** in the chat's info panel lists the web addresses you and
the agent wrote in it, newest first. Filter them, copy one, or select **Show in chat** to
go to its message. **Look in older messages** reads further back in a long chat. The
command palette has the same list as **Links in current chat**.

## Attached files

Select a file chip in your draft or a sent message to preview it. Code and JSON use syntax
highlighting; Markdown, HTML, CSV, and TSV offer rendered and raw views. Audio files have
playback controls. Large text files show a limited preview; save the file to read it in full.

On web and desktop, files open beside the conversation with the same controls as a workspace
file: a header row with the view toggle, **Copy contents** and **Save file**. On mobile, documents
open in the same file screen as workspace files; its menu holds **Copy contents**, **Save or
share** and **Open in file viewer**. Pictures, videos and PDFs keep their native viewers, and
other document formats such as Word or Pages open in the device's own viewer when it has one.
If nothing on the device can show a format, save or share it to open it elsewhere.

## Images and videos in messages

Choose **Media** in the chat header to browse its pictures and videos together. Scroll
up for earlier media, open an item to move through the collection, or choose **Show in
chat** to return to its source. On Mac, drag a thumbnail to another app or press Space
on a focused thumbnail for Quick Look. On iPhone, the viewer can save pictures to Photos
or share them.

To circle or point out something in a picture, open its preview and choose **Markup**
(the pen button on web and desktop). Drag to draw a circle, rectangle, arrow, or pen
stroke. If a pen stroke snaps to a shape, choose **Keep freehand** or **Undo** to
restore your stroke. Choose **Text** and click or tap the picture to add a label.
Press Enter or click or tap away to apply it. Drag a label to move it, or double-click
or double-tap it to edit. Select a label and press Delete or Backspace to remove it.
On iPhone, select the label and choose **Delete**. Choose **Done** when you're
finished. **Add to chat** attaches the marked picture to your current draft so
the agent can see it. You can also save it or copy it on web.
Marking a picture already in your draft replaces that attachment when you choose
**Done**. **Cancel** leaves the original alone. On iPhone, swiping and zooming pause
while you draw.

Select an image or video attachment or link to preview it. Playback support depends
on your browser or device; save an unsupported video to open it in another app.

On web and desktop, right-click media to save it or copy its path or URL. On mobile,
touch and hold an image or video thumbnail and choose **Save or share**. On iOS,
return to the thumbnail to open this menu after watching a full-screen video.

File links refer to the environment's machine, including when you connect remotely.
Previews use the original file, even outside the workspace. Moving or deleting it
can break the preview, so save a copy if you need to keep it.

## Files outside the workspace

Follow an agent's file link to read a report or other file outside the workspace.
These files open read-only. An HTML file outside the workspace cannot load scripts,
styles, or images from neighboring files.

## Add files to a project on Mac

Drag files from Finder into **Files**. They go to the folder under the pointer, to the folder of
the file under it, or to the project root.
You can also open a folder’s menu and choose **Add files here…**. The files go to the chat’s
computer. When a name is taken, **Keep both** numbers the new copy, **Replace** changes the
existing file, and **Skip** leaves it alone.

This requires an up-to-date server and owner access to upload and edit files.

## Create, rename and delete project files

On web and desktop, right-click a file or folder in **Files** to rename, move,
duplicate or delete it. To move it, change the folder in its path. If a name
is taken, SSHCode asks for another. To create a file or folder at the top of
the project, right-click below the last row.

Choose **Undo** right after a deletion, or **Undo delete** in the same menu
later. SSHCode keeps deleted items on the chat’s computer for seven days.

This requires an up-to-date server and owner access.

## Save a linked file

Choose **Save file** in the file viewer to copy a linked file from the environment's
machine to the device you are using. This is also how you open a spreadsheet, an archive,
or any other file without a preview. On an iPhone, following a link to such a file opens
the share sheet; a file over 50 MB waits until you choose **Save file**.

In the Mac app you can also right-click a file link, a file in the Files or Changes panel, an
attachment, or a picture and choose **Copy file**. Then paste the file itself into Finder, a
message, or a mail. A file on another computer is fetched first.

You can also drag a single file from **Files**, its name in the viewer, or a link or picture
in chat to another Mac app. Drag a row into the message box to mention it. If a file from
another computer takes too long to arrive, choose **Copy file** and paste it when ready.

Devices paired with standard access don't show the save and copy options.

## HTML and PDF files in the file viewer

On web and desktop, HTML and PDF files open as rendered pages. Switch an HTML
file to source view to read its markup; a link to a specific line opens source
automatically. HTML previews cannot access your SSHCode session. Workspace HTML
starts with scripts off. Choose **Run** to enable them for that file, or **Turn
scripts off** to disable them again. The choice stays on this device. Scripts can
read neighboring workspace files and connect to the internet, so only run pages
you trust.

The file viewer recognizes images, HTML, and PDF files by their filename extension,
including filenames or folders containing `#` or `?`.

On mobile, select a PDF attachment or link to open it. iOS uses the native viewer;
Android opens a compatible installed file viewer.

## Debug runtime bugs

Start a message with `/debug` and describe the bug. Your message shows a compact
**Debug** chip; the workflow instructions go only to the agent. This works with any provider
on web, desktop, and mobile. The agent forms hypotheses, adds temporary logging,
and asks you to reproduce the bug. Pick **Done** after reproducing it so the agent
can read the capture, fix the cause, verify, and remove the logging.

Code on the same machine sends its logs locally. For a bug on another device, the
agent also gets an address that device can reach through T3 Connect, Tailscale, or
your local network. If an older relay-only link offers none, relink it once so the
server learns its public address. Captures expire after
two idle hours and are deleted when the agent stops them or the server restarts.
