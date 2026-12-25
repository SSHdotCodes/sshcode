import { assert, describe, expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as GitLabCli from "./GitLabCli.ts";
import * as GitLabPullRequestCli from "./GitLabPullRequestCli.ts";
import { gitLabViewerPermissions, make } from "./GitLabPullRequestProvider.ts";

describe("gitLabViewerPermissions", () => {
  it("offers everything to a viewer GitLab says can merge", () => {
    expect(gitLabViewerPermissions({ viewerCanMerge: true })).toEqual({
      // Arming a merge for later and taking the arming back answer to the same `can_merge`.
      actions: [
        "merge",
        "ready",
        "draft",
        "close",
        "reopen",
        "update-branch",
        "enable-auto-merge",
        "disable-auto-merge",
      ],
      comment: true,
      resolve: true,
      verdicts: ["comment", "approve"],
      // GitLab says nothing about who may set a reviewer, and an unreported permission is granted.
      requestReviewers: true,
      // Rebase and nothing else: GitLab cannot merge a target branch into a source branch, so
      // offering the choice would be offering something no request could carry out.
      updateMethods: ["rebase"],
    });
  });

  it("keeps merge, now and later, from a viewer GitLab says cannot", () => {
    // `user.can_merge` already accounts for the role, the approval rules and a protected target
    // branch, so it is the one answer here that does not have to be inferred.
    expect(gitLabViewerPermissions({ viewerCanMerge: false })).toEqual({
      actions: ["ready", "draft", "close", "reopen"],
      comment: true,
      resolve: true,
      verdicts: ["comment", "approve"],
      requestReviewers: true,
    });
  });

  it("names no way of updating a branch it will not let this viewer update", () => {
    // The action and the strategy behind it go together: a button offered with nothing to press
    // it with, or a strategy left standing next to a withheld button, is a half-refusal.
    expect(gitLabViewerPermissions({ viewerCanMerge: false }).updateMethods).toBeUndefined();
  });

  it("treats an author with read access as any other reader, which is all GitLab says", () => {
    // Its REST API names no relationship between the viewer and the merge request beyond
    // `can_merge`, so the four an author keeps stay offered to everyone rather than being taken
    // from the one person entitled to them.
    expect(gitLabViewerPermissions({ viewerCanMerge: false }).actions).toEqual([
      "ready",
      "draft",
      "close",
      "reopen",
    ]);
  });
});

describe("getChangeRequest base freshness", () => {
  const detail = {
    number: 7,
    title: "Merge request 7",
    url: "https://gitlab.com/acme/web/-/merge_requests/7",
    author: null,
    headBranch: "feat/page",
    baseBranch: "main",
    state: "open" as const,
    isDraft: false,
    mergeability: "mergeable" as const,
    additions: 0,
    deletions: 0,
    createdAt: "2026-07-01T00:00:00Z",
    updatedAt: "2026-07-02T00:00:00Z",
    reviewRequestLogins: [],
    labels: [],
    body: "",
    changedFiles: 1,
    mergedAt: null,
    closedAt: null,
    reviewers: [],
    checks: [],
    viewerCanMerge: true,
    reviewerIds: [],
  };

  it.effect("reads checks without fetching project settings", () =>
    Effect.gen(function* () {
      const provider = yield* make.pipe(
        Effect.provide(
          Layer.mock(GitLabPullRequestCli.GitLabPullRequestCli)({
            getMergeRequestDetail: () => Effect.succeed(detail),
          }),
        ),
      );
      const read = provider.getChangeRequestChecks;
      if (read === undefined) return yield* Effect.die("checks read missing");
      expect(
        yield* read({ cwd: "/w", repository: "group/subgroup/web", host: "gitlab.com", number: 7 }),
      ).toEqual({ state: "open", checks: [] });
    }),
  );

  it.effect("posts nothing of an approval written on an older commit", () =>
    Effect.gen(function* () {
      const posted: Array<string | undefined> = [];
      const provider = yield* make.pipe(
        Effect.provide(
          Layer.mock(GitLabPullRequestCli.GitLabPullRequestCli)({
            getMergeRequestDetail: () => Effect.succeed({ ...detail, headSha: "new" }),
            submitReview: ({ headSha }) => Effect.sync(() => void posted.push(headSha)),
          }),
        ),
      );
      const review = {
        cwd: "/w",
        repository: "acme/web",
        host: "gitlab.com",
        number: 7,
        verdict: "approve",
        body: "Looks right.",
        comments: [],
      } as const;

      const error = yield* Effect.flip(provider.submitReview({ ...review, headSha: "old" }));
      expect(error.detail).toContain("New commits were pushed");
      // GitLab takes line numbers for the newest commit only, so these would land elsewhere.
      const onLines = yield* Effect.flip(
        provider.submitReview({
          ...review,
          verdict: "comment",
          comments: [{ path: "a.ts", position: { kind: "added", newLine: 4 }, body: "nit" }],
          headSha: "old",
        }),
      );
      expect(onLines.detail).toContain("New commits were pushed");
      expect(posted).toEqual([]);

      yield* provider.submitReview({ ...review, headSha: "new" });
      expect(posted).toEqual(["new"]);
    }),
  );

  it.effect("does not rebase and merge a commit pushed after the one the reader saw", () =>
    Effect.gen(function* () {
      const merged: Array<string | undefined> = [];
      const provider = yield* make.pipe(
        Effect.provide(
          Layer.mock(GitLabPullRequestCli.GitLabPullRequestCli)({
            getMergeRequestDetail: () => Effect.succeed({ ...detail, headSha: "new" }),
            runMergeRequestAction: ({ expectedHeadSha }) =>
              Effect.sync(() => void merged.push(expectedHeadSha)),
          }),
        ),
      );
      const merge = {
        cwd: "/w",
        repository: "acme/web",
        host: "gitlab.com",
        number: 7,
        action: "merge",
        mergeMethod: "rebase",
      } as const;

      const error = yield* Effect.flip(provider.runAction({ ...merge, expectedHeadSha: "old" }));
      expect(error.detail).toContain("New commits were pushed");
      expect(merged).toEqual([]);

      yield* provider.runAction({ ...merge, expectedHeadSha: "new" });
      expect(merged).toHaveLength(1);
    }),
  );

  const readWith = (divergence: { readonly divergedCommits?: number }) =>
    Effect.gen(function* () {
      const provider = yield* make;
      return yield* provider.getChangeRequest({
        cwd: "/w",
        repository: "acme/web",
        host: "gitlab.com",
        number: 7,
      });
    }).pipe(
      Effect.provide(
        Layer.mock(GitLabPullRequestCli.GitLabPullRequestCli)({
          getMergeRequestDetail: () => Effect.succeed({ ...detail, ...divergence }),
          getProjectMergeCapabilities: () =>
            Effect.succeed({ merge: true, squash: true, rebase: true }),
        }),
      ),
    );

  it.effect("reads a counted divergence as a branch that has fallen behind", () =>
    Effect.gen(function* () {
      const changeRequest = yield* readWith({ divergedCommits: 3 });

      expect(changeRequest.baseComparison).toBe("behind");
      expect(changeRequest.behindBy).toBe(3);
    }),
  );

  it.effect("reads a divergence of none as a branch that is current", () =>
    Effect.gen(function* () {
      const changeRequest = yield* readWith({ divergedCommits: 0 });

      expect(changeRequest.baseComparison).toBe("up-to-date");
      expect(changeRequest.behindBy).toBe(0);
    }),
  );

  it.effect("says nothing at all where GitLab counted nothing", () =>
    Effect.gen(function* () {
      // An install too old to answer has to leave the page silent rather than let it claim the
      // branch is current, which is the one wrong thing this banner could say.
      const changeRequest = yield* readWith({});

      expect(changeRequest.baseComparison).toBe("unknown");
      expect(changeRequest.behindBy).toBeUndefined();
    }),
  );
});

describe("rewriting what has already been said", () => {
  const updateMergeRequest = vi.fn(() => Effect.void);
  const updateNote = vi.fn(() => Effect.void);

  const providerWith = make.pipe(
    Effect.provide(
      Layer.mock(GitLabPullRequestCli.GitLabPullRequestCli)({ updateMergeRequest, updateNote }),
    ),
  );

  it.effect("sends only the half of the merge request the reader rewrote", () =>
    Effect.gen(function* () {
      const provider = yield* providerWith;
      assert.isDefined(provider.updateChangeRequest);

      yield* provider.updateChangeRequest({
        cwd: "/w",
        repository: "acme/web",
        host: "gitlab.com",
        number: 7,
        body: "What this changes.",
      });

      // GitLab calls it the description, and the title stays out of the request entirely.
      expect(updateMergeRequest).toHaveBeenCalledWith({
        cwd: "/w",
        repository: "acme/web",
        number: 7,
        description: "What this changes.",
      });
    }),
  );

  it.effect("rewrites a positioned comment through the same note as any other", () =>
    Effect.gen(function* () {
      const provider = yield* providerWith;
      assert.isDefined(provider.updateComment);

      yield* provider.updateComment({
        cwd: "/w",
        repository: "acme/web",
        host: "gitlab.com",
        number: 7,
        commentId: "42",
        kind: "review-comment",
        body: "Reworded.",
      });

      expect(updateNote).toHaveBeenCalledWith({
        cwd: "/w",
        repository: "acme/web",
        number: 7,
        noteId: "42",
        body: "Reworded.",
      });
    }),
  );
});

describe("expanding unchanged lines", () => {
  const change = {
    cwd: "/w",
    repository: "acme/web",
    host: "gitlab.com",
    number: 7,
    changeType: "change" as const,
    oldPath: "src/page.ts",
    newPath: "src/page.ts",
  };

  it.effect("reads both sides of a file through the merge request or one of its commits", () =>
    Effect.gen(function* () {
      const getMergeRequestDiffFileContents = vi.fn(() =>
        Effect.succeed({ oldContents: "before\n", newContents: "after\n" }),
      );
      const provider = yield* make.pipe(
        Effect.provide(
          Layer.mock(GitLabPullRequestCli.GitLabPullRequestCli)({
            getMergeRequestDiffFileContents,
          }),
        ),
      );
      assert.isDefined(provider.getDiffFileContents);
      const oneCommit = { ...change, commit: "a1b2c3d" };

      expect(yield* provider.getDiffFileContents(change)).toEqual({
        oldContents: "before\n",
        newContents: "after\n",
      });
      yield* provider.getDiffFileContents(oneCommit);
      expect(getMergeRequestDiffFileContents).toHaveBeenNthCalledWith(1, change);
      expect(getMergeRequestDiffFileContents).toHaveBeenNthCalledWith(2, oneCommit);
    }),
  );

  it.effect("reports a file GitLab cannot expand as a failed read", () =>
    Effect.gen(function* () {
      const provider = yield* make.pipe(
        Effect.provide(
          Layer.mock(GitLabPullRequestCli.GitLabPullRequestCli)({
            getMergeRequestDiffFileContents: () =>
              Effect.fail(
                new GitLabPullRequestCli.GitLabDiffFileContentsUnavailableError({
                  command: "glab",
                  cwd: "/w",
                  path: "assets/logo.png",
                  reason: "binary",
                }),
              ),
          }),
        ),
      );
      assert.isDefined(provider.getDiffFileContents);

      expect(yield* Effect.flip(provider.getDiffFileContents(change))).toMatchObject({
        _tag: "PullRequestProviderError",
        provider: "gitlab",
        operation: "getDiffFileContents",
        reason: "failed",
        detail: "The diff file 'assets/logo.png' is binary.",
      });
    }),
  );
});

describe("getChangeRequestActivity", () => {
  it.effect.each(["listNotes", "listCommits", "listDiscussions", "listReactions"] as const)(
    "leaves a gap where %s fails, and passes on that GitLab limits the account",
    (operation) =>
      Effect.gen(function* () {
        const failure = {
          operation: "execute",
          command: "glab",
          cwd: "/w",
          cause: new Error("glab"),
        } as const;
        const activity = (error: GitLabCli.GitLabCliError) =>
          make.pipe(
            Effect.provide(
              Layer.mock(GitLabPullRequestCli.GitLabPullRequestCli)({
                listNotes: () => Effect.succeed({ comments: [], truncated: false }),
                listCommits: () => Effect.succeed([]),
                listDiscussions: () => Effect.succeed({ threads: [], truncated: false }),
                listReactions: () =>
                  Effect.succeed({ reactions: [], reactionsByNoteId: new Map() }),
                [operation]: () => Effect.fail(error),
              }),
            ),
            Effect.flatMap((provider) =>
              provider.getChangeRequestActivity({
                cwd: "/w",
                repository: "acme/web",
                host: "gitlab.com",
                number: 7,
              }),
            ),
            Effect.result,
          );

        expect(yield* activity(new GitLabCli.GitLabCliCommandError(failure))).toMatchObject({
          _tag: "Success",
        });
        expect(yield* activity(new GitLabCli.GitLabCliRateLimitError(failure))).toMatchObject({
          _tag: "Failure",
          failure: { reason: "rate-limited", operation: "getChangeRequestActivity" },
        });
      }),
  );

  it.effect("does not call a conversation empty when GitLab cannot be reached", () =>
    Effect.gen(function* () {
      const unreachable = Effect.fail(
        new GitLabCli.GitLabCliCommandError({
          operation: "execute",
          command: "glab",
          cwd: "/w",
          cause: new Error("dial tcp: lookup gitlab.com: no such host"),
        }),
      );
      const activity = yield* make.pipe(
        Effect.provide(
          Layer.mock(GitLabPullRequestCli.GitLabPullRequestCli)({
            listNotes: () => unreachable,
            listCommits: () => unreachable,
            listDiscussions: () => unreachable,
            listReactions: () => unreachable,
          }),
        ),
        Effect.flatMap((provider) =>
          provider.getChangeRequestActivity({
            cwd: "/w",
            repository: "acme/web",
            host: "gitlab.com",
            number: 7,
          }),
        ),
        Effect.result,
      );
      expect(activity).toMatchObject({
        _tag: "Failure",
        failure: { reason: "failed", operation: "getChangeRequestActivity" },
      });
    }),
  );
});
