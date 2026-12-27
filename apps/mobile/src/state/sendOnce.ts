import { makeSendOnce } from "@t3tools/client-runtime/state/send-once";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import {
  CommandId,
  type EnvironmentId,
  MessageId,
  type ScheduledTaskId,
  type ScheduledTaskRunNowInput,
} from "@t3tools/contracts";
import { useRef, useState } from "react";

import { uuidv4 } from "../lib/uuid";

/** For messages sent outside the outbox: pressed again after a lost answer, it is the same one. */
export const sendOnce = makeSendOnce(uuidv4);

/** `sendOnce` for what can be wanted once more later in the day, in the same words. */
export const sendOnceWithinMinutes = makeSendOnce(uuidv4, undefined, 10 * 60_000);

const SAME_RUN_MS = 10 * 60_000;
/**
 * "Run now" on a schedule. Pressed again right after a lost answer it is the same run; later in
 * the day the schedule is wanted once more.
 */
export const runScheduleOnce = <R extends AtomCommandResult<unknown, unknown>>(
  environmentId: EnvironmentId,
  taskId: ScheduledTaskId,
  run: (input: ScheduledTaskRunNowInput) => Promise<R>,
) =>
  sendOnce(["run now", environmentId, taskId, Math.floor(Date.now() / SAME_RUN_MS)], (id) =>
    run({ id: taskId, commandId: CommandId.make(id) }),
  );

/** The ids of a message sent through `sendOnce`: sending it again is the same message. */
export const sentMessageIds = (id: string) => ({
  commandId: CommandId.make(id),
  messageId: MessageId.make(id),
});

/**
 * `sendOnce` for a text field. Send pressed again after a lost connection is the same message;
 * call `edited` on every change, so words typed anew are a new one even when they read the same.
 */
export function useSendOnce() {
  const [send] = useState(() => makeSendOnce(uuidv4));
  const edits = useRef(0);
  const sendOnce: typeof send = (words, attempt) => send([edits.current, ...words], attempt);
  const edited = () => {
    edits.current++;
  };
  return { sendOnce, edited };
}
