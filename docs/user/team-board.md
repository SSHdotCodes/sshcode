# Team board

When two subagents work on the same checkout, a team board helps them avoid duplicate fixes and conflicting edits. Each agent can claim files, share findings and ask its teammates questions.

Research and review tasks stay independent by default, even in the lead's folder. Separate worktrees also start independent. The lead can pass `teamBoard: true` to `delegate_task` when those tasks need to coordinate, or `teamBoard: false` to keep a shared task independent. Blind council members always work independently.

The board opens when a second participating subagent starts and closes when the team finishes. Independent tasks receive no board instructions or notices.

## What gets posted

- **Claim**: a subagent names the file or function it is taking. A claim on something a sibling already holds is refused, and both are told who holds it.
- **Finding**: something a sibling needs for its own work, such as "the settings schema moved".
- **Question**: asked of one sibling or of the lead.
- **Decision**: a shared rule from the lead or from you, such as an error code or a name. Decisions are pinned, and every subagent reads them before anything else.
- **Done**: the work is finished, often with the commit to reuse.

SSHCode also watches what each subagent really changes. If two of them edit the same lines without claiming them, both get a short note, and the board marks the overlap.

## Reading and posting

Open the lead chat's title menu and choose **Team board**. On a live board,
choose the repository if more than one team is working. Select a team member
to see their posts. On iPhone, open the board from the working indicator.

- **Posts** lists everything, newest first, each with its author, model and provider; clicking an author opens that chat. Filter by **Editing** (what each subagent is working on), **Questions**, **Overlaps** or **Direct**.
- **Files** lists every file two or more subagents claimed or changed, who touched which lines, and whether their work will conflict when merged.
- **Message the team** sends a note to the working subagents. To answer a particular post, choose **Reply** beside it.

Up to three recent notes addressed to a subagent or written by you can carry
into its next turn for up to 24 hours while the board is open. Finished boards
are read-only. Open **Team board** and pick a past run to read its posts.

## Repeat a team setup

On web or desktop, turn on **Workflows** in **Settings → General**. Open
**Workflows** and choose **New workflow** to define a team you can run again
from a chat or the Workflows page.

SSHCode keeps trying to save your edits after you leave the drawing. If the
computer is offline, keep SSHCode open until it reconnects. Before quitting,
reloading or restarting, the desktop app warns you if a workflow may still
be unsaved. Choose **Keep working** and open **Workflows** to check the drawing.
If you don’t answer within 30 seconds, the requested action goes ahead.
