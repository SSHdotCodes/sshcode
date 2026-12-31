import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  advanceReviewMark,
  type SavedReviewMark as ReviewMark,
} from "@t3tools/client-runtime/state/checkpoint-review";
import type { RunId, ScopedThreadRef } from "@t3tools/contracts";
import { create } from "zustand";
import { persist } from "zustand/middleware";

import { keepStoredText, localRecords, windowLayoutRecords } from "./lib/storage";

export type DiffPanelSelection =
  | { kind: "branch"; baseRef: string | null }
  | { kind: "unstaged"; filePath?: string; revealRequestId?: number }
  | { kind: "latest" }
  | { kind: "review" }
  | { kind: "turn"; turnId: RunId; filePath: string | null; revealRequestId: number };

// "branch" is the Changes view: everything this checkout changed since its base.
const DEFAULT_SELECTION: DiffPanelSelection = { kind: "branch", baseRef: null };

interface DiffPanelStoreState {
  byThreadKey: Record<string, DiffPanelSelection>;
  reviewSaveFailedFor: string | null;
  branchBaseRefByThreadKey: Record<string, string | null>;
  reviewedByThreadKey: Record<string, ReviewMark>;
  selectReview: (ref: ScopedThreadRef, mark?: ReviewMark) => void;
  undoReviewMark: (ref: ScopedThreadRef) => void;
  clearReviewMark: (ref: ScopedThreadRef) => void;
  selectGitScope: (ref: ScopedThreadRef, scope: "branch" | "unstaged", filePath?: string) => void;
  selectBranchBaseRef: (ref: ScopedThreadRef, baseRef: string | null) => void;
  selectLatestTurn: (ref: ScopedThreadRef) => void;
  selectTurn: (ref: ScopedThreadRef, turnId: RunId, filePath?: string) => void;
  reconcileTurnSelection: (ref: ScopedThreadRef, availableTurnIds: ReadonlyArray<RunId>) => void;
}

function normalizeBaseRef(baseRef: string | null): string | null {
  const normalized = baseRef?.trim();
  return normalized ? normalized : null;
}

// Panel choices belong to one window. Marks belong to the chat in every window.
const layoutKey = "t3code:diff-panel-state:v1";
const marksKey = "t3code:review-marks:v1";
type Marks = Pick<DiffPanelStoreState, "reviewedByThreadKey">;
// A click can beat the other window's storage event. Only a forward mark may
// advance the new position. Undo and Clear belong to the mark that was visible.
const marks = localRecords<Marks>(undefined, (mine, saved, previous) => {
  const next = mine as ReviewMark | undefined;
  const current = saved as ReviewMark | undefined;
  const before = previous as ReviewMark | undefined;
  return next && current && next.turnCount > Math.max(current.turnCount, before?.turnCount ?? 0)
    ? advanceReviewMark(current, next)
    : current;
});
function readMarks() {
  const saved = marks.getItem(marksKey);
  if (saved?.state?.reviewedByThreadKey) return saved.state.reviewedByThreadKey;
  // Before marks had their own record they lived with the main window's layout.
  const legacy = localRecords<Marks>().getItem(layoutKey)?.state?.reviewedByThreadKey;
  if (legacy) marks.setItem(marksKey, { state: { reviewedByThreadKey: legacy } });
  return legacy ?? {};
}

function saveMarks(reviewedByThreadKey: Marks["reviewedByThreadKey"]) {
  marks.setItem(marksKey, { state: { reviewedByThreadKey } });
  // localRecords only acknowledges the write after reading it back.
  if (marks.known().reviewedByThreadKey !== reviewedByThreadKey) return false;
  keepStoredText();
  return true;
}

export const useDiffPanelStore = create<DiffPanelStoreState>()(
  persist(
    (set) => ({
      byThreadKey: {},
      branchBaseRefByThreadKey: {},
      reviewedByThreadKey: {},
      reviewSaveFailedFor: null,
      selectReview: (ref, mark) =>
        set((state) => {
          const key = scopedThreadKey(ref);
          const reviewedByThreadKey = mark
            ? {
                ...state.reviewedByThreadKey,
                [key]: advanceReviewMark(state.reviewedByThreadKey[key], mark),
              }
            : state.reviewedByThreadKey;
          if (mark && !saveMarks(reviewedByThreadKey)) return { reviewSaveFailedFor: key };
          return {
            byThreadKey: { ...state.byThreadKey, [key]: { kind: "review" } },
            reviewedByThreadKey,
            reviewSaveFailedFor: null,
          };
        }),
      undoReviewMark: (ref) =>
        set((state) => {
          const key = scopedThreadKey(ref);
          const { [key]: mark, ...rest } = state.reviewedByThreadKey;
          if (mark?.previous) rest[key] = mark.previous;
          return saveMarks(rest)
            ? { reviewedByThreadKey: rest, reviewSaveFailedFor: null }
            : { reviewSaveFailedFor: key };
        }),
      clearReviewMark: (ref) =>
        set((state) => {
          const key = scopedThreadKey(ref);
          const { [key]: _mark, ...rest } = state.reviewedByThreadKey;
          return saveMarks(rest)
            ? { reviewedByThreadKey: rest, reviewSaveFailedFor: null }
            : { reviewSaveFailedFor: key };
        }),
      selectGitScope: (ref, scope, filePath) =>
        set((state) => {
          const threadKey = scopedThreadKey(ref);
          const previous = state.byThreadKey[threadKey];
          const previousBaseRef =
            previous?.kind === "branch"
              ? previous.baseRef
              : (state.branchBaseRefByThreadKey[threadKey] ?? null);
          return {
            byThreadKey: {
              ...state.byThreadKey,
              [threadKey]:
                scope === "branch"
                  ? { kind: "branch", baseRef: previousBaseRef }
                  : filePath
                    ? {
                        kind: "unstaged",
                        filePath,
                        revealRequestId:
                          previous?.kind === "unstaged" ? (previous.revealRequestId ?? 0) + 1 : 1,
                      }
                    : { kind: "unstaged" },
            },
            branchBaseRefByThreadKey:
              previous?.kind === "branch"
                ? { ...state.branchBaseRefByThreadKey, [threadKey]: previous.baseRef }
                : state.branchBaseRefByThreadKey,
          };
        }),
      selectBranchBaseRef: (ref, baseRef) =>
        set((state) => {
          const threadKey = scopedThreadKey(ref);
          const normalizedBaseRef = normalizeBaseRef(baseRef);
          return {
            byThreadKey: {
              ...state.byThreadKey,
              [threadKey]: { kind: "branch", baseRef: normalizedBaseRef },
            },
            branchBaseRefByThreadKey: {
              ...state.branchBaseRefByThreadKey,
              [threadKey]: normalizedBaseRef,
            },
          };
        }),
      selectLatestTurn: (ref) =>
        set((state) => ({
          byThreadKey: { ...state.byThreadKey, [scopedThreadKey(ref)]: { kind: "latest" } },
        })),
      selectTurn: (ref, turnId, filePath) =>
        set((state) => {
          const threadKey = scopedThreadKey(ref);
          const previous = state.byThreadKey[threadKey];
          return {
            byThreadKey: {
              ...state.byThreadKey,
              [threadKey]: {
                kind: "turn",
                turnId,
                filePath: filePath?.trim() || null,
                revealRequestId: previous?.kind === "turn" ? previous.revealRequestId + 1 : 1,
              },
            },
          };
        }),
      reconcileTurnSelection: (ref, availableTurnIds) =>
        set((state) => {
          const threadKey = scopedThreadKey(ref);
          const previous = state.byThreadKey[threadKey];
          const latestTurnId = availableTurnIds[0];
          if (
            previous?.kind !== "turn" ||
            latestTurnId === undefined ||
            availableTurnIds.includes(previous.turnId)
          ) {
            return state;
          }
          return {
            byThreadKey: {
              ...state.byThreadKey,
              [threadKey]: { ...previous, turnId: latestTurnId },
            },
          };
        }),
    }),
    {
      name: layoutKey,
      version: 2,
      storage: windowLayoutRecords(),
      partialize: (state) => ({
        byThreadKey: state.byThreadKey,
        branchBaseRefByThreadKey: state.branchBaseRefByThreadKey,
      }),
      merge: (saved, current) => ({
        ...current,
        ...(saved as Partial<DiffPanelStoreState>),
        reviewedByThreadKey: readMarks(),
      }),
    },
  ),
);

// Panel cleanup also removes marks for deleted chats.
useDiffPanelStore.subscribe(({ reviewedByThreadKey }, previous) => {
  if (
    previous.reviewedByThreadKey === reviewedByThreadKey ||
    marks.known().reviewedByThreadKey === reviewedByThreadKey
  )
    return;
  saveMarks(reviewedByThreadKey);
});

if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key !== marksKey || event.storageArea !== window.localStorage) return;
    // A late notice must not restore a mark since cleared in this window.
    useDiffPanelStore.setState({ reviewedByThreadKey: readMarks(), reviewSaveFailedFor: null });
  });
}

export function selectThreadDiffPanelSelection(
  byThreadKey: Record<string, DiffPanelSelection>,
  ref: ScopedThreadRef | null | undefined,
): DiffPanelSelection {
  if (!ref) return DEFAULT_SELECTION;
  return byThreadKey[scopedThreadKey(ref)] ?? DEFAULT_SELECTION;
}
