import { useAnnouncements } from "../lib/announce";

/**
 * The app's one spoken line, mounted with the app: a screen reader follows only a region that was
 * there before its text. `aria-live` is written out because open dialogs hide the rest of the page
 * from screen readers, except elements that carry it.
 */
export function ScreenReaderAnnouncer() {
  const spoken = useAnnouncements((state) => state.spoken);
  return (
    <div role="status" aria-live="polite" aria-atomic="false" className="sr-only">
      {spoken.map(({ id, text }) => (
        <p key={id}>{text}</p>
      ))}
    </div>
  );
}
