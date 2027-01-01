import {
  CommandId,
  MessageId,
  type OrchestrationV2ThreadProjection,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Hex from "effect/encoding/Hex";

/**
 * A subagent's plain message to its idle parent. Waking the parent for each
 * progress update made it a relay (one thread ran 189 turns for 149 updates),
 * so the message waits and goes in with the parent's next turn, which a
 * finished task, a question or the user's message starts anyway. If none
 * starts within {@link HELD_PARENT_MESSAGE_MAX_WAIT}, everything held wakes
 * the parent as one message unless it is waiting for a usage reset. In that
 * case, progress stays batched for the next running turn.
 */
export const HeldParentMessage = Schema.Struct({
  projectId: ProjectId,
  senderThreadId: ThreadId,
  senderTitle: Schema.String,
  messageId: MessageId,
  commandId: CommandId,
  text: Schema.String,
  /** Identifies the original words even after clipping, batching or forwarding to a new lead. */
  receipt: Schema.optionalKey(
    Schema.Struct({
      namespace: Schema.String,
      targetId: ThreadId,
      textDigest: Schema.String,
    }),
  ),
  leftOut: Schema.optionalKey(
    Schema.Struct({
      count: Schema.Number,
      threadIds: Schema.Array(ThreadId),
    }),
  ),
});
export type HeldParentMessage = typeof HeldParentMessage.Type;

type LeftOutUpdates = NonNullable<HeldParentMessage["leftOut"]>;

/**
 * How long held updates wait for the parent's next turn before waking it. Long
 * enough to batch a burst of progress notes into one turn, short enough that an
 * update the parent should act on doesn't sit for minutes.
 */
export const HELD_PARENT_MESSAGE_MAX_WAIT = Duration.minutes(2);

/** Maximum number of updates in one delivery to a parent. */
export const MAX_HELD_PER_PARENT = 50;
/** Includes sender labels and batch framing, not just message bodies. */
export const MAX_HELD_TEXT = 16_000;
export const clipsHeldText = (text: string) => text.length > MAX_HELD_TEXT / 2;
const encodeBatchIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const mergeLeftOut = (
  parts: ReadonlyArray<LeftOutUpdates | undefined>,
): LeftOutUpdates | undefined => {
  const some = parts.filter((part) => part !== undefined);
  if (some.length === 0) return undefined;
  return {
    count: some.reduce((sum, part) => sum + part.count, 0),
    threadIds: [...new Set(some.flatMap((part) => part.threadIds))],
  };
};
/** Names a few chats at most: the note counts against the same room as the updates. */
const leftOutNote = ({ count, threadIds }: LeftOutUpdates, noun = "") => {
  const chats = threadIds.slice(0, 4).join(", ") + (threadIds.length > 4 ? " and others" : "");
  return count === 1
    ? `The first${noun} is left out; read it in ${chats}.`
    : `The first ${count}${noun === "" ? "" : `${noun}s`} are left out; read them in ${chats}.`;
};
const messageSize = (message: HeldParentMessage) =>
  message.text.length + message.senderTitle.length + message.senderThreadId.length + 64;

/** A running turn that can take a message mid-turn. */
export function hasSteerableTurn(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "providerTurns">,
): boolean {
  return projection.runs.some(
    (run) =>
      run.status === "running" &&
      run.activeAttemptId !== null &&
      projection.providerTurns.some(
        (turn) => turn.runAttemptId === run.activeAttemptId && turn.status === "running",
      ),
  );
}

/**
 * Whether `t3_thread_send` holds a message instead of waking its target at
 * once: an `auto` message from a subagent to its own parent while the parent
 * has no turn to steer it into. Any explicit mode still wakes the parent.
 */
export function shouldHoldForParent(input: {
  readonly attachmentPaths?: ReadonlyArray<string> | undefined;
  readonly mode: "auto" | "queue" | "steer" | "restart" | undefined;
  readonly caller: Pick<OrchestrationV2ThreadProjection, "thread"> | undefined;
  readonly target: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "providerTurns">;
}): boolean {
  // File deliveries must copy the attachments immediately.
  if (
    (input.mode ?? "auto") !== "auto" ||
    input.caller === undefined ||
    input.attachmentPaths?.length
  )
    return false;
  const lineage = input.caller.thread.lineage;
  return (
    lineage.relationshipToParent === "subagent" &&
    lineage.parentEnvironmentId === undefined &&
    lineage.parentThreadId === input.target.thread.id &&
    !hasSteerableTurn(input.target)
  );
}

/**
 * Adds a message, ignoring a retry of one already held. Past the cap the oldest go, and the one
 * that then comes first says so.
 */
export function addHeldMessage(
  held: ReadonlyArray<HeldParentMessage>,
  message: HeldParentMessage,
): ReadonlyArray<HeldParentMessage> {
  if (held.some((candidate) => candidate.messageId === message.messageId)) return held;
  const omitted = `[Earlier text omitted; read thread ${message.senderThreadId}.]\n`;
  const text = clipsHeldText(message.text)
    ? omitted + message.text.slice(-(MAX_HELD_TEXT / 2 - omitted.length))
    : message.text;
  const next: Array<HeldParentMessage> = [
    ...held,
    { ...message, senderTitle: message.senderTitle.slice(0, 120), text },
  ];
  const size = () => {
    const leftOut = mergeLeftOut(next.map((item) => item.leftOut));
    return next.reduce(
      (sum, item) => sum + messageSize(item),
      128 + (leftOut === undefined ? 0 : leftOutNote(leftOut).length),
    );
  };
  while (next.length > 1 && (next.length > MAX_HELD_PER_PARENT || size() > MAX_HELD_TEXT)) {
    const gone = next.shift()!;
    const leftOut = mergeLeftOut([
      gone.leftOut,
      { count: 1, threadIds: [gone.senderThreadId] },
      next[0]!.leftOut,
    ])!;
    next[0] = { ...next[0]!, leftOut };
  }
  return next;
}

/** Split a burst at the existing text and count limits without evicting an accepted note. */
export function heldBatches(messages: ReadonlyArray<HeldParentMessage>) {
  const batches: Array<ReadonlyArray<HeldParentMessage>> = [];
  let batch: ReadonlyArray<HeldParentMessage> = [];
  for (const message of messages) {
    const next = addHeldMessage(batch, message);
    if (next.length <= batch.length) {
      batches.push(batch);
      batch = [message];
    } else batch = next;
  }
  if (batch.length) batches.push(batch);
  return batches;
}

/** Everything held goes in as one message, so a wake takes one delivery rather than one per update. */
export const combineHeldMessages = Effect.fnUntraced(function* (
  parentThreadId: ThreadId,
  held: ReadonlyArray<HeldParentMessage>,
) {
  const first = held[0];
  if (first === undefined) return null;
  const leftOut = mergeLeftOut(held.map((message) => message.leftOut));
  if (held.length === 1) {
    return {
      projectId: first.projectId,
      senderThreadId: first.senderThreadId,
      messageId: first.messageId,
      commandId: first.commandId,
      text:
        leftOut === undefined ? first.text : `${leftOutNote(leftOut, " update")}\n\n${first.text}`,
    };
  }
  const senders = new Set(held.map((message) => message.senderThreadId));
  const crypto = yield* Crypto.Crypto;
  const key = Hex.encode(
    yield* crypto.digest(
      "SHA-256",
      new TextEncoder().encode(
        encodeBatchIds([parentThreadId, ...held.map((message) => message.messageId)]),
      ),
    ),
  );
  return {
    projectId: first.projectId,
    ...(senders.size === 1 ? { senderThreadId: first.senderThreadId } : {}),
    messageId: MessageId.make(`message:held-subagent-updates:${key}`),
    commandId: CommandId.make(`server:held-subagent-updates:${key}`),
    text: [
      leftOut === undefined
        ? `Your subagents sent ${held.length} updates while you were idle:`
        : `Your subagents sent ${held.length + leftOut.count} updates while you were idle. ${leftOutNote(leftOut)}`,
      ...held.map(
        (message) =>
          `From "${message.senderTitle}" (thread ${message.senderThreadId}):\n${message.text}`,
      ),
    ].join("\n\n"),
  };
});
