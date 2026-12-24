import { createContext, use } from "react";

/**
 * True inside a view that stays mounted while it is off the screen (see KeptChatPane).
 * React hides such a view's own DOM but not what it portals to the document, so every
 * portaled layer takes this as its `hidden`: menus and panels leave with their view and are
 * as they were on the way back.
 */
export const KeptViewHiddenContext = createContext(false);

export function useKeptViewHidden(): boolean {
  return use(KeptViewHiddenContext);
}
