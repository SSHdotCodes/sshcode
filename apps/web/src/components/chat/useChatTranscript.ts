import type { EnvironmentThread } from "@t3tools/client-runtime/state/shell";
import type { OrchestrationV2ThreadProjection, ScopedThreadRef } from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { useMemo } from "react";
import { threadHasMedia } from "@t3tools/client-runtime/thread-media";
import { shallow } from "zustand/shallow";

import { createKeeper } from "../../lib/keepValue";
import { useThreadProjection, useThreadVisibleTurnItems } from "../../state/entities";
import { environmentThreadDetails } from "../../state/threads";
import { isStreamingTurnItemTextUpdate } from "../../session-logic";

type Rows = OrchestrationV2ThreadProjection["visibleTurnItems"];

function sameBeforeLast<T>(before: readonly T[], after: readonly T[]) {
  if (before.length !== after.length) return false;
  for (let i = before.length - 2; i >= 0; i--) {
    if (before[i] !== after[i]) return false;
  }
  return true;
}

/** The timeline reads the live text. Its first row, a cut notice, or any change of
 * status, identity, attachment or other metadata still goes through the chat. */
function onlyReplyText(before: Rows, after: Rows) {
  if (before === after) return true;
  const previous = before.at(-1);
  const next = after.at(-1);
  return (
    previous?.item.type === "assistant_message" &&
    next?.item.type === "assistant_message" &&
    previous.item.cutText === undefined &&
    isStreamingTurnItemTextUpdate(previous, next) &&
    sameBeforeLast(before, after)
  );
}

function sameMessages(
  before: OrchestrationV2ThreadProjection["messages"],
  after: OrchestrationV2ThreadProjection["messages"],
) {
  if (before === after) return true;
  const previous = before.at(-1);
  const next = after.at(-1);
  if (
    previous?.role !== "assistant" ||
    !previous.streaming ||
    !previous.text ||
    next?.role !== "assistant" ||
    !next.streaming ||
    !next.text ||
    !sameBeforeLast(before, after)
  )
    return false;
  const { text: _text, updatedAt: _time, ...from } = previous;
  const { text: _nextText, updatedAt: _nextTime, ...to } = next;
  return Equal.equals(from, to);
}

/** A streamed reply reaches both the messages and the turn items. A batch can
 * also change a queue, a request or a different row. Pass those through intact. */
function onlyReplyChanged(before: EnvironmentThread | null, after: EnvironmentThread | null) {
  if (before === after) return true;
  if (!before || !after || before.environmentId !== after.environmentId) return false;
  const { messages, turnItems, visibleTurnItems, updatedAt: _time, ...other } = before.projection;
  const {
    messages: nextMessages,
    turnItems: nextItems,
    visibleTurnItems: nextRows,
    updatedAt: _nextTime,
    ...rest
  } = after.projection;
  return (
    (messages !== nextMessages || visibleTurnItems !== nextRows) &&
    shallow(other, rest) &&
    sameMessages(messages, nextMessages) &&
    onlyReplyText(visibleTurnItems, nextRows) &&
    (turnItems === nextItems ||
      (turnItems.at(-1) === visibleTurnItems.at(-1)?.item &&
        nextItems.at(-1) === nextRows.at(-1)?.item &&
        sameBeforeLast(turnItems, nextItems)))
  );
}

/** Search and an open gallery need each new word. Otherwise the timeline
 * follows the reply and the rest of the view follows changes to the chat. */
export function useChatTranscript(ref: ScopedThreadRef | null, readLiveText: boolean) {
  const keepThread = useMemo(
    () => (readLiveText ? undefined : createKeeper(onlyReplyChanged)),
    [readLiveText],
  );
  const keepRows = useMemo(
    () => (readLiveText ? undefined : createKeeper(onlyReplyText)),
    [readLiveText],
  );
  const thread = useThreadProjection(ref, keepThread);
  const rows = useThreadVisibleTurnItems(ref, keepRows);
  return { serverProjection: thread?.projection ?? null, serverVisibleTurnItems: rows };
}

const noThread = Atom.make(null);

/** A streamed image can make the gallery available before the reply finishes.
 * Select in React so a hidden pane holding the atom doesn't keep scanning Markdown. */
export function useChatHasMedia(ref: ScopedThreadRef | null, workspaceRoot: string | undefined) {
  return useAtomValue(
    ref ? environmentThreadDetails.threadAtom(ref) : noThread,
    (thread) => thread !== null && threadHasMedia(thread.projection, { workspaceRoot }),
  );
}
