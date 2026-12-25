import type { DndContextProps } from "@dnd-kit/core";

/**
 * What a screen reader hears while a list is put in order. Pass it to `DndContext`.
 *
 * Left alone, the library names items by their ids and keeps its spoken text inside the list it
 * wraps, where a listbox may hold nothing but its options. Here items go by the name on the
 * screen, places by their number, and the spoken text lives at the end of the page.
 */
export function reorderAccessibility(
  ids: ReadonlyArray<string>,
  nameOf: (id: string) => string | undefined,
): NonNullable<DndContextProps["accessibility"]> {
  const name = (id: unknown) => nameOf(String(id)) ?? "Item";
  const place = (id: unknown) => `place ${ids.indexOf(String(id)) + 1} of ${ids.length}`;
  // The library reports an item over its own place the moment it is picked up, and the last
  // words win, so both moments say the same.
  const holding = (id: unknown) => `Holding ${name(id)}, ${place(id)}.`;
  return {
    ...(typeof document === "undefined" ? {} : { container: document.body }),
    screenReaderInstructions: {
      draggable:
        "Press Space to pick up, the arrow keys to move, Space again to drop, or Escape to cancel.",
    },
    announcements: {
      onDragStart: ({ active }) => holding(active.id),
      onDragOver: ({ active, over }) =>
        over === null
          ? undefined
          : over.id === active.id
            ? holding(active.id)
            : `${place(over.id)}.`,
      onDragEnd: ({ active, over }) =>
        over ? `${name(active.id)} is now ${place(over.id)}.` : `${name(active.id)} stays put.`,
      onDragCancel: ({ active }) => `${name(active.id)} is back at ${place(active.id)}.`,
    },
  };
}
