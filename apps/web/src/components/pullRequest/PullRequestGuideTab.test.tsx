import { EnvironmentId, ProjectId, type PullRequestRef } from "@t3tools/contracts";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const { stored } = vi.hoisted(() => ({
  stored: { currentHeadSha: "written-at", diff: null as unknown, second: null as unknown },
}));
vi.mock("./guide/useReviewGuideWriter", () => ({
  useReviewGuideWriter: () => ({
    query: { isPending: false, error: null },
    data: {
      guide: {
        headSha: "written-at",
        stops: [{ title: "One", excerpts: [{ path: "a.ts" }], files: [] }],
      },
      currentHeadSha: stored.currentHeadSha,
      run: null,
    },
    running: false,
    canWrite: false,
    write: vi.fn(),
  }),
}));
vi.mock("~/state/query", () => ({
  useEnvironmentQuery: (cursor: string | null) => ({
    data: cursor === null ? null : cursor === "2" ? stored.second : stored.diff,
    error: null,
    refresh: vi.fn(),
  }),
}));
vi.mock("~/state/pullRequests", () => ({
  pullRequestEnvironment: {
    diff: ({ input }: { input: { cursor?: string } }) => input.cursor ?? "1",
  },
}));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("@t3tools/client-runtime/review-guide-tour", async (original) => ({
  ...(await original<object>()),
  stopFilePaths: () => ["a.ts"],
}));
vi.mock("./guide/GuideRail", () => ({ GuideRail: () => null }));
vi.mock("./guide/GuideStop", () => ({ GuideStop: () => null }));

import { GuideStop } from "./guide/GuideStop";
import { PullRequestGuideTab } from "./PullRequestGuideTab";
import { pullRequestReviewKey, usePullRequestReviewStore } from "./pullRequestReviewStore";

const reference: PullRequestRef = {
  projectId: ProjectId.make("project"),
  repository: "owner/repo",
  number: 1,
};
const tab = () => (
  <PullRequestGuideTab
    environmentId={EnvironmentId.make("computer")}
    reference={reference}
    title={null}
    workspaceRoot={undefined}
    active={false}
    canComment
    onAskAboutLines={null}
    onAskAboutStop={null}
    onFinishReview={null}
    onOpenFile={() => {}}
  />
);

let renderer: ReactTestRenderer | undefined;
beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  usePullRequestReviewStore.setState({ drafts: {}, summaries: {} });
  vi.unstubAllGlobals();
});

const commentedAt = () => {
  act(() =>
    renderer!.root.findByType(GuideStop).props.commenting!.onComment({
      path: "a.ts",
      oldPath: null,
      position: { kind: "added", newLine: 1 },
      body: "Why?",
    }),
  );
  return usePullRequestReviewStore.getState().drafts[pullRequestReviewKey(reference)]!.at(-1)!
    .headSha;
};

it("finds an excerpt moved to the first page by a push while reading the next page", () => {
  const page = (path: string, nextCursor: string | null) => ({
    patch: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+new\n`,
    truncated: false,
    nextCursor,
  });
  stored.currentHeadSha = "written-at";
  stored.diff = page("before.ts", "2");
  stored.second = null;
  act(() => {
    renderer = create(tab());
  });
  const stop = () => renderer!.root.findByType(GuideStop).props;
  expect(stop().diffLoading).toBe(true);
  stored.currentHeadSha = "pushed";
  stored.diff = page("a.ts", "2");
  stored.second = page("later.ts", null);
  act(() => renderer!.update(tab()));
  expect([...stop().files.keys()]).toEqual(["a.ts"]);
  expect(commentedAt()).toBe("pushed");
});

it("stamps a comment with the commit its lines were read at", () => {
  const open = (currentHeadSha: string) => {
    stored.currentHeadSha = currentHeadSha;
    stored.diff = { patch: "", truncated: false, nextCursor: null };
    act(() => renderer?.unmount());
    act(() => {
      renderer = create(tab());
    });
  };
  open("written-at");
  expect(commentedAt()).toBe("written-at");
  // Pushed while the guide is open: the lines on screen are still the ones read before.
  stored.currentHeadSha = "pushed";
  act(() => renderer!.update(tab()));
  expect(commentedAt()).toBe("written-at");
  // Opened after the push: the diff is the new one, whatever the guide was written about.
  open("pushed");
  expect(commentedAt()).toBe("pushed");
});
