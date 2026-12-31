import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import { useLayoutEffect, useRef, useState } from "react";

import { usePrivacyMode } from "../../hooks/usePrivacyMode";

// Only the last list in this window. Search words stay out of browser history.
interface Place {
  key: string;
  query: string;
  older: boolean;
  top: number;
  row?: { id: ThreadId; offset: number };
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
  const [place] = useState(() => (last?.key === key() ? last : undefined));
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
      const top = rowTop(list, saved.row.id);
      if (top === undefined) return;
      list.scrollTop = top - saved.row.offset;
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
    last = {
      key: entry,
      query: words,
      older: olderWanted,
      top,
      ...(id && position !== undefined ? { row: { id, offset: position - top } } : {}),
    };
  };
  const remember = (id: ThreadId, rowTop?: number) => savePlace(query, id, rowTop);
  const searchFor = (words: string) => {
    pending.current = undefined;
    if (scroller.current) scroller.current.scrollTop = 0;
    savePlace(words);
    setQuery(words);
  };
  return { scroller, query, searchFor, remember, restoreWindow, olderWanted, setOlderWanted };
}
