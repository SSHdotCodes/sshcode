/**
 * A long turn can fill an entire server window with activity that folds to
 * one row. Fill the initial screen without retriggering on each stream tick.
 * Scrolling and explicit retries remain independent of this opening budget.
 */
export function createOpeningHistoryFill() {
  let chat: string | undefined;
  const requested = new Set<string>();
  return (input: {
    readonly chat: string;
    readonly cursor: string;
    readonly messages: number;
    readonly contentLength: number;
    readonly viewport: number;
  }) => {
    if (input.chat !== chat) {
      requested.clear();
      chat = input.chat;
    }
    if (
      !input.cursor ||
      !(input.viewport > 0) ||
      requested.size >= 4 ||
      requested.has(input.cursor)
    )
      return false;
    // Keep at least one reply in reach. When there's already conversation
    // on screen, the measured list has to be short to justify another page.
    if (input.messages > 0 && (input.messages > 2 || input.contentLength > input.viewport + 96))
      return false;
    requested.add(input.cursor);
    return true;
  };
}
