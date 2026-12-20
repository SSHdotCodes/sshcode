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

While a board has posts, a **Team board** pill sits above the composer of the lead chat, with the number of posts and overlaps. On iPhone it is part of the working pill.

- **Posts** lists everything, newest first, each with its author, model and provider; clicking an author opens that chat. Filter by **Editing** (what each subagent is working on), **Questions**, **Overlaps** or **Direct**.
- **Files** lists every file two or more subagents claimed or changed, who touched which lines, and whether their work will conflict when merged.
- **Message the team** sends your note to the working subagents on the board. Earlier notices can arrive first.

The three newest directed or person notes can follow a subagent into its next turn for up to 24 hours while the board stays open. The board shows what each subagent holds right now. After the team finishes, you can reread the board from the chat menu.

## What it costs

An active board adds a tool and coordination instructions for its members. In our test, three agents on overlapping bug hunts made 33 duplicate fixes and 6 conflicted merges without a board, and none of either with it, for about 4% more token cost.
