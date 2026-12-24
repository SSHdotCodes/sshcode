import { useRef, useState } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";

/**
 * The rows of a live list in the order and membership they had when the pointer came in, so
 * nothing moves under it: a row that finished stays where it was (`all` still finds it), and new
 * ones wait at the end. Rows that are gone for good leave.
 */
export function heldRowOrder<Row>(input: {
  readonly rows: ReadonlyArray<Row>;
  readonly all: ReadonlyArray<Row>;
  readonly held: ReadonlyArray<string>;
  readonly keyOf: (row: Row) => string;
}): ReadonlyArray<Row> {
  const byKey = new Map(input.all.map((row) => [input.keyOf(row), row]));
  const kept = new Set(input.held);
  return [
    ...input.held.flatMap((key) => byKey.get(key) ?? []),
    ...input.rows.filter((row) => !kept.has(input.keyOf(row))),
  ];
}

/**
 * Which row order to hold: taken when the pointer enters the list and dropped when it leaves.
 * A row's open message box holds it too, wherever the pointer goes: a row that moved to another
 * list would take the box and what is being typed with it.
 */
export function useHeldKeys(currentKeys: () => ReadonlyArray<string>) {
  const [held, setHeld] = useState<ReadonlyArray<string> | null>(null);
  const messagingRef = useRef(false);
  return {
    held,
    holdProps: {
      onPointerEnter: () => {
        if (!messagingRef.current) setHeld(currentKeys());
      },
      onPointerLeave: () => {
        if (!messagingRef.current) setHeld(null);
      },
    },
    /** Call as a row's message box opens and closes. */
    onMessagingChange: useStableCallback((open: boolean) => {
      messagingRef.current = open;
      setHeld(open ? (held ?? currentKeys()) : null);
    }),
  };
}
