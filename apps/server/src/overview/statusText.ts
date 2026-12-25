/** The turn's app-context entry that carries the status. */
export const OVERVIEW_STATUS_CONTEXT_KEY = "sshcode_overview_status";

/** One record per chat the digest lists, by the link that starts its row. */
function digestRecords(digest: string) {
  const records = new Map<string, string>();
  for (const line of digest.split("\n").slice(1)) {
    // The rows end here. The previous answer that follows can hold links of its own.
    if (line === "") break;
    const link = /^- \[[^\]]*\]\(([^)\s]+)\)/u.exec(line)?.[1];
    if (link !== undefined) records.set(link, line);
  }
  return records;
}

/**
 * Send the full digest to a new context; otherwise replace/remove only changed records. A
 * context that has an earlier digest also has the previous question and answer.
 */
export function overviewStatusUpdate(digest: string, previous?: string): string {
  if (previous === undefined) return `Full snapshot (replaces earlier status):\n${digest}`;
  const current = digestRecords(digest);
  const before = digestRecords(previous);
  const changed = [...current].flatMap(([link, row]) => (before.get(link) === row ? [] : [row]));
  const removed = [...before.keys()].filter((link) => !current.has(link));
  return [
    digest.split("\n", 1)[0]!,
    ...(removed.length === 0 ? [] : [`No longer listed: ${removed.join(", ")}`]),
    ...(changed.length === 0
      ? removed.length === 0
        ? ["No chat changes."]
        : []
      : ["Changed records (replace by link):", ...changed]),
  ].join("\n");
}
