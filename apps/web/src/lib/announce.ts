import { create } from "zustand";

/** How long the words stay in the page, so a screen reader that lags behind still finds them. */
const SPOKEN_TEXT_STAYS_MS = 10_000;

interface Announcement {
  readonly id: number;
  readonly text: string;
}

export const useAnnouncements = create<{ readonly spoken: ReadonlyArray<Announcement> }>(() => ({
  spoken: [],
}));

let lastId = 0;

/**
 * Says something to a person who uses a screen reader, once they pause. For news that shows on the
 * screen without taking the focus. `ScreenReaderAnnouncer` holds the text.
 */
export function announce(text: string): void {
  const id = ++lastId;
  useAnnouncements.setState(({ spoken }) => ({ spoken: [...spoken, { id, text }] }));
  setTimeout(() => {
    useAnnouncements.setState(({ spoken }) => ({
      spoken: spoken.filter((item) => item.id !== id),
    }));
  }, SPOKEN_TEXT_STAYS_MS);
}
