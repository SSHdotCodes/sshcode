import { useEffect, useLayoutEffect, useState } from "react";
import { createStore, useStore } from "zustand";

/**
 * Which timeline rows just arrived in an open chat, so only those animate in. Rows also
 * appear when a chat opens, when older history is paged in and when the reader switches
 * chats; none of those are arrivals.
 */
export const TIMELINE_ARRIVAL_MS = 300;
// More than this many new rows at once is a load, not something that just happened.
const MAX_ARRIVALS_AT_ONCE = 3;

const ARRIVAL_ROW_KINDS = new Set([
  "message",
  "work",
  "work-live",
  "work-toggle",
  "event",
  "proposed-plan",
  "html-render",
  "mcp-app",
  "context-compaction",
  "worktree-setup",
]);

interface TimelineArrivalRow {
  readonly id: string;
  readonly kind: string;
  readonly message?: { readonly role: string; readonly runId: string | null };
}

const NO_ARRIVALS: ReadonlyMap<string, number> = new Map();

/** True for content rows that should fade up on live arrival (never chrome or expanded folds). */
export function shouldAnimateTimelineRowArrival(
  kind: string,
  options?: { readonly isExpandedToolGroup?: boolean },
): boolean {
  if (kind === "work" && options?.isExpandedToolGroup) return false;
  return ARRIVAL_ROW_KINDS.has(kind);
}

// Activity indicators can stay below newly appended content.
function isTimelineContentAnchor(row: TimelineArrivalRow): boolean {
  return row.kind !== "working" && row.kind !== "thinking";
}

function appendTimelineRows(
  known: Set<string>,
  rows: ReadonlyArray<TimelineArrivalRow>,
): ReadonlyArray<string> {
  const hasBaseline = known.size > 0;
  const appended: string[] = [];
  let foundAnchor = false;
  let added = 0;
  for (const row of rows) {
    if (!isTimelineContentAnchor(row)) continue;
    if (known.has(row.id)) {
      foundAnchor = true;
      appended.length = 0;
      continue;
    }
    known.add(row.id);
    added++;
    // The first prompt enters with the new chat. Later local sends already have
    // their final ids, so keep them visible through acknowledgement.
    if (
      hasBaseline &&
      row.kind === "message" &&
      row.message?.role === "user" &&
      row.message.runId === null
    )
      continue;
    if (added <= MAX_ARRIVALS_AT_ONCE) appended.push(row.id);
  }
  return added > MAX_ARRIVALS_AT_ONCE || (hasBaseline && !foundAnchor) ? [] : appended;
}

/** Observes committed rows. A null scope means the timeline is still loading. */
export function createTimelineArrivalTracker() {
  let scopeKey: string | null = null;
  const known = new Set<string>();

  return (nextScopeKey: string | null, rows: ReadonlyArray<TimelineArrivalRow>) => {
    if (nextScopeKey === null || nextScopeKey !== scopeKey) {
      scopeKey = nextScopeKey;
      known.clear();
      if (scopeKey !== null) {
        for (const row of rows) {
          if (isTimelineContentAnchor(row)) known.add(row.id);
        }
      }
      return null;
    }
    return appendTimelineRows(known, rows);
  };
}

export function useTimelineArrivals(
  scopeKey: string | null,
  rows: ReadonlyArray<TimelineArrivalRow>,
) {
  const [observe] = useState(createTimelineArrivalTracker);
  // Rows subscribe to their own marker. Publishing a new map through Context
  // would redraw the whole screen both on arrival and again on expiry.
  const [store] = useState(() => createStore(() => NO_ARRIVALS));
  const arrivals = useStore(store);

  // Activity disconnects layout effects when a kept chat leaves the screen.
  useLayoutEffect(
    () => () => {
      observe(null, []);
      store.setState(NO_ARRIVALS, true);
    },
    [observe, store],
  );

  // Observe only committed rows, then flush the markers before the browser paints them.
  useLayoutEffect(() => {
    const appended = observe(scopeKey, rows);
    if (appended === null) {
      store.setState(NO_ARRIVALS, true);
      return;
    }
    if (appended.length === 0) return;

    const expiresAt = performance.now() + TIMELINE_ARRIVAL_MS;
    const next = new Map(store.getState());
    for (const id of appended) next.set(id, expiresAt);
    store.setState(next, true);
  }, [observe, rows, scopeKey, store]);

  useEffect(() => {
    if (arrivals.size === 0) return;
    const nextExpiry = Math.min(...arrivals.values());
    const timer = window.setTimeout(
      () => {
        if (store.getState() !== arrivals) return;
        const now = Math.max(nextExpiry, performance.now());
        const remaining = new Map([...arrivals].filter(([, expiresAt]) => expiresAt > now));
        store.setState(remaining.size > 0 ? remaining : NO_ARRIVALS, true);
      },
      Math.max(0, nextExpiry - performance.now()),
    );
    return () => window.clearTimeout(timer);
  }, [arrivals, store]);

  return store;
}
