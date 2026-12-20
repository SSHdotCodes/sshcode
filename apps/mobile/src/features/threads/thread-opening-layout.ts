import type { PendingThreadFeedEntry } from "../../state/pending-thread-feed";

/** Render just the latest screen in normal flow during the list's first native scroll.
 * Live embeds have their own sessions and must only mount once, inside the list. */
export function openingRows(rows: ReadonlyArray<PendingThreadFeedEntry>, width: number) {
  let first = rows.length;
  let lines = 0;
  const charsPerLine = Math.max(24, Math.round(width / 8));
  while (first > 0 && rows.length - first < 12 && lines < 42) {
    const row = rows[first - 1]!;
    if (row.type === "html-render" || row.type === "mcp-app" || row.type === "agent-card") break;
    if (row.type === "message") {
      lines += 2 + Math.ceil(row.message.text.length / charsPerLine);
    } else {
      lines += 1;
    }
    first--;
  }
  return rows.slice(first);
}

type Box = { readonly top: number; readonly height: number; readonly width: number };
type MeasuredRow = { getBoundingClientRect(): Box };
export type OpeningLayout = ReturnType<typeof createOpeningLayout>;

export function createOpeningLayout() {
  const preview = new Map<string, MeasuredRow>();
  const list = new Map<string, MeasuredRow>();
  let previous = "";
  return {
    preview,
    list,
    /** Both sets are in the same window during the native push. Check actual frames.
     * A requested offset and a stable total height can both hide overlapping rows. */
    aligned(rows: ReadonlyArray<{ readonly id: string }>, height: number, footer: number) {
      let extent = 0;
      let signature = "";
      let aligned = true;
      for (let i = rows.length - 1; i >= 0 && extent < height - footer; i--) {
        const key = rows[i]!.id;
        const natural = preview.get(key)?.getBoundingClientRect?.();
        const actual = list.get(key)?.getBoundingClientRect?.();
        if (
          !natural ||
          !actual ||
          natural.width <= 0 ||
          Math.abs(natural.top - actual.top) > 1 ||
          Math.abs(natural.width - actual.width) > 1 ||
          Math.abs(natural.height - actual.height) > 1
        ) {
          aligned = false;
          break;
        }
        extent += natural.height;
        // A width change can move both copies together. The two layouts must also
        // be stable over time before we release the first screen.
        signature += `${key}/${Math.round(natural.width)}/${Math.round(natural.top)}/${Math.round(natural.height)};`;
      }
      // Two consecutive matches also cover a late native markdown layout.
      const next = aligned && extent > 0 ? signature : "";
      const ready = next !== "" && previous === next;
      previous = next;
      return ready;
    },
  };
}
