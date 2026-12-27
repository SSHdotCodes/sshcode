import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { playCompactDay } from "./testkit/worstMoments.ts";

it.live.each(["Codex", "OpenCode 1", "OpenCode 2"])(
  "%s queues messages until the manual compaction finishes",
  (program) =>
    Effect.map(playCompactDay(program, ["auto", "queue", "steer"]), (problems) =>
      assert.deepEqual(problems, []),
    ),
);
