import { create } from "zustand";

/** The chats, by scoped thread key, whose folder Git is moving to another branch right now. */
export const useBranchSwitches = create<{ readonly switching: ReadonlySet<string> }>(() => ({
  switching: new Set(),
}));

/** Marks the chat for as long as `switchBranch` runs, so no message starts an agent in between. */
export async function whileSwitchingBranch(
  threadKey: string,
  switchBranch: () => Promise<void>,
): Promise<void> {
  const mark = (on: boolean) =>
    useBranchSwitches.setState(({ switching }) => {
      const next = new Set(switching);
      if (on) next.add(threadKey);
      else next.delete(threadKey);
      return { switching: next };
    });
  mark(true);
  try {
    await switchBranch();
  } finally {
    mark(false);
  }
}
