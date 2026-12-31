import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { playCallDay } from "./testkit/worstMoments.ts";

// Seeds 3340664 and 3340677. The start and end disagree on whether the command has a handle.
it.live.each([
  ["serial", "first-end-omitted"],
  ["overlap", "first-late"],
] as const)("a late start and replayed result keep one command row (%s, %s)", ([order, handle]) =>
  Effect.map(playCallDay(order, handle, true, false, true), (problems) =>
    assert.deepEqual(problems, []),
  ),
);
