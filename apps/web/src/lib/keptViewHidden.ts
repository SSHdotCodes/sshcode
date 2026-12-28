import { createContext, use } from "react";

/**
 * True inside a view that stays mounted while it is off the screen (see KeptChatPane).
 * React 19.3 hides portal contents too. We also mark the portal containers hidden and
 * use this flag to stop work that depends on a visible anchor, such as measuring a menu.
 */
export const KeptViewHiddenContext = createContext(false);

export function useKeptViewHidden(): boolean {
  return use(KeptViewHiddenContext);
}
