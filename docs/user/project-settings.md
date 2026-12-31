# Settings and project overrides

On web and desktop, check **Applying settings for** at the top of the page.
Choose **All projects** and one computer to edit its defaults. **All computers**
applies the change to connected computers. Offline computers keep their values.
The selection follows you between pages and search results.

Device preferences such as appearance and confirmations ignore the selection.
Pages that contain only device preferences omit the picker.

Choose a project to override settings for it on the selected computers. A layers icon beside
each server row's title shows where the value comes from: the built-in default, the computer,
or a project override. Click it to see that chain on every selected computer. An override can
be reset to inherit again. Settings that cannot be overridden by a project are shown read-only
while a project is selected.

When the selected computers disagree, the control shows **Mixed** in place of a value and the
layers icon turns amber. Picking a value applies it to every selected computer.

Changing a computer default never touches a project's own override. When projects override the
setting you are editing, the layers icon counts them and the chain lists each one with its value:
click a project to jump to it, or **Reset all** to make those projects follow the computer
again.

Some pages, including **Providers** and **Skills & tools**, show one computer
at a time. Check its name before changing a setting.

With a project selected, a provider's switch in **Settings → Providers** turns it on or off for
that project only, in either direction: a provider off on the computer can be used in one project,
and one on everywhere can be kept out of another. That project's model pickers follow the switch,
and no new turn there can start on a provider it turned off, including queued messages and
follow-ups from delegated tasks. A turn already running when the switch flips finishes. A delegated
task's result still lands in its parent thread, which sees it on its next turn. Reset returns the project to the
computer's setting. Every other provider setting stays per computer.

On mobile, open **Settings** and use the filter in its header to choose connected computers
and a project. The filter stays available in server-setting pages. With **All projects** selected,
the **Agents & models** pages and auto-settle controls in **Chats** edit the
selected computers' defaults. Choosing a project edits its overrides on the selected
computers. Use **Use defaults** in a page to remove that page's project overrides.
Open **Settings → Project → Overview** to rename the project across its selected
connected checkouts and see where those checkouts live.
Settings that are computer-wide stay read-only while a project is selected. When selected
targets disagree, a control shows **Mixed** until you choose one value. Appearance, keyboard,
and other phone-only settings ignore the filter.

## Harness defaults in SSHCode

Open **Settings → General** and find **Harnesses** on web or desktop, or **Settings → New chats** on
iPhone, to choose a default harness and a model, effort, or other select options for each harness.
These choices apply to new chats on that server and sync between its connected devices. Each
selected computer has its own controls, including when a project filter is selected.

For Codex, **Default** follows the effort you use on that model. If you haven't chosen one,
SSHCode uses the account's effort when the model supports it, then the model's default.
Modes such as **Persistent** require an explicit choice. Sending at **Default** leaves your
preference unchanged. To clear a model's saved effort, select **Reset** on Mac or **Default**
on iPhone.

**Harness config** follows that harness's native configuration. An in-app choice takes priority;
resetting it follows the native configuration again, then the catalog default when the harness
has no configured value. Unavailable choices are ignored and shown with an explanation.
The default harness falls back to the previously saved harness when unset or unavailable.

## Worktree branch names

In **Settings → Source control → Worktree branch naming**, choose a static prefix,
a model-selected semantic prefix such as `feat/` or `fix/`, or custom instructions
for the complete name. The static prefix defaults to `t3/`; a trailing slash is
optional, and an empty prefix adds nothing. Invalid characters in a static prefix
are replaced with hyphens. Custom instructions are appended to
the naming prompt and can specify issue IDs, namespaces, and casing.

These settings apply to automatically named new worktree branches. Select a project
to override its computer’s defaults. Worktree directories keep their original names.
If generation fails, or a custom name is invalid or already taken, the temporary
branch name remains.

## Scheduled messages

Choose **Schedule message…** from the chat composer's **+** menu to send a text
prompt on a specific day and time. This works in new and existing chats. The
picker uses your device's time zone and saves the chosen instant. Attachments,
inline context, and model comparisons must be removed before scheduling.
To send it every day, choose **Repeat this message…**: a new
[scheduled task](#scheduled-tasks) opens with the message, chat and time filled in.

The message is saved on the selected computer, so you can close the app.
At delivery, it steers a working agent or starts an idle agent. If the
computer is offline or asleep, it delivers the message when it returns.
Use **+ → Scheduled messages…** in the chat, or open **Settings → Scheduled tasks**
to see, edit, pause or delete scheduled messages. A failed delivery stays there with its error and a retry action.
To send a delivered message again, choose a new future time.

## Schedules that find nothing

When a schedule that runs more than once a day finds nothing new three times in a
row, SSHCode asks whether to pause it, in its chat and under
**Settings → Scheduled tasks**. It keeps running until you answer. After **Keep
running** it is not asked about again until you edit the schedule.

## Scheduled tasks

In **Settings → Scheduled tasks**, choose **New task**. Pick the computer,
project, workspace and model. For a new chat, check **Permissions**. The choices
depend on the model. New tasks default to **Full access** when available.
Choose **Supervised** to approve commands and file changes yourself.
The schedule preview uses the time zone of the computer running the task, which
may differ from your phone's. Check **Enabled** before saving. A disabled task
stays in the list without running.

By default, the computer skips a fixed time missed by more than 10 minutes.
Its row says **Missed** and you can choose **Run now**. On desktop and web,
turn on **Run once when the computer is back** under **At a time** to catch up
automatically. Even after several missed days, the task runs just once before
returning to its usual schedule.

On desktop and web, a task whose last run failed, needs you or was missed stands at the top when
you open the list. **Last sent** and **Open chat** in its row open the chat that run started.
Choose **Run history** in the task’s menu to find earlier runs. **Failed or waiting**
groups failures, open questions and requests for approval. A routine marked
**Held while the bot was paused** goes to the bot when it resumes.

On desktop and web, choose **Every interval** to repeat on selected days.
**Limit hours** uses the running computer’s local time. The end time is
excluded. For example, Friday from 10 PM until 2 AM includes early Saturday.
**Run now** still works outside those hours.

You can edit, pause, resume, run immediately, or delete a task from the list.
Webhook tasks only run when their URL is called, so they can't be run
immediately.
Leaving an edited form asks before discarding unsaved changes.

On desktop and web, choose **Duplicate** in a task’s menu to edit a paused
copy. It keeps the same project or chat. A webhook gets a new URL when
you save, and a signed webhook needs a new secret.

## Webhook automations

In **Settings → Scheduled tasks**, choose **On webhook**
as a task's schedule to run it whenever another service calls its URL, such as
GitHub on a new pull request or a CI job that failed. A public URL needs a
[T3 Connect](remote-access.md) managed tunnel; after you save the task, copy
its URL from the editor. Without one, the editor shows only the URL's path.
**Rotate** replaces the URL and the old one stops working.

The prompt decides what the agent sees. Placeholders pull values out of the
request: `{{body.path}}` for a JSON or form field, `{{headers.name}}`,
`{{query.name}}`, `{{body}}` for the raw body, and `{{request}}` for everything.
For example, `Review this PR: {{body.pull_request.html_url}}` sends only the
pull request link. A placeholder with no value is left empty.

For GitHub, turn on **Require signature**, keep the header
`x-hub-signature-256`, hex encoding and the `sha256=` prefix, and enter the
same secret in the repository's webhook settings with content type
`application/json`. Requests without a valid signature are rejected. Set this
up on desktop or web; mobile keeps an existing signature check but can't turn
one on.

On desktop and web, pick **Deliveries** from a task's menu to see recent
requests and the prompt each one produced.

If the computer is offline, the sender gets an error and nothing runs;
redeliver from the sender, such as GitHub's **Recent Deliveries**, once it is
back. To have T3 Connect keep requests instead, turn on **Hold webhooks while
offline** in **Settings → Connections**. T3 Connect then stores requests to a
T3 Connect URL for up to 24 hours and delivers them when the computer
returns. Leave it off if you don't want request bodies stored outside your
computer. To skip requests that waited too long, set **Skip requests older
than** on the task.

## Defaults and inheritance

Set the model and workspace for new chats in **General**. **Browser & devices**
controls agent browser access. **Source control** has automatic pull, the
default merge method and the writer model for Git messages and reviews.

The Project category, shown while a project is selected, holds the project's name, icon, actions,
checkouts and removal. Actions belong to a project: editing them creates the project's own list on
each selected computer, and reset returns to the computer's shared list. A project's `t3.json`
actions can be imported there. When no action runs on worktree creation, a new worktree runs the
`runOnWorktreeCreate` script from its own `t3.json`, unless the project has its own action list. A
branch whose `t3.json` has another command than your project folder and the default branch on
`origin`, such as someone else's pull request, does not run it: open the terminal from the setup
card, where the command waits for you to press Enter. A pull request from another repository, such
as a fork, never runs a setup or settle command by itself, also when the command is your own: the
files it would run are not yours. Setup waits typed in the terminal and automatic settle skips it,
in the pull request's worktree and in worktrees started from it, until its commits are on a branch
of yours or in your repository.

Subagents in a new worktree wait up to 10 minutes for setup and learn if it failed.

On macOS and Linux, repositories can opt into faster chat and subagent launches from the default
worktree location. Add `worktreeSetupCache.inputs` to `t3.json` with Git globs for every tracked
dependency input, including lockfiles, package manifests and the setup script. After a new
worktree starts, SSHCode prepares a spare checkout in the background at low priority, once no setup
has run for five seconds, by running the setup action with `T3CODE_WORKTREE_SETUP_CACHE=prepare`
to install into `node_modules`. The next new worktree claims the spare and runs the action with
`T3CODE_WORKTREE_SETUP_CACHE=reuse` so it can recreate checkout-specific files without another
install. With the variable unset, the action should perform its normal full setup. SSHCode checks
the inputs again after copying parent edits. A changed input or an unavailable spare requires
full setup. A starting chat or subagent stops any spare that is still being prepared.

Only the repository with the most recent new worktree, within the last 24 hours, keeps spares. The
default is one spare. On macOS, a setup that opts into `worktreeSetupCache.copyOnWrite` keeps two
by default and can grow to six after several worktree starts arrive within two minutes. It prepares
the extra spares once 55 seconds have passed since the latest worktree was ready. It returns to two
after the burst ages out in roughly half an hour. A new worktree in another repository retires
the previous repository's spares before any are prepared for the new one. A spare is retired
after 24 hours without a new worktree. Ordinary setups need 20 GB free to refill and retire
spares below 10 GB, oldest first, until space recovers. On macOS, clone-backed setups need 8 GiB
free to refill and retire spares below 7 GiB. Set `"spareWorktrees"` in the server's `settings.json` to `0` to turn
spares off or `2` to keep a fixed two. Without that setting, `T3CODE_WARM_WORKTREES_PER_REPO` in the
server's environment applies the same way. A setup action that writes worktree-local Git config or
leaves a `post-checkout` hook inside `node_modules` gets no spare. Spares are removed only through
Git, and only exactly as prepared: a spare with changes, files of its own (ignored ones included),
another branch or other commits is never used or removed. It stays as an ordinary worktree that
**Settings → Storage** lists.

Settings a repository can also declare in `t3.json`, such as the workspace for new threads,
resolve in one order: a project override, then the computer setting, then `t3.json`, then the
built-in default. Leave a setting on **Inherit** to let the next tier decide.
Browser access changes apply when an agent session next starts.

New worktrees initialize git submodules recursively. If that step is slow because the repository
declares many nested submodules, set **Submodules** in **Settings → General** (with the project
selected to override it there) to **Top level only** to stop at the ones the repository declares
itself, or **Skip** to leave them for a setup script. It resolves in the same order as the
workspace default: a `"worktreeSubmodules"` value in the `t3.json` of the branch being checked out
applies when the project and computer are both on **Inherit**.

## Worktree location

New worktrees go in `worktrees` inside the data folder shown in **Settings → Storage**. To put them somewhere else,
such as another drive, set **Settings → Storage → Worktree location** to an absolute path like
`D:\worktrees` or `~/worktrees`. The setting is per computer. Existing worktrees stay where they
are, and cleanup covers both the default folder and the custom one.

## Find your files

Under **Settings → Storage**, check **Where your data is** for the selected
computer. Back it up before removing anything. Alongside chats and settings,
this folder can contain entire projects created by name and files from chats
without a project. Removing the app leaves this folder in place.

The same row shows how much of the disk is free and how large your chats are. **Measure worktrees
and files** adds up the rest. Worktrees can share files with each other, so deleting one may free
less than its size.

## Storage cleanup

Open **Settings → Storage** to enable automatic cleanup on one computer or all connected
computers. Policies are off by default and run on the server at startup, when changed, and
hourly. Offline computers keep their existing policies.

Select a project to set **Automatic worktree cleanup** to **Inherit**, **Off**, or **Custom**.
Inherit follows each computer's rules. Off keeps that project's worktrees until you remove them
manually. Custom applies separate worktree rules to the selected project or checkout. Browser
captures and log retention remain computer-wide.

Worktrees can be removed after a chosen number of inactive days, after a thread settles, after
merging, or when they have no commits beyond the default branch. Set settled retention to 0 days
to remove a worktree at the next cleanup after settlement. Only SSHCode-managed worktrees are eligible.
Active sessions and shared worktrees prevent removal. **Keep worktrees with local changes** defaults
to **Uncommitted changes**, which protects tracked edits and untracked files but deletes ignored
files such as `.env` and build output. **Any local files** also protects ignored files other than
`node_modules`. **Edited tracked files** protects only tracked edits and allows untracked and
ignored files to be deleted. Branches and thread history stay; starting another turn recreates the checkout.
Merge cleanup requires a merged pull request whose commits are included in the remote default
branch. A squash or rebase merge on GitHub also counts when the pull request targeted the default
branch and the worktree is still at the pull request's last commit.

In **Settings → Storage**, enter paths such as `.env, data/local.db` under **Keep worktrees
containing**. Use exact paths from the worktree root, separated by commas. A match keeps the
whole worktree on that computer, even if a project uses a different cleanup rule or you delete
its last chat. Remove a path from the list to allow cleanup again. When deleting a chat manually,
the worktree question also names ignored files and folders that would go with it.

Enable **Delete worktrees with deleted chats** to remove safe worktrees after their last
thread is deleted, including archived threads and worktrees left by earlier deletions. The
server waits for sessions and terminals to stop and retries skipped worktrees after restart.
Existing prompts for deleting a worktree manually remain available when this policy is off.

Choose **Delete now** to run the enabled rules immediately. The latest results show which
worktrees were removed or kept and why, plus any failures.

Choose **Review storage** to preview maintenance, including archived and orphan worktrees,
even when automatic cleanup is off. A preview expires after 10 minutes. Run **Review storage**
again to refresh it. Remove individual clean, pushed worktrees from the results.
Local changes, unpushed commits, or live execution prevent removal. Conversations and branches stay.
**Cancel stale queued runs** stops queued input older than three days with no live execution
and keeps its messages visible in conversation history.

New chat databases return unused space in small steps between runs. For an older database,
use **Reclaim space** once while chats are idle to enable this. The first cleanup can take
time because it rebuilds the file. It preserves history, and database writes wait while it runs.
Review the estimated gain and required free space first. If active readers keep the WAL open,
try again after those reads finish.

Browser captures and rotated logs have separate retention periods. Expired capture links stop
working. Completed background job logs and long-inactive terminal histories also expire
automatically. Message attachments and browser profiles are kept.

## Project icons

Select the project and open Project to choose an icon, emoji, monogram, or image. The choice applies to
every checkout in the project group and appears on connected clients. Choose **Automatic** to let
SSHCode detect an icon again.

Choose **Monogram** in the icon picker to set one or two letters or numbers and a color.

When no image is found, web and desktop show a two-character monogram with a color
from the icon palette, derived from the saved project name. For example, `Nebula` becomes `NA`,
`Silver Orchard` becomes `SO`, and `M7 Forge` becomes `M7`.

## Keep the default branch current

In Source control, enable **Automatically pull** to keep the default-branch checkout up to date
with its configured upstream. Choose a computer to set the default or a project to override it.
On mobile, use **Settings → Source control** to change selected computer defaults or project overrides.

SSHCode only pulls when it can fast-forward and the checkout has no changed files, untracked files,
or local commits. It skips checkouts on another branch or without an upstream. If a checkout has
local work, resolve it yourself before automatic pulls can resume.
