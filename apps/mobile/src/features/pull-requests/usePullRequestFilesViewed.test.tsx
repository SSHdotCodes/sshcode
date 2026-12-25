// @vitest-environment jsdom
import {
  EnvironmentId,
  PullRequestOperationError,
  type PullRequestDetail,
  type PullRequestFilesViewedResult,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const h = vi.hoisted(() => ({ write: vi.fn(), marks: { files: [], truncated: false } as object }));
vi.mock("@effect/atom-react", () => ({ useAtomRefresh: () => vi.fn(), useAtomValue: () => true }));
vi.mock("../../state/pull-requests", () => ({
  composerPullRequests: { filesViewed: () => null, setFilesViewed: { permissionAtom: () => null } },
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({ data: h.marks, error: null, isPending: false }),
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => h.write }));
vi.mock("./usePullRequestConnected", () => ({ usePullRequestConnected: () => true }));
vi.mock("./usePullRequestDiff", () => ({
  pullRequestTarget: () => ({ environmentId: "mac", input: { repository: "o/r", number: 1 } }),
}));

import { usePullRequestFilesViewed } from "./usePullRequestFilesViewed";

const params = { environmentId: EnvironmentId.make("mac"), repository: "o/r", number: 1 };
const onOutdated = vi.fn();
let shownHead: string;
let viewed: ReturnType<typeof usePullRequestFilesViewed>;
let root: Root;

function Screen() {
  // The page has read of a newer commit than the one whose lines are on screen.
  const pr = { headSha: "head-2", capabilities: { viewedFiles: "host" } };
  viewed = usePullRequestFilesViewed(params, pr as unknown as PullRequestDetail, {
    headSha: shownHead,
    onOutdated,
  });
  return null;
}

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  h.marks = { files: [], truncated: false } satisfies PullRequestFilesViewedResult;
  h.write.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  onOutdated.mockReset();
  shownHead = "head-1";
  root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Screen />));
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

it("ticks a file at the commit on screen, not at the newest one", async () => {
  await act(async () => viewed.toggle("a.ts"));

  expect(h.write).toHaveBeenCalledExactlyOnceWith({
    environmentId: "mac",
    input: {
      repository: "o/r",
      number: 1,
      files: [{ path: "a.ts", viewed: true }],
      expectedHeadSha: "head-1",
    },
  });
  expect(viewed.isViewed("a.ts")).toBe(true);
  expect(onOutdated).not.toHaveBeenCalled();
});

it("takes a refused tick back, says why and looks for the new commits", async () => {
  const detail = "New commits were pushed after the ones you saw. Look at them, then try again.";
  h.write.mockResolvedValue(
    AsyncResult.fail(
      new PullRequestOperationError({ operation: "setFilesViewed", reason: "changed", detail }),
    ),
  );
  await act(async () => viewed.toggle("a.ts"));

  expect(viewed.isViewed("a.ts")).toBe(false);
  expect(viewed.error).toBe(detail);
  expect(onOutdated).toHaveBeenCalledOnce();
});
