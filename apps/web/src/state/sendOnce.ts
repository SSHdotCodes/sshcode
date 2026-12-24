import { makeSendOnce } from "@t3tools/client-runtime/state/send-once";
import { CommandId, MessageId } from "@t3tools/contracts";
import { useRef, useState } from "react";

import { randomUUID } from "~/lib/utils";

export const sendOnce = makeSendOnce(randomUUID);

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
  const [send] = useState(() => makeSendOnce(randomUUID));
  const edits = useRef(0);
  const sendOnce: typeof send = (words, attempt) => send([edits.current, ...words], attempt);
  const edited = () => {
    edits.current++;
  };
  return { sendOnce, edited };
}
