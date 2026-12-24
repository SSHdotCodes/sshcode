/**
 * Rename commit rule shared by the chat header and the sidebar's inline rename: trim, reject
 * empty (the caller toasts), and skip the mutation when nothing changed. Its own module so
 * the sidebar, which loads first, does not bring the chat header with it.
 */
export function resolveRenameCommit(input: {
  readonly title: string;
  readonly originalTitle: string;
  /**
   * The title the field opened with. Leaving it untouched is a no-op even if
   * the live title changed meanwhile (a generated title, or a rename from
   * another device), so blurring the field never writes the old text back.
   */
  readonly startTitle?: string;
}): { action: "commit"; title: string } | { action: "reject-empty" } | { action: "noop" } {
  const trimmed = input.title.trim();
  if (trimmed.length === 0) return { action: "reject-empty" };
  if (trimmed === input.originalTitle || trimmed === input.startTitle?.trim()) {
    return { action: "noop" };
  }
  return { action: "commit", title: trimmed };
}
