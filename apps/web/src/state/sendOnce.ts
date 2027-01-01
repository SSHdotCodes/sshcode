import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { isUnanswered, makeSendOnce } from "@t3tools/client-runtime/state/send-once";
import {
  CommandId,
  type EnvironmentId,
  MessageId,
  type ScheduledTaskId,
  type ScheduledTaskRunNowInput,
  type ThreadId,
} from "@t3tools/contracts";
import { draftFingerprint } from "@t3tools/shared/draftFingerprint";

import { randomUUID } from "~/lib/utils";

// Reloading a window can leave the draft but lose the id of a request already
// on its way. Keep just fingerprints and ids in this window, never the words.
function windowSender(key: string, rememberMs: number): ReturnType<typeof makeSendOnce> {
  const sendOnce = makeSendOnce(
    randomUUID,
    {
      load(since) {
        const ids = new Map<string, string>();
        try {
          const stored: unknown = JSON.parse(sessionStorage.getItem(key) ?? "[]");
          if (Array.isArray(stored)) {
            for (const row of stored) {
              if (!Array.isArray(row)) continue;
              const [digest, id, at] = row;
              if (
                typeof digest !== "string" ||
                typeof id !== "string" ||
                !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id) ||
                typeof at !== "number" ||
                Date.now() - at > rememberMs
              )
                continue;
              ids.set(digest, id);
              since.set(digest, at);
            }
          }
        } catch {
          // Storage unavailable or unreadable. Retries still work in memory.
        }
        return ids;
      },
      save(ids, since) {
        try {
          const now = Date.now();
          const entries = [];
          for (const [digest, id] of ids) {
            const at = since.get(digest) ?? now;
            if (now - at <= rememberMs) entries.push([digest, id, at]);
          }
          if (entries.length) sessionStorage.setItem(key, JSON.stringify(entries));
          else sessionStorage.removeItem(key);
        } catch {
          // Site storage can be full or disabled.
        }
      },
    },
    rememberMs,
  );
  return (words, send) => sendOnce([draftFingerprint(JSON.stringify(words))], send);
}

/**
 * One hour is enough to come back from a tunnel or a short sleep and press again. Later the same
 * words, such as asking a reviewer for another look, are meant anew: the server would answer with
 * the first one and do nothing. A duplicated tab also brings a copy of these ids along.
 */
export const sendOnce = windowSender("t3code:pending-sends", 60 * 60_000);

// Keep the same retry behavior in this window when site storage is full or disabled.
const unsavedSchedules = new Map<string, string>();

/** A retry can come from a reopened dialog with a different time. Recover the original
 * task before offering to edit it, so both times cannot fire. Once the first time is over,
 * the same words are a new message: the server would answer with the one it already sent. */
export const scheduleMessageOnce = async <R extends AtomCommandResult<unknown, unknown>>(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  prompt: string,
  runAt: string,
  save: (commandId: CommandId) => Promise<R>,
): Promise<R> => {
  // Drafts survive reloads and are shared by windows. Remember the id before sending,
  // without keeping a second copy of the message or overwriting other pending schedules.
  const key =
    "t3code:schedule-message:" +
    draftFingerprint(JSON.stringify([environmentId, threadId, prompt.trim()]));
  const kept = (value: string | null | undefined) =>
    value && Date.parse(value.slice(0, value.indexOf(" "))) > Date.now() ? value : undefined;
  let entry = kept(unsavedSchedules.get(key));
  try {
    entry = kept(localStorage.getItem(key)) ?? entry ?? `${runAt} ${randomUUID()}`;
    localStorage.setItem(key, entry);
    unsavedSchedules.delete(key);
  } catch {
    entry ??= `${runAt} ${randomUUID()}`;
    unsavedSchedules.set(key, entry);
  }
  const result = await save(CommandId.make(entry.slice(entry.indexOf(" ") + 1)));
  if (!isUnanswered(result)) {
    if (unsavedSchedules.get(key) === entry) unsavedSchedules.delete(key);
    try {
      if (localStorage.getItem(key) === entry) localStorage.removeItem(key);
    } catch {
      // Storage can become unavailable while the request is in flight.
    }
  }
  return result;
};

/** `sendOnce` for what can be wanted once more later in the day, in the same words. */
export const sendOnceWithinMinutes = windowSender("t3code:recent-sends", 10 * 60_000);
/**
 * "Run now" on a schedule. Pressed again right after a lost answer it is the same run; later in
 * the day the schedule is wanted once more.
 */
export const runScheduleOnce = <R extends AtomCommandResult<unknown, unknown>>(
  environmentId: EnvironmentId,
  taskId: ScheduledTaskId,
  run: (input: ScheduledTaskRunNowInput) => Promise<R>,
) =>
  sendOnceWithinMinutes([environmentId, taskId], (id) =>
    run({ id: taskId, commandId: CommandId.make(id) }),
  );

/** The ids of a message sent through `sendOnce`: sending it again is the same message. */
export const sentMessageIds = (id: string) => ({
  commandId: CommandId.make(id),
  messageId: MessageId.make(id),
});
