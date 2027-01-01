import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import { useLayoutEffect, useRef, useState } from "react";

import { usePrivacyMode } from "../../hooks/usePrivacyMode";
import { observeResize } from "../../lib/observeResize";

// Only the last list in this window. Search words stay out of browser history.
interface Place {
  key: string;
  query: string;
  older: boolean;
  top: number;
  row?: { id: ThreadId; offset: number };
  openReports?: ReadonlySet<string>;
}
let last: Place | undefined;

function teamRowTop(list: HTMLElement, id: ThreadId) {
  const row = list.querySelector<HTMLElement>(`[data-team-row="${CSS.escape(id)}"]`);
  const rect = row?.getBoundingClientRect();
  if (rect?.height) return list.scrollTop + rect.top - list.getBoundingClientRect().top;
}

export function useResultList<T extends HTMLElement>(ref: ScopedThreadRef) {
  const router = useRouter();
  const hidden = usePrivacyMode();
  const key = () => {
    const entry = router.state.location.state?.__TSR_key;
    return entry && `${entry}:${hidden}:${scopedThreadKey(ref)}`;
  };
  const [place, setPlace] = useState(() => (last?.key === key() ? last : undefined));
  const [query, setQuery] = useState(place?.query ?? "");
  const [olderWanted, setOlderWanted] = useState(place?.older ?? false);
  const scroller = useRef<T>(null);
  const pending = useRef(place);

  // Older rows can arrive after the list is already tall enough to scroll.
  const restore = (rowTop: (list: T, id: ThreadId) => number | undefined) => {
    const list = scroller.current;
    const saved = pending.current;
    if (!list || !saved) return;
    if (saved.row) {
      const { id, offset } = saved.row;
      const top = rowTop(list, id);
      if (top === undefined) return;
      list.scrollTop = top - offset;
      // Team rows use content-visibility. Scroll to their estimated positions first, then
      // correct once before paint when wrapped titles and open reports have their real heights.
      if (rowTop === teamRowTop && typeof ResizeObserver !== "undefined") {
        const stop = observeResize(list, () => {
          stop();
          const measured = teamRowTop(list, id);
          if (measured !== undefined) list.scrollTop = measured - offset;
          pending.current = undefined;
        });
        return stop;
      }
    } else {
      list.scrollTop = saved.top;
      if (list.scrollTop < saved.top) return;
    }
    pending.current = undefined;
  };

  // Only the Team page mounts every row. The panel knows their positions by index.
  useLayoutEffect(() => restore(teamRowTop));
  const restoreWindow = (indexOf: (id: ThreadId) => number, height: number) =>
    restore((_, id) => {
      const index = indexOf(id);
      return index >= 0 ? index * height : undefined;
    });

  const savePlace = (words: string, id?: ThreadId, rowTop?: number) => {
    const entry = key();
    if (!entry) return;
    const list = scroller.current;
    const top = list?.scrollTop ?? 0;
    const position = rowTop ?? (id && list ? teamRowTop(list, id) : undefined);
    // Remember only task ids, and only when leaving the page. Report text stays in its row.
    const open = id && list?.querySelectorAll<HTMLElement>("details[open][data-team-report]");
    last = {
      key: entry,
      query: words,
      older: olderWanted,
      top,
      ...(open?.length
        ? { openReports: new Set(Array.from(open, (el) => el.dataset.teamReport!)) }
        : {}),
      ...(id && position !== undefined ? { row: { id, offset: position - top } } : {}),
    };
  };
  const remember = (id: ThreadId, rowTop?: number) => savePlace(query, id, rowTop);
  const searchFor = (words: string) => {
    pending.current = undefined;
    setPlace(undefined);
    if (scroller.current) scroller.current.scrollTop = 0;
    savePlace(words);
    setQuery(words);
  };
  return {
    scroller,
    query,
    searchFor,
    remember,
    restoreWindow,
    olderWanted,
    setOlderWanted,
    openReports: place?.openReports,
  };
}
