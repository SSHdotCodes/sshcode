import { SourceControlProviderKind, type VcsStatusResult } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildMenuItems,
  getGitActionDisabledReason,
  gitConfirmationProblem,
  resolveQuickAction,
} from "./gitActions.ts";

const status = (overrides: Partial<VcsStatusResult> = {}): VcsStatusResult => ({
  isRepo: true,
  hasPrimaryRemote: true,
  isDefaultRef: false,
  refName: "feature/test",
  hasWorkingTreeChanges: false,
  workingTree: { files: [], insertions: 0, deletions: 0 },
  hasUpstream: true,
  aheadCount: 0,
  behindCount: 0,
  pr: null,
  ...overrides,
});

const pushReason = (gitStatus: VcsStatusResult) =>
  getGitActionDisabledReason({
    item: buildMenuItems(gitStatus, false).find((item) => item.id === "push")!,
    gitStatus,
    isBusy: false,
    hasOriginRemote: true,
  });

describe("git actions", () => {
  it("accepts the original branch with either an upstream or a primary remote", () => {
    const check = (overrides: Partial<VcsStatusResult>) =>
      gitConfirmationProblem("main", status({ refName: "main", ...overrides }));
    expect(check({ hasUpstream: false })).toBeNull();
    expect(check({ hasPrimaryRemote: false })).toBeNull();
    expect(check({ hasUpstream: false, hasPrimaryRemote: false })).toContain("no remote");
    expect(check({ refName: null })).toContain("branch changed");
    expect(check({ refName: "other" })).toContain("branch changed");
  });

  it("offers a pull request for a pushed branch that has none yet", () => {
    const pushed = status({ aheadOfDefaultCount: 3 });
    expect(resolveQuickAction(pushed, false)).toEqual({
      label: "Create PR",
      disabled: false,
      kind: "run_action",
      action: "create_pr",
    });
    expect(resolveQuickAction(pushed, false, true).disabled).toBe(true);
    expect(resolveQuickAction(status({ aheadOfDefaultCount: 0 }), false).disabled).toBe(true);
  });

  it("pushes finished commits while other changes are still uncommitted", () => {
    const push = (gitStatus: VcsStatusResult) =>
      buildMenuItems(gitStatus, false).find((item) => item.id === "push");
    expect(push(status({ hasWorkingTreeChanges: true, aheadCount: 2 }))?.disabled).toBe(false);
  });

  it("says what really keeps Push from working when there are uncommitted changes", () => {
    expect(pushReason(status({ hasWorkingTreeChanges: true }))).toBe("No local commits to push.");
    expect(pushReason(status({ hasWorkingTreeChanges: true, aheadCount: 1, behindCount: 1 }))).toBe(
      "Branch is behind upstream. Pull/rebase before pushing.",
    );
  });

  it("uses the host's own name for a change request", () => {
    const gitlab = status({
      aheadCount: 1,
      sourceControlProvider: {
        kind: SourceControlProviderKind.make("gitlab"),
        name: "GitLab",
        baseUrl: "https://gitlab.com",
      },
    });
    expect(resolveQuickAction(gitlab, false).label).toBe("Push & create MR");
    expect(buildMenuItems(gitlab, false).at(-1)?.label).toBe("Create MR");
  });
});
