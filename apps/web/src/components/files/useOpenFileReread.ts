import { useForegroundRefresh } from "../../hooks/useForegroundRefresh";

const REREAD_MS = 5_000;
/** A long file is read less often, for the sake of a slow link to another computer. */
const LONG_FILE_BYTES = 128 * 1024;
const LONG_FILE_REREAD_MS = 30_000;

/**
 * Reads the open file again now and then, and as the window comes to the front. The chat's own work
 * and Git's line counts refresh it at once, but nothing tells of an edit from elsewhere that keeps
 * the counts, or of any edit to a file Git ignores.
 */
export function useOpenFileReread(input: {
  readonly enabled: boolean;
  /** A read is under way; another would start it over. */
  readonly busy: boolean;
  /** Binary reads have no size. Check them at the same pace as large files. */
  readonly byteLength: number | null;
  readonly refresh: () => void;
}): void {
  const everyMs =
    input.byteLength === null || input.byteLength > LONG_FILE_BYTES
      ? LONG_FILE_REREAD_MS
      : REREAD_MS;
  useForegroundRefresh(input.enabled ? everyMs : null, () => {
    if (!input.busy) input.refresh();
  });
}
