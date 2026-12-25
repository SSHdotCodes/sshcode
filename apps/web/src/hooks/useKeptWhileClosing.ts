import { useState } from "react";

/**
 * A value for a dialog's words. Closing often clears what the dialog was about, while it still
 * fades out for a moment, so from then on this gives the last value from when it was `open`.
 * The value must keep its identity between renders: a string, or something held in state.
 */
export function useKeptWhileClosing<T>(open: boolean, value: T): T {
  const [shown, setShown] = useState<T>(() => value);
  if (!open) return shown;
  if (!Object.is(value, shown)) setShown(() => value);
  return value;
}
