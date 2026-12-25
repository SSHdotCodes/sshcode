import { needsYouButtons, type NeedsYouRow } from "@t3tools/client-runtime/needsYou";
import type { EnvironmentId } from "@t3tools/contracts";

// apps/mobile/src/features/overview/overviewRows.ts mirrors this, so phone and desktop
// leave out the same rows and names. Move both to client-runtime together.

/**
 * Overview names a row's computer only once it spans two, connected now or
 * still listed. Then every row says where it opens, so same-titled chats on
 * different computers stay distinct. One computer needs no name.
 */
export function overviewNamesComputers(
  connected: Iterable<EnvironmentId>,
  rows: Iterable<{ readonly environmentId: EnvironmentId }>,
): boolean {
  const computers = new Set(connected);
  for (const row of rows) computers.add(row.environmentId);
  return computers.size > 1;
}

/**
 * Leaves out a request that reads the same as one above it: the same chat,
 * kind and words with nothing to answer in place, such as a monitor that
 * stopped twice. The first stays, so its key and wait hold as repeats arrive.
 * A row with its own answers always stays, since each answers a different request.
 */
export function withoutRepeatedRequests<
  T extends Pick<NeedsYouRow, "key" | "environmentId" | "threadId" | "kind" | "text" | "actions">,
>(rows: ReadonlyArray<T>): ReadonlyArray<T> {
  const seen = new Set<string>();
  const kept = rows.filter((row) => {
    if (needsYouButtons(row).length > 0) return true;
    const identity = [row.environmentId, row.threadId ?? row.key, row.kind, row.text].join("\n");
    if (seen.has(identity)) return false;
    seen.add(identity);
    return true;
  });
  return kept.length === rows.length ? rows : kept;
}

/** A subagent's lead chat, unless it only repeats the row's own title. */
export function needsYouLeadTitle(row: Pick<NeedsYouRow, "title" | "leadTitle">): string | null {
  return row.leadTitle && row.leadTitle !== row.title ? row.leadTitle : null;
}

/** From this many chats at work, Overview gives each one line instead of a card of its words. */
export const OVERVIEW_DENSE_FROM = 8;

/**
 * Chats at work under their projects, the busiest project first and each chat where the list
 * had it. Projects with the same number of chats keep the order their first chat came in.
 */
export function groupOverviewRowsByProject<Row>(
  rows: ReadonlyArray<Row>,
  projectOf: (row: Row) => string,
): ReadonlyArray<{ readonly project: string; readonly rows: ReadonlyArray<Row> }> {
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const project = projectOf(row);
    const group = groups.get(project);
    if (group) group.push(row);
    else groups.set(project, [row]);
  }
  return [...groups.entries()]
    .map(([project, group]) => ({ project, rows: group }))
    .toSorted((left, right) => right.rows.length - left.rows.length);
}
