import { nextResult } from "@t3tools/client-runtime/state/subagent-results";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { type HistoryState, useLocation } from "@tanstack/react-router";
import { isChatWindow } from "./chatWindow/chatWindowRole";
import type { AppRouter } from "./router";
import { splitPaneIndex, useSplitChatStore } from "./splitChatStore";
import { buildThreadRouteParams } from "./threadRoutes";
import { appAtomRegistry } from "./rpc/atomRegistry";
import { readThreadShell } from "./state/entities";
import { environmentShell } from "./state/shell";

declare module "@tanstack/react-router" {
  interface HistoryState {
    // Keep the order and filter the reader chose, even when another subagent finishes.
    // No names, reports or extra reads of the lead's older turns.
    subagentResults?: ReadonlyArray<ScopedThreadRef>;
    subagentResultOwner?: string;
    subagentLead?: ScopedThreadRef;
    subagentStep?: { readonly target: string; readonly direction: "Previous" | "Next" };
  }
}

/** Even the full active list leaves out archived results. Only skip confirmed deletions. */
export function isDeletedResult(ref: ScopedThreadRef) {
  const thread = readThreadShell(ref);
  if (thread) return thread.deletedAt != null;
  const state = appAtomRegistry.get(environmentShell.stateValueAtom(ref.environmentId));
  return state.status === "live" && state.deletedIds?.has(ref.threadId) === true;
}

/** Keep the list with the pane that opened it while focus goes to its neighbor. */
export function keepResultWalk(active: ScopedThreadRef | null) {
  return (state: HistoryState): HistoryState =>
    active && state.subagentResults
      ? {
          subagentResults: state.subagentResults,
          ...(state.subagentLead && { subagentLead: state.subagentLead }),
          subagentResultOwner: state.subagentResultOwner ?? scopedThreadKey(active),
        }
      : {};
}

export function useSubagentResults(ref: ScopedThreadRef | null) {
  return useLocation({
    select: ({ state, pathname }) => {
      if (!ref || !state.subagentResults) return;
      const owns = state.subagentResultOwner
        ? state.subagentResultOwner === scopedThreadKey(ref)
        : decodeURIComponent(pathname) === `/${ref.environmentId}/${ref.threadId}`;
      return owns ? state.subagentResults : undefined;
    },
  });
}

export function placeResultInPane(from: ScopedThreadRef, to: ScopedThreadRef) {
  if (isChatWindow()) return;
  const store = useSplitChatStore.getState();
  const pane = splitPaneIndex(store.split, from);
  if (pane === 0 || pane === 1)
    store.placeInPane(pane, scopeThreadRef(to.environmentId, to.threadId));
}

export function resultWalkState(
  to: ScopedThreadRef,
  results: ReadonlyArray<ScopedThreadRef>,
  lead?: ScopedThreadRef | null,
): HistoryState {
  return {
    subagentResults: results,
    subagentResultOwner: scopedThreadKey(to),
    ...(lead && { subagentLead: lead }),
  };
}

export function ownsResultWalk(state: HistoryState | undefined, ref: ScopedThreadRef) {
  return (
    state?.subagentResults !== undefined &&
    (state.subagentResultOwner === undefined ||
      state.subagentResultOwner === scopedThreadKey(ref)) &&
    state.subagentResults.some(
      (row) => row.threadId === ref.threadId && row.environmentId === ref.environmentId,
    )
  );
}

/** Advance once the command succeeds, never after the reader moved on. */
export function planResultAdvance(
  router: AppRouter,
  ref: ScopedThreadRef,
  action: "archive" | "settle" | "delete",
  leaving?: (row: ScopedThreadRef) => boolean,
) {
  const state = router.state.location.state;
  const results = state?.subagentResults;
  if (!results || !ownsResultWalk(state, ref)) return;
  const index = results.findIndex(
    (row) => row.threadId === ref.threadId && row.environmentId === ref.environmentId,
  );
  const lead = state.subagentLead;
  return async () => {
    if (router.state.location.state !== state) return;
    const next = nextResult(results, index, action, {
      wrap: false,
      deleted: (row) => leaving?.(row) || isDeletedResult(row),
    });
    if (next) {
      placeResultInPane(ref, next.row);
      await router.navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(next.row),
        state: resultWalkState(next.row, next.rows, lead),
        replace: true,
      });
    } else router.history.back();
  };
}
