/** How Node, Rust, Python, Go and SQLite word a write that found no room. */
const DISK_FULL =
  /\b(?:ENOSPC|EDQUOT|SQLITE_FULL)\b|\bno space left on device\b|\bdisk quota exceeded\b|\bdisk is full\b/iu;

/** What a person reads, and does, when an agent could not save its work. */
export const DISK_FULL_REASON =
  "The disk is full on the computer this chat runs on. Free some space, then retry the turn.";

/** Whether a failure's words are those of a full disk, whichever program wrote them. */
export const isDiskFullMessage = (message: string): boolean => DISK_FULL.test(message);
