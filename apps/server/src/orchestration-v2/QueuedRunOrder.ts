import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

// Stored queue positions only order runs within one of these lanes; nothing keeps them comparable
// across lanes, so each lane is ordered by itself.
const LANES = ["completion", "notification", "message"] as const;

function queueLane(
  message: Pick<OrchestrationV2ConversationMessage, "delegatedCompletion" | "notification">,
): (typeof LANES)[number] {
  if (message.delegatedCompletion !== undefined) return "completion";
  return message.notification === undefined ? "message" : "notification";
}

/** A delegated completion or wake notification: delivered in request order, never moved by hand. */
export function isAutomaticCompletionRun(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  run: OrchestrationV2Run,
): boolean {
  return projection.messages.some(
    (message) => message.id === run.userMessageId && queueLane(message) !== "message",
  );
}

export function queuedRunsInDeliveryOrder(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
): ReadonlyArray<OrchestrationV2Run> {
  const laneByMessageId = new Map(
    projection.messages.map((message) => [message.id, queueLane(message)]),
  );
  const queued = projection.runs
    .filter((run) => run.status === "queued")
    .toSorted(
      (left, right) => queuePosition(left) - queuePosition(right) || left.ordinal - right.ordinal,
    );
  const ordered = queued.filter((run) => run.sendNext === true);
  const lanes = LANES.map((lane) => ({
    runs: queued.filter(
      (run) =>
        run.sendNext !== true && (laneByMessageId.get(run.userMessageId) ?? "message") === lane,
    ),
    index: 0,
  }));
  // Each lane keeps its queue order and the lanes interleave by request time, so no kind can
  // hold another back while more of it keeps arriving.
  for (;;) {
    let next:
      | { readonly lane: (typeof lanes)[number]; readonly run: OrchestrationV2Run }
      | undefined;
    for (const lane of lanes) {
      const run = lane.runs[lane.index];
      if (
        run !== undefined &&
        (next === undefined ||
          DateTime.toEpochMillis(run.requestedAt) < DateTime.toEpochMillis(next.run.requestedAt))
      ) {
        next = { lane, run };
      }
    }
    if (next === undefined) return ordered;
    ordered.push(next.run);
    next.lane.index += 1;
  }
}

const queuePosition = (run: OrchestrationV2Run) => run.queuePosition ?? run.ordinal;

/** A new send at the tail has all existing entries ahead, whatever their kind.
 * Look up queued messages only on a replay, a concurrent reorder or a clock change. */
export function needsQueuedMessagesForNotice(
  runs: ReadonlyArray<OrchestrationV2Run>,
  run: OrchestrationV2Run,
) {
  return runs.some(
    (other) =>
      other.status === "queued" &&
      other.id !== run.id &&
      (queuePosition(other) >= queuePosition(run) ||
        DateTime.isGreaterThan(other.requestedAt, run.requestedAt)),
  );
}

export function queuedSendNotice(
  runs: ReadonlyArray<OrchestrationV2Run>,
  run: OrchestrationV2Run,
  now: DateTime.Utc,
  messages: OrchestrationV2ThreadProjection["messages"],
) {
  const queue = queuedRunsInDeliveryOrder({ runs, messages });
  const ahead = queue.slice(
    0,
    queue.findIndex((item) => item.id === run.id),
  );
  const active = runs.some((item) =>
    ["preparing", "starting", "running", "waiting"].includes(item.status),
  );
  const oldest = ahead.reduce(
    (time, item) => Math.min(time, DateTime.toEpochMillis(item.requestedAt)),
    DateTime.toEpochMillis(now),
  );
  const seconds = Math.floor((DateTime.toEpochMillis(now) - oldest) / 1000);
  const age = seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m`;
  return `${active ? "1 active, " : ""}${ahead.length} queued ahead${ahead.length ? ` (oldest ${age})` : ""}.${queue.some((item) => item.queueHeld) ? " Queue held." : ""}`;
}
