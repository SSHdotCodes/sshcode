const DIFF_COUNT_FORMAT = new Intl.NumberFormat();

/** Formats a diff line count with the viewer's digit grouping, so `83065` reads `83,065`. */
export function formatDiffCount(count: number): string {
  return DIFF_COUNT_FORMAT.format(count);
}

const COMPACT_DIFF_COUNT_FORMAT = new Intl.NumberFormat(undefined, {
  notation: "compact",
  maximumFractionDigits: 0,
});
const COMPACT_DIFF_COUNT_WITH_TENTHS = new Intl.NumberFormat(undefined, {
  notation: "compact",
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
});

export function formatDiffSummary(totals: {
  readonly insertions: number;
  readonly deletions: number;
}) {
  const { insertions, deletions } = totals;
  const compact = Math.max(insertions, deletions) > 99_999;
  const formatCount = (count: number) => {
    if (!compact || count < 1_000) return formatDiffCount(count);
    return (count >= 1_000_000 ? COMPACT_DIFF_COUNT_WITH_TENTHS : COMPACT_DIFF_COUNT_FORMAT).format(
      count,
    );
  };
  return {
    insertions: insertions > 0 ? `+${formatCount(insertions)}` : null,
    deletions: deletions > 0 ? `−${formatCount(deletions)}` : null,
    full: compact
      ? [
          insertions > 0 ? `+${formatDiffCount(insertions)}` : null,
          deletions > 0 ? `−${formatDiffCount(deletions)}` : null,
        ]
          .filter(Boolean)
          .join(" ")
      : undefined,
  };
}
