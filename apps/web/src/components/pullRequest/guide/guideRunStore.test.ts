import { EnvironmentId, type PullRequestReviewGuideResult } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { guideProgressKey, guideRunEnd, useGuideRunStore } from "./guideRunStore";

it("starts a guide written again for the same commit at its first stop", () => {
  const first = guideProgressKey("run", {
    headSha: "abc",
    generatedAt: "2026-12-25T01:00:00.000Z",
  });
  const again = guideProgressKey("run", {
    headSha: "abc",
    generatedAt: "2026-12-25T02:00:00.000Z",
  });
  useGuideRunStore.getState().setProgress(first, () => ({ position: 2, seen: new Set([0, 1]) }));

  const { progress } = useGuideRunStore.getState();
  expect(progress[first]?.position).toBe(2);
  expect(progress[again]).toBeUndefined();
});

it("tells whoever waits for a guide how its run ended, also when a restart dropped it", () => {
  const watch = {
    environmentId: EnvironmentId.make("mac"),
    reference: { repository: "acme/site", number: 7 },
    title: null,
    previousGuideAt: "2026-12-25T01:00:00.000Z",
    previousFailedAt: "2026-12-25T00:00:00.000Z",
    since: 1_000,
  };
  const guide = (generatedAt: string) =>
    ({ generatedAt }) as NonNullable<PullRequestReviewGuideResult["guide"]>;
  const old = guide(watch.previousGuideAt);
  const failed = (failedAt: string) =>
    ({ _tag: "Failed", headSha: "abc", failedAt, detail: "No model." }) as const;
  const running = {
    _tag: "Running",
    headSha: "abc",
    startedAt: "2026-12-25T02:00:00.000Z",
  } as const;
  const end = (
    data: Parameters<typeof guideRunEnd>[0],
    sawRunning: boolean,
    now = watch.since + 1_000,
  ) => guideRunEnd(data, watch, sawRunning, now)?.kind ?? null;

  expect(end({ guide: old, run: running }, true)).toBeNull();
  expect(end({ guide: guide("2026-12-25T02:05:00.000Z"), run: null }, true)).toBe("ready");
  expect(end({ guide: old, run: failed("2026-12-25T02:05:00.000Z") }, false)).toBe("failed");
  expect(end({ guide: old, run: null }, true)).toBe("dropped");
  // What was on record before this run is not its end.
  expect(end({ guide: old, run: failed(watch.previousFailedAt) }, false)).toBeNull();
  expect(end({ guide: null, run: null }, false, watch.since + 61_000)).toBe("unseen");
});
