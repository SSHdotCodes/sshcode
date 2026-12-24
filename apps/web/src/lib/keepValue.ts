import { shallow } from "zustand/shallow";

/**
 * A function that hands back the value it gave last while the next one holds the same things.
 * Working chats rebuild their lists and small objects several times a second, mostly with nothing
 * new in them, and every new one redraws all that reads it. One keeper serves one value.
 */
export function createKeeper<T>(same: (kept: T, next: T) => boolean = shallow) {
  let kept: { readonly value: T } | null = null;
  return (next: T): T => {
    if (kept === null || !same(kept.value, next)) kept = { value: next };
    return kept.value;
  };
}

/** Whether two lists hold flat objects with the same fields, in the same order. */
export function sameFlatEntries<T extends object>(left: readonly T[], right: readonly T[]) {
  return (
    left.length === right.length && left.every((entry, index) => shallow(entry, right[index]!))
  );
}
