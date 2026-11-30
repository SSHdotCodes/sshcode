# Team board

When an agent runs two or more subagents in the same repository at once, they share a team board. Each subagent says which files it is about to change, posts what the others need to know and asks its questions there. Two subagents stop fixing the same bug twice or editing the same file without knowing.

There is nothing to turn on. The board appears when a second subagent starts in the same repository and closes when the team is done. A chat that never runs subagents side by side has no board and pays no tokens for one.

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
- **Message the team** sends your note to every working subagent. Earlier notices can arrive first.

The three newest directed or person notes can follow a subagent into its next turn for up to 24 hours while the board stays open. With handoffs enabled, a completed wait can wake an idle subagent even if the board has closed. The board shows what each subagent holds right now. After the team finishes, you can reread the board from the chat menu.

## What it costs

A subagent with siblings gets one extra tool and a sentence of instructions. In our test, three agents on overlapping bug hunts made 33 duplicate fixes and 6 conflicted merges without a board, and none of either with it, for about 4% more token cost.
