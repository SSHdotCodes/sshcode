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
  // A steer that came back, or a message moved up, stands ahead of older ones. What it holds up
  // keeps the turn its own request time gave it.
  const waitingSince = new Map<OrchestrationV2Run["id"], number>();
  for (const { runs } of lanes) {
    let oldest = Infinity;
    for (const run of runs.toReversed()) {
      oldest = Math.min(oldest, DateTime.toEpochMillis(run.requestedAt));
      waitingSince.set(run.id, oldest);
    }
  }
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
        (next === undefined || waitingSince.get(run.id)! < waitingSince.get(next.run.id)!)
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

// Queue positions are sort keys. Leave space between sends for manual moves and
// for steers (turn items use a block of a million ordinals per run).
export const queueSlot = (runOrdinal: number) => runOrdinal * 2_000_000;

export const directSteerSlot = (afterRunOrdinal: number, itemOrdinal: number) =>
  queueSlot(afterRunOrdinal) + 1_000_000 + (itemOrdinal % 1_000_000);

/** Leave the gaps occupied by promotions intact. Older queues can still have adjacent keys. */
export function movedQueueSlots(runs: readonly OrchestrationV2Run[], moving: OrchestrationV2Run) {
  const index = runs.indexOf(moving);
  const next = runs[index + 1];
  let previous = 0;
  return runs.map((run) => {
    const target = run !== moving ? queuePosition(run) : next ? queuePosition(next) - 1 : 0;
    previous = Math.max(previous + 1, target);
    return previous;
  });
}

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
