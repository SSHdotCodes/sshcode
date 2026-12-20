import { isHelperThreadId, type OrchestrationV2ThreadShell } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { detailedPick, wantsDetailedLook } from "./boxFaces.ts";

type Candidate = Pick<
  OrchestrationV2ThreadShell,
  | "id"
  | "title"
  | "updatedAt"
  | "activeRunId"
  | "pinnedAt"
  | "appearance"
  | "archivedAt"
  | "deletedAt"
  | "titleRegeneration"
  | "lineage"
  | "movedTo"
  | "moveImport"
>;

export function priority(thread: Candidate) {
  if (thread.archivedAt) return 4;
  // Children sometimes copy the lead's pin date. Don't put thousands of
  // finished helpers in front of the visible pinned chats.
  const child = thread.lineage.relationshipToParent === "subagent";
  if (!child && thread.pinnedAt) return 0;
  if (thread.activeRunId) return 1;
  return child ? 3 : 2;
}

export function missingLooks<T extends Candidate>(threads: readonly T[]) {
  return threads
    .filter(
      (t) =>
        !t.deletedAt &&
        !t.movedTo &&
        !t.moveImport &&
        !t.titleRegeneration &&
        !isHelperThreadId(t.id) &&
        t.title.trim() &&
        t.title.trim() !== "New thread" &&
        wantsDetailedLook(t.appearance),
    )
    .sort(
      (a, b) =>
        priority(a) - priority(b) ||
        DateTime.toEpochMillis(b.updatedAt) - DateTime.toEpochMillis(a.updatedAt),
    );
}

/** Share a reply for repeated titles. A large group on one model should
 * never make another model's pinned or active chats wait behind its backlog. */
export function lookBatches<T extends Candidate, S>(
  threads: readonly T[],
  model: (thread: T) => { selection: S; key: string },
  batchSize: 50 | 20 | 10 = 50,
) {
  const groups = new Map<string, { selection: S; key: string; titles: Map<string, T[]> }>();
  for (const thread of missingLooks(threads)) {
    const { selection, key } = model(thread);
    const group = groups.get(key) ?? { selection, key, titles: new Map<string, T[]>() };
    const same = group.titles.get(thread.title) ?? [];
    same.push(thread);
    group.titles.set(thread.title, same);
    groups.set(key, group);
  }
  const batches: { key: string; selection: S; rows: T[][]; rank: number }[] = [];
  for (const { key, selection, titles } of groups.values()) {
    const entries = [...titles.values()];
    for (let offset = 0; offset < entries.length;) {
      const first = entries[offset]![0]!;
      const rank = priority(first);
      const rows = entries.slice(offset, offset + (offset === 0 ? 10 : batchSize));
      batches.push({ key, selection, rows, rank });
      offset += rows.length;
    }
  }
  return batches.sort((a, b) => a.rank - b.rank);
}

/** Never guess which chat the answer belongs to if ids are missing,
 * repeated or out of range. Invalid suggestions can be retried later. */
export function readPicks(
  assignments: ReadonlyArray<{ id: string; look?: string }>,
  length: number,
) {
  const choices = new Map<string, string | undefined>();
  for (const { id, look } of assignments) {
    // Accept harmless spacing, e.g. "T W L 212", without guessing an id,
    // color or digit. A duplicate invalidates both answers for that id.
    const key = id.trim();
    const code = look?.trim().replaceAll(/[ \t-]/g, "");
    choices.set(key, choices.has(key) ? undefined : detailedPick(code));
  }
  return Array.from({ length }, (_, i) => choices.get("c" + (i + 1)));
}
