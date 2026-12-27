import type {
  CommandId,
  MessageId,
  OrchestrationV2ThreadProjection,
  RunId,
} from "@t3tools/contracts";

import { createMemoryStorage, keepStoredText } from "../../lib/storage";
import type { ChatMessage } from "../../types";

const PREFIX = "t3code:rewinding-message:v1:";

/** A message on its way out of a chat and back into the message box ("Edit from here"). */
export interface RewindBackup {
  readonly requestId: CommandId;
  readonly earlierRequests?: ReadonlyArray<CommandId>;
  readonly message: Pick<ChatMessage, "text" | "attachments" | "context"> & {
    readonly id: MessageId;
    readonly runId: RunId | null;
  };
  /** The runs that go: those after the first ordinal, up to the second. */
  readonly afterOrdinal: number;
  readonly throughOrdinal: number;
}

const storage = typeof localStorage === "undefined" ? createMemoryStorage() : localStorage;

const savedKeys = (): string[] =>
  Array.from({ length: storage.length }, (_, index) => storage.key(index)).flatMap((key) =>
    key?.startsWith(PREFIX) ? key.slice(PREFIX.length) : [],
  );

/** By chat, what a page that was reloaded or closed meanwhile had not put back yet. */
const left = new Map<string, RewindBackup>();
for (const threadKey of savedKeys()) {
  const entry = read(threadKey);
  if (entry) left.set(threadKey, entry);
}

function read(threadKey: string): RewindBackup | null {
  try {
    const entry = JSON.parse(storage.getItem(PREFIX + threadKey) ?? "null") as RewindBackup | null;
    return typeof entry?.message?.text === "string" ? entry : null;
  } catch {
    return null;
  }
}

export const leftRewind = (threadKey: string): RewindBackup | null => left.get(threadKey) ?? null;

/** Keeps the words while only this page knows them. `refuse` when the message stays in the chat. */
export function backUpRewind(threadKey: string, backup: RewindBackup) {
  const earlier = left.get(threadKey);
  const saved = read(threadKey);
  // After a lost reply, even a refused retry may be followed by a snapshot of the
  // first rewind. Only keep request IDs for the very same message and target.
  const previous =
    saved?.message.id === backup.message.id &&
    saved.message.runId === backup.message.runId &&
    saved.afterOrdinal === backup.afterOrdinal
      ? saved
      : null;
  const pending = previous
    ? { ...backup, earlierRequests: [...(previous.earlierRequests ?? []), previous.requestId] }
    : backup;
  const save = (entry: RewindBackup) => {
    try {
      storage.setItem(PREFIX + threadKey, JSON.stringify(entry));
    } catch (cause) {
      throw new Error("Could not save a copy of this message. Free some space and try again.", {
        cause,
      });
    }
    keepStoredText();
  };
  save(pending);
  left.delete(threadKey);
  return {
    pending,
    refuse: () => {
      if (!previous) {
        takeRewind(threadKey, backup.requestId);
        return;
      }
      // Another window may have saved the first copy after this page opened.
      // Replace our retry directly so a failed write never leaves the chat without a copy.
      if (read(threadKey)?.requestId !== backup.requestId) return;
      save(previous);
      if (earlier?.requestId === previous.requestId) left.set(threadKey, previous);
    },
  };
}

/** Ends a backup. `false` when another window has put the message back already. */
export function takeRewind(threadKey: string, requestId: CommandId): boolean {
  if (left.get(threadKey)?.requestId === requestId) left.delete(threadKey);
  if (read(threadKey)?.requestId !== requestId) return false;
  storage.removeItem(PREFIX + threadKey);
  return true;
}

/** Drops the backups of the chats whose keys, closed with a colon, begin like this. */
export function forgetRewinds(chats: string): void {
  for (const threadKey of savedKeys()) {
    if (!`${threadKey}:`.startsWith(chats)) continue;
    left.delete(threadKey);
    storage.removeItem(PREFIX + threadKey);
  }
}

/** A queued message stays when the conversation goes back. */
export function rewindThroughOrdinal(runs: OrchestrationV2ThreadProjection["runs"]): number {
  return runs.reduce(
    (last, run) => (run.status === "queued" ? last : Math.max(last, run.ordinal)),
    0,
  );
}

/** How a rewind ended that this page did not see the end of; `null` while nobody can tell. */
export function rewindEnd(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "messages">,
  { requestId, earlierRequests, message, afterOrdinal, throughOrdinal }: RewindBackup,
): "gone" | "failed" | null {
  if (projection.thread.rollbackFailure?.requestId === requestId) return "failed";
  const { rollbackRequestId, rollbackFailure } = projection.thread;
  if (!rollbackRequestId || rollbackFailure?.requestId === rollbackRequestId) return null;
  if (rollbackRequestId !== requestId && !earlierRequests?.includes(rollbackRequestId)) return null;
  // A freshly loaded chat lists neither the runs it went back over nor their messages.
  const own = projection.runs.find((run) => run.id === message.runId);
  if (own ? own.status !== "rolled_back" : projection.messages.some(({ id }) => id === message.id))
    return null;
  const isGoing = projection.runs.some(
    (run) =>
      run.ordinal > afterOrdinal && run.ordinal <= throughOrdinal && run.status !== "rolled_back",
  );
  return isGoing ? null : "gone";
}
