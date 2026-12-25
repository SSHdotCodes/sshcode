import { expect, it } from "vite-plus/test";

import { guideProgressKey, useGuideRunStore } from "./guideRunStore";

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
