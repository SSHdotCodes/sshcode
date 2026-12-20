import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { resolveStorage } from "../../lib/storage";

/** One fold per chat details section: what it keeps behind a tap. */
export type ThreadDetailsFoldId = "automations" | "agents" | "limits" | "usage";

/**
 * Which chat details folds are open. The choice belongs to the section, not the chat,
 * so a fold opened in one chat is open in the next. Folds start closed.
 */
export const useThreadDetailsFolds = create<{
  readonly open: Partial<Record<ThreadDetailsFoldId, true>>;
  readonly toggle: (id: ThreadDetailsFoldId) => void;
}>()(
  persist(
    (set) => ({
      open: {},
      toggle: (id) =>
        set((state) => {
          const open: Partial<Record<ThreadDetailsFoldId, true>> = { ...state.open };
          if (open[id]) delete open[id];
          else open[id] = true;
          return { open };
        }),
    }),
    {
      name: "t3code:thread-details-folds:v1",
      storage: createJSONStorage(() =>
        resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
      ),
      partialize: (state) => ({ open: state.open }) as typeof state,
    },
  ),
);

/** A section's fold: whether it is open, and the toggle for its header. */
export function useThreadDetailsFold(id: ThreadDetailsFoldId): readonly [boolean, () => void] {
  const open = useThreadDetailsFolds((state) => state.open[id] === true);
  const toggle = useThreadDetailsFolds((state) => state.toggle);
  return [open, () => toggle(id)];
}
