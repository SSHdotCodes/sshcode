import type { MessageId, RunId, ThreadId } from "@t3tools/contracts";

import type { EventSinkV2Shape } from "./EventSink.ts";

type ToldNotes = Parameters<EventSinkV2Shape["returnThreadLink"]>[0];

export interface SteerNotes {
  readonly runId: RunId;
  /** The steer they went along with. */
  readonly steerId: MessageId;
  readonly notes: ToldNotes;
}

// What linked chats said that went into a running turn with a steer. A provider may report only
// at the turn's end that it never read that steer, so the chat's next start looks at it again.
// Kept in memory: after a restart they count as told.
const told = new Map<ThreadId, ReadonlyArray<SteerNotes>>();

export const rememberSteerNotes = (entry: SteerNotes) => {
  const { threadId } = entry.notes;
  told.set(threadId, [...(told.get(threadId) ?? []), entry]);
};

/** The notes told in turns before `runId`, once. */
export const takeSteerNotes = (threadId: ThreadId, runId: RunId): ReadonlyArray<SteerNotes> => {
  const entries = told.get(threadId);
  if (entries === undefined) return [];
  const own = entries.filter((entry) => entry.runId === runId);
  if (own.length === 0) told.delete(threadId);
  else told.set(threadId, own);
  return entries.filter((entry) => entry.runId !== runId);
};
