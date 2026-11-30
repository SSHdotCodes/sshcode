import { assert, it } from "@effect/vitest";
import { RunId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { makeNeedsYouTracker, NEEDS_YOU_TRACKER_LIMIT } from "./NeedsYouTracker.ts";

const at = DateTime.makeUnsafe("2026-11-28T12:00:00.000Z");

it("keeps the newest entries up to its limit and one stopped run per chat", () => {
  const tracker = makeNeedsYouTracker();
  for (let index = 0; index < NEEDS_YOU_TRACKER_LIMIT + 10; index++) {
    tracker.recordStoppedRun({
      threadId: ThreadId.make(`thread-${index}`),
      runId: RunId.make(`run-${index}`),
      reason: "limit",
      at,
    });
    tracker.recordDiedMonitor({
      threadId: ThreadId.make("thread-0"),
      monitorId: `monitor-${index}`,
      description: "CI",
      at,
    });
  }
  assert.strictEqual(tracker.stoppedRuns().length, NEEDS_YOU_TRACKER_LIMIT);
  assert.strictEqual(tracker.stoppedRuns()[0]?.threadId, "thread-10");
  assert.strictEqual(tracker.diedMonitors().length, NEEDS_YOU_TRACKER_LIMIT);
  assert.strictEqual(
    tracker.diedMonitors().at(-1)?.monitorId,
    `monitor-${NEEDS_YOU_TRACKER_LIMIT + 9}`,
  );

  // A later cut of the same chat replaces its entry and counts as newest.
  tracker.recordStoppedRun({
    threadId: ThreadId.make("thread-10"),
    runId: RunId.make("run-again"),
    reason: "setting",
    at,
  });
  assert.strictEqual(tracker.stoppedRuns().length, NEEDS_YOU_TRACKER_LIMIT);
  assert.strictEqual(tracker.stoppedRuns().at(-1)?.runId, "run-again");

  tracker.forgetStoppedRun(ThreadId.make("thread-10"));
  tracker.forgetDiedMonitor(`monitor-${NEEDS_YOU_TRACKER_LIMIT + 9}`);
  assert.strictEqual(tracker.stoppedRuns().length, NEEDS_YOU_TRACKER_LIMIT - 1);
  assert.strictEqual(tracker.diedMonitors().length, NEEDS_YOU_TRACKER_LIMIT - 1);
});
