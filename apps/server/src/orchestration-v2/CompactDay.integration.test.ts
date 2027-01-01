import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { playCompactDay, playRestartDay } from "./testkit/worstMoments.ts";

it.live.each(["Codex", "OpenCode 1", "OpenCode 2", "Claude", "Kimi", "Pi"])(
  "%s queues messages until the manual compaction finishes",
  (program) =>
    Effect.map(playCompactDay(program, ["auto", "queue", "steer"]), (problems) =>
      assert.deepEqual(problems, []),
    ),
);

it.live("delivers a queue, steer and subagent report once after two restarts (seed 60005)", () =>
  Effect.map(playRestartDay("OpenCode 1", false, true), (problems) =>
    assert.deepEqual(problems, []),
  ),
);

// Seed 60030. The lead was already at its gate when the worker's first
// reply arrived. A missed file event used to leave it there indefinitely.
it.live("a Codex lead reaches compaction as soon as its worker has started", () =>
  Effect.map(playRestartDay("Codex", true, true), (problems) => assert.deepEqual(problems, [])),
);
