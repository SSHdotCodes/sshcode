import type { SwipeableMethods } from "react-native-gesture-handler/ReanimatedSwipeable";

/**
 * One handle per swipe row for the lists' "which row is open" bookkeeping.
 *
 * ReanimatedSwipeable rebuilds its methods object whenever its callbacks change. A row
 * re-renders as a swipe starts (its action buttons mount then), so the object reported
 * at drag start and the one reported when the row opens differed, and the list closed
 * the row it had just opened as if it were another row. `handle` keeps one identity and
 * drives whatever methods the swipeable last attached (pass `attach` as its ref).
 */
export function createSwipeableHandle(): {
  readonly handle: SwipeableMethods;
  readonly attach: (methods: SwipeableMethods | null) => void;
} {
  let current: SwipeableMethods | null = null;
  return {
    attach: (methods) => {
      current = methods;
    },
    handle: {
      close: () => current?.close(),
      openLeft: () => current?.openLeft(),
      openRight: () => current?.openRight(),
      reset: () => current?.reset(),
    },
  };
}
