import { createContext, useState, type RefCallback } from "react";
import { useStableCallback } from "../hooks/useStableCallback";

/** A panel that changes its React tree at a breakpoint must keep the tree that owns
 * an open popup. Track the actual portals, including a menu handing off to a dialog. */
export const PopupPortalRef = createContext<RefCallback<HTMLDivElement> | null>(null);

export function usePopupLayout<const T>(layout: T) {
  const [held, setHeld] = useState<{ layout: T; count: number } | null>(null);
  const portalRef = useStableCallback((node: HTMLDivElement | null) => {
    if (node) {
      setHeld((current) =>
        current ? { ...current, count: current.count + 1 } : { layout, count: 1 },
      );
      return;
    }
    // A dialog's portal can attach just after the menu's detaches in the same commit.
    queueMicrotask(() => {
      setHeld((current) =>
        current && current.count > 1 ? { ...current, count: current.count - 1 } : null,
      );
    });
  });
  return [held ? held.layout : layout, portalRef] as const;
}
