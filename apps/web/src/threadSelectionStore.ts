/**
 * Zustand store for sidebar thread multi-selection state.
 *
 * Supports Cmd/Ctrl+Click (toggle individual), Shift+Click (range select),
 * and bulk actions on the selected set.
 */
import { create } from "zustand";

export interface ThreadSelectionState {
  /** Currently selected scoped thread keys. */
  selectedThreadKeys: ReadonlySet<string>;
  /** The scoped thread key that anchors shift-click range selection. */
  anchorThreadKey: string | null;
  /** What the last range from this anchor added, so the next one can replace it. */
  rangeThreadKeys: ReadonlySet<string>;
}

interface ThreadSelectionStore extends ThreadSelectionState {
  /** Toggle a single scoped thread key in the selection (Cmd/Ctrl+Click). */
  toggleThread: (threadKey: string) => void;
  /**
   * Select a range of threads (Shift+Click).
   * Requires the ordered list of scoped thread keys within the same project
   * so the store can compute which threads fall between anchor and target.
   * Another range from the same anchor replaces the last one, so it can also get shorter.
   */
  rangeSelectTo: (threadKey: string, orderedThreadKeys: readonly string[]) => void;
  /** Clear all selection state. */
  clearSelection: () => void;
  /** Remove specific scoped thread keys from the selection (e.g. after deletion). */
  removeFromSelection: (threadKeys: readonly string[]) => void;
  /** Set the anchor thread without adding it to the selection (e.g. on plain-click navigate). */
  setAnchor: (threadKey: string) => void;
  /** Check if any threads are selected. */
  hasSelection: () => boolean;
}

const EMPTY_SET = new Set<string>();

/** Clear completed deletions and missing threads, retaining failed or unprocessed threads. */
export function getThreadKeysToDeselectAfterDelete(
  selectedThreadKeys: readonly string[],
  deletedThreadKeys: ReadonlySet<string>,
  hasThread: (threadKey: string) => boolean,
): string[] {
  return selectedThreadKeys.filter((key) => deletedThreadKeys.has(key) || !hasThread(key));
}

export const useThreadSelectionStore = create<ThreadSelectionStore>((set, get) => ({
  selectedThreadKeys: EMPTY_SET,
  anchorThreadKey: null,
  rangeThreadKeys: EMPTY_SET,

  toggleThread: (threadKey) => {
    set((state) => {
      const next = new Set(state.selectedThreadKeys);
      if (next.has(threadKey)) {
        next.delete(threadKey);
      } else {
        next.add(threadKey);
      }
      // A range from the chat just taken out would select it again.
      const keptAnchor = state.anchorThreadKey === threadKey ? null : state.anchorThreadKey;
      const anchorThreadKey = next.has(threadKey) ? threadKey : keptAnchor;
      return {
        selectedThreadKeys: next,
        anchorThreadKey,
        rangeThreadKeys:
          anchorThreadKey === state.anchorThreadKey ? state.rangeThreadKeys : EMPTY_SET,
      };
    });
  },

  rangeSelectTo: (threadKey, orderedThreadKeys) => {
    set((state) => {
      const anchor = state.anchorThreadKey;
      if (anchor === null) {
        // No anchor yet — treat as a single toggle
        const next = new Set(state.selectedThreadKeys);
        next.add(threadKey);
        return {
          selectedThreadKeys: next,
          anchorThreadKey: threadKey,
          rangeThreadKeys: EMPTY_SET,
        };
      }

      const anchorIndex = orderedThreadKeys.indexOf(anchor);
      const targetIndex = orderedThreadKeys.indexOf(threadKey);
      if (anchorIndex === -1 || targetIndex === -1) {
        // Anchor or target not in this list (different project?) — fallback to toggle
        const next = new Set(state.selectedThreadKeys);
        next.add(threadKey);
        return {
          selectedThreadKeys: next,
          anchorThreadKey: threadKey,
          rangeThreadKeys: EMPTY_SET,
        };
      }

      const start = Math.min(anchorIndex, targetIndex);
      const end = Math.max(anchorIndex, targetIndex);
      const kept = [...state.selectedThreadKeys].filter((key) => !state.rangeThreadKeys.has(key));
      const next = new Set(kept);
      const added = orderedThreadKeys.slice(start, end + 1).filter((key) => !next.has(key));
      // Keep anchor stable so subsequent shift-clicks start from the same point
      return {
        selectedThreadKeys: new Set([...kept, ...added]),
        anchorThreadKey: anchor,
        rangeThreadKeys: new Set(added),
      };
    });
  },

  clearSelection: () => {
    const state = get();
    if (state.selectedThreadKeys.size === 0 && state.anchorThreadKey === null) return;
    set({ selectedThreadKeys: EMPTY_SET, anchorThreadKey: null, rangeThreadKeys: EMPTY_SET });
  },

  setAnchor: (threadKey) => {
    if (get().anchorThreadKey === threadKey) return;
    set({ anchorThreadKey: threadKey, rangeThreadKeys: EMPTY_SET });
  },

  removeFromSelection: (threadKeys) => {
    set((state) => {
      const toRemove = new Set(threadKeys);
      let changed = false;
      const next = new Set<string>();
      for (const key of state.selectedThreadKeys) {
        if (toRemove.has(key)) {
          changed = true;
        } else {
          next.add(key);
        }
      }
      if (!changed) return state;
      const newAnchor =
        state.anchorThreadKey !== null && toRemove.has(state.anchorThreadKey)
          ? null
          : state.anchorThreadKey;
      return {
        selectedThreadKeys: next,
        anchorThreadKey: newAnchor,
        rangeThreadKeys: newAnchor === null ? EMPTY_SET : state.rangeThreadKeys,
      };
    });
  },

  hasSelection: () => get().selectedThreadKeys.size > 0,
}));
