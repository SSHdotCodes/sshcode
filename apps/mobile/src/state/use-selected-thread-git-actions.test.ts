import { AuthOrchestrationOperateScope, AuthSourceControlWriteScope } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  scopes: new Set<string>(),
  primaryScopes: new Set<string>(),
  branch: "main",
  gitEmptyMerge: true as true | undefined,
  worktrees: [] as string[],
  thread: {
    id: "thread",
    environmentId: "environment",
    branch: "main",
    worktreePath: null as string | null,
  },
  requests: [] as unknown[],
  commits: 0,
  pushes: 0,
  metadataRequests: [] as { environmentId: string; branch: string }[],
  results: [] as { type: string; description?: string }[],
  afterGitAction: undefined as (() => void) | undefined,
  statusRefreshes: 0,
}));

vi.mock("react", () => ({
  useCallback: (callback: unknown) => callback,
  useMemo: (factory: () => unknown) => factory(),
  useEffect: () => {},
  useEffectEvent: (callback: unknown) => callback,
}));
vi.mock("./entities", () => ({
  useEnvironmentServerConfigValue: (id: string, select: (config: unknown) => unknown) =>
    select({
      environment: {
        capabilities: {
          gitEmptyMerge: id === state.thread.environmentId ? state.gitEmptyMerge : true,
        },
      },
    }),
}));
vi.mock("./session", () => ({
  useEnvironmentScope: (environmentId: unknown, scope: string) =>
    (environmentId === state.thread.environmentId ? state.scopes : state.primaryScopes).has(scope),
  readEnvironmentScope: (environmentId: unknown, scope: string) =>
    (environmentId === state.thread.environmentId ? state.scopes : state.primaryScopes).has(scope),
}));
vi.mock("./use-thread-selection", () => ({
  useThreadSelection: () => ({
    selectedThread: state.thread,
    selectedThreadProject: { workspaceRoot: "/repo" },
  }),
}));
vi.mock("./use-selected-thread-worktree", () => ({
  useSelectedThreadWorktree: () => ({
    selectedThreadCwd: "/repo",
    selectedThreadWorktreePath: null,
  }),
}));
vi.mock("./queries", () => ({
  useBranches: () => ({ data: { refs: [] }, refresh: () => {} }),
}));
vi.mock("./use-atom-command", () => ({ useAtomCommand: (command: unknown) => command }));
vi.mock("./atom-registry", () => ({ appAtomRegistry: {} }));
vi.mock("./use-remote-environment-registry", () => ({ setPendingConnectionError: () => {} }));
vi.mock("./use-vcs-action-state", () => ({
  showGitActionResult: (result: { type: string; description?: string }) =>
    state.results.push(result),
}));
vi.mock("../lib/uuid", () => ({ uuidv4: () => "action" }));
vi.mock("./threads", () => ({
  threadEnvironment: {
    updateMetadata: async ({
      environmentId,
      input,
    }: {
      environmentId: string;
      input: { branch: string; worktreePath: string | null };
    }) => {
      state.metadataRequests.push({ environmentId, branch: input.branch });
      if (!state.scopes.has(AuthOrchestrationOperateScope)) {
        return AsyncResult.failure(Cause.fail(new Error("Task operation denied")));
      }
      Object.assign(state.thread, input);
      return AsyncResult.success(undefined);
    },
  },
}));
vi.mock("./vcs", () => ({
  vcsEnvironment: {
    refreshStatus: async () => {
      state.statusRefreshes += 1;
      return AsyncResult.success({ refName: state.branch });
    },
    switchRef: async ({ input }: { input: { refName: string } }) => {
      state.branch = input.refName;
      state.afterGitAction?.();
      return AsyncResult.success({ refName: state.branch });
    },
    createRef: async ({ input }: { input: { refName: string; expectedBranch?: string } }) => {
      if (input.expectedBranch !== undefined && state.branch !== input.expectedBranch)
        return AsyncResult.failure(Cause.fail(new Error("The branch changed.")));
      state.branch = input.refName;
      state.afterGitAction?.();
      return AsyncResult.success({ refName: state.branch });
    },
    createWorktree: async ({ input }: { input: { newRefName: string } }) => {
      state.worktrees.push("/repo-worktree");
      state.afterGitAction?.();
      return AsyncResult.success({
        worktree: { path: "/repo-worktree", refName: input.newRefName },
      });
    },
    pull: async () => AsyncResult.success({ status: "pulled", refName: state.branch }),
  },
  vcsActionManager: {
    track: (_registry: unknown, _target: unknown, _operation: unknown, run: () => unknown) => run(),
    runStackedAction:
      () =>
      async (input: {
        action: string;
        featureBranch?: boolean;
        expectedBranch?: string | null;
      }) => {
        state.requests.push(input);
        if (input.expectedBranch !== undefined && state.branch !== input.expectedBranch)
          return AsyncResult.failure(Cause.fail(new Error("The branch changed.")));
        if (input.featureBranch) state.branch = "feature";
        if (input.action === "commit") state.commits += 1;
        if (input.action === "push") state.pushes += 1;
        state.afterGitAction?.();
        return AsyncResult.success({
          branch: input.featureBranch
            ? { status: "created", name: "feature" }
            : { status: "skipped_not_requested" },
          toast: { title: "Done", description: "Done", cta: { kind: "none" } },
        });
      },
  },
}));

vi.mock("react-native", () => ({ Alert: { alert: vi.fn() } }));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({}) }));
vi.mock("../native/useOpenPullRequest", () => ({ useOpenPullRequest: () => vi.fn() }));
vi.mock("../native/StackHeader", () => ({ NativeHeaderToolbar: null }));
vi.mock("../components/nativeHeaderMenu.ios", () => ({ createNativeHeaderMenu: vi.fn() }));
vi.mock("../features/terminal/terminalMenu", () => ({}));

import { useThreadGitMenuDefinition } from "../features/threads/ThreadGitControls";
import { useSelectedThreadGitActions } from "./use-selected-thread-git-actions";

describe("thread Git mutation permissions", () => {
  beforeEach(() => {
    state.scopes = new Set([AuthSourceControlWriteScope]);
    state.primaryScopes = new Set([AuthSourceControlWriteScope, AuthOrchestrationOperateScope]);
    state.branch = "main";
    state.gitEmptyMerge = true;
    state.worktrees = [];
    state.thread.branch = "main";
    state.thread.worktreePath = null;
    state.requests = [];
    state.commits = 0;
    state.pushes = 0;
    state.metadataRequests = [];
    state.results = [];
    state.afterGitAction = undefined;
    state.statusRefreshes = 0;
  });

  it.each([false, true])(
    "requires task permission before creating and attaching a worktree: %s",
    async (canOperate) => {
      if (canOperate) state.scopes.add(AuthOrchestrationOperateScope);
      const actions = useSelectedThreadGitActions();
      const result = await actions.onCreateSelectedThreadWorktree({
        baseBranch: "main",
        newBranch: "feature/task",
      });
      expect(result).toEqual(
        canOperate ? { worktree: { path: "/repo-worktree", refName: "feature/task" } } : null,
      );
      expect(state.worktrees).toEqual(canOperate ? ["/repo-worktree"] : []);
      expect(state.thread.worktreePath).toBe(canOperate ? "/repo-worktree" : null);
      expect(state.thread.branch).toBe(canOperate ? "feature/task" : "main");
    },
  );

  it.each(["create", "checkout", "commit on new branch"] as const)(
    "requires task permission before %s",
    async (operation) => {
      const actions = useSelectedThreadGitActions();
      if (operation === "create") {
        expect(await actions.onCreateSelectedThreadBranch("feature")).toBeNull();
      }
      if (operation === "checkout")
        expect(await actions.onCheckoutSelectedThreadBranch("feature")).toBeNull();
      if (operation === "commit on new branch")
        await actions.onRunSelectedThreadGitAction({ action: "commit", featureBranch: true });
      expect(state.branch).toBe("main");
      expect(state.thread.branch).toBe("main");
      expect(state.commits).toBe(0);
    },
  );

  it("rechecks task permission when a retained menu callback runs", async () => {
    state.scopes.add(AuthOrchestrationOperateScope);
    const actions = useSelectedThreadGitActions();
    state.scopes.delete(AuthOrchestrationOperateScope);
    expect(
      await actions.onCreateSelectedThreadWorktree({
        baseBranch: "main",
        newBranch: "feature/task",
      }),
    ).toBeNull();
    expect(state.worktrees).toEqual([]);
    expect(state.thread.worktreePath).toBeNull();
  });

  it.each([true, undefined] as const)(
    "offers an empty merge only on a computer that checks it (capability %s)",
    async (capability) => {
      state.gitEmptyMerge = capability;
      const actions = useSelectedThreadGitActions();
      let pending: Promise<unknown> | undefined;
      const menu = useThreadGitMenuDefinition({
        environmentId: state.thread.environmentId,
        threadId: state.thread.id,
        currentBranch: state.branch,
        gitOperationLabel: null,
        gitStatus: {
          isRepo: true,
          hasPrimaryRemote: true,
          isDefaultRef: true,
          refName: state.branch,
          hasWorkingTreeChanges: false,
          workingTree: { files: [], insertions: 0, deletions: 0 },
          unfinishedWork: { kind: "merge", branch: "other" },
          hasUpstream: true,
          aheadCount: 0,
          behindCount: 0,
          pr: null,
        },
        onPull: async () => {},
        onRunAction: (input) => {
          const result = actions.onRunSelectedThreadGitAction(input);
          pending = result;
          return result;
        },
      });
      const finish = menu?.items.find((item) => item.id === "git-quick-action");
      if (!finish || !("onPress" in finish)) throw new Error("Missing Git action");
      if (!capability) {
        expect(finish.disabled).toBe(true);
        expect(finish.subtitle).toContain("Ask the agent");
        finish.onPress();
        expect(state.requests).toEqual([]);
        return;
      }
      expect(finish.title).toBe("Finish merge");
      expect(finish.disabled).toBe(false);
      finish.onPress();
      await pending;
      // GitVcsDriver.prepareCommitContext treats absent reviewedPaths as commit everything.
      expect(state.requests).toMatchObject([
        { action: "commit", expectedBranch: "main", reviewedPaths: [] },
      ]);
    },
  );

  it("keeps ordinary commits and pushes available without task permission", async () => {
    const actions = useSelectedThreadGitActions();
    await actions.onRunSelectedThreadGitAction({ action: "commit" });
    await actions.onRunSelectedThreadGitAction({ action: "push" });
    expect(state.commits).toBe(1);
    expect(state.pushes).toBe(1);
    expect(state.thread.branch).toBe("main");
    expect(state.metadataRequests).toEqual([]);
  });

  it("takes a changed checkout into account on both paths through the confirmation", async () => {
    state.scopes.add(AuthOrchestrationOperateScope);
    const actions = useSelectedThreadGitActions();
    state.branch = "chapter";
    expect(
      await actions.onRunSelectedThreadGitAction({ action: "push", expectedBranch: "main" }),
    ).toBeNull();
    expect(await actions.onCreateSelectedThreadBranch("feature", "main")).toBeNull();
    expect(state.branch).toBe("chapter");
    expect(state.pushes).toBe(0);
    expect(state.metadataRequests).toEqual([]);
    expect(state.results.map((result) => result.type)).toEqual(["error", "error"]);
  });

  it.each(["create", "checkout", "worktree", "commit"] as const)(
    "does not send thread metadata after task permission is revoked during %s",
    async (operation) => {
      state.scopes.add(AuthOrchestrationOperateScope);
      state.afterGitAction = () => state.scopes.delete(AuthOrchestrationOperateScope);
      const actions = useSelectedThreadGitActions();
      if (operation === "create")
        expect(await actions.onCreateSelectedThreadBranch("feature")).toBeNull();
      if (operation === "checkout")
        expect(await actions.onCheckoutSelectedThreadBranch("feature")).toBeNull();
      if (operation === "worktree")
        expect(
          await actions.onCreateSelectedThreadWorktree({
            baseBranch: "main",
            newBranch: "feature",
          }),
        ).toBeNull();
      if (operation === "commit")
        expect(
          await actions.onRunSelectedThreadGitAction({ action: "commit", featureBranch: true }),
        ).toBeNull();
      if (operation === "worktree") expect(state.worktrees).toEqual(["/repo-worktree"]);
      else expect(state.branch).toBe("feature");
      expect(state.thread.branch).toBe("main");
      expect(state.thread.worktreePath).toBeNull();
      expect(state.metadataRequests).toEqual([]);
      expect(state.results.map((result) => result.type)).toEqual(["error"]);
    },
  );

  it("refreshes the worktree status when the metadata update is denied after checkout", async () => {
    state.scopes.add(AuthOrchestrationOperateScope);
    // Git already switched the branch, so the sheet must show it even though the
    // thread record could not be updated.
    state.afterGitAction = () => state.scopes.delete(AuthOrchestrationOperateScope);
    expect(
      await useSelectedThreadGitActions().onCheckoutSelectedThreadBranch("feature"),
    ).toBeNull();
    expect(state.branch).toBe("feature");
    expect(state.statusRefreshes).toBe(1);
  });

  it("uses a newly granted task permission for a retained branch callback", async () => {
    state.primaryScopes.clear();
    const actions = useSelectedThreadGitActions();
    state.scopes.add(AuthOrchestrationOperateScope);
    await actions.onCreateSelectedThreadBranch("feature");
    expect(state.thread.branch).toBe("feature");
    expect(state.metadataRequests).toEqual([{ environmentId: "environment", branch: "feature" }]);
  });

  it.each(["create", "checkout", "worktree"] as const)(
    "returns the accepted %s result when only source-control permission is revoked after Git",
    async (operation) => {
      state.scopes.add(AuthOrchestrationOperateScope);
      state.afterGitAction = () => state.scopes.delete(AuthSourceControlWriteScope);
      const actions = useSelectedThreadGitActions();
      const result =
        operation === "create"
          ? await actions.onCreateSelectedThreadBranch("feature/task")
          : operation === "checkout"
            ? await actions.onCheckoutSelectedThreadBranch("feature/task")
            : await actions.onCreateSelectedThreadWorktree({
                baseBranch: "main",
                newBranch: "feature/task",
              });
      expect(result).toEqual(
        operation === "worktree"
          ? { worktree: { path: "/repo-worktree", refName: "feature/task" } }
          : { refName: "feature/task" },
      );
      expect(state.thread.branch).toBe("feature/task");
      expect(state.metadataRequests).toHaveLength(1);
      expect(state.results).toEqual([]);
    },
  );

  it("returns a successful checkout when the requested branch is already selected", async () => {
    state.scopes.add(AuthOrchestrationOperateScope);

    expect(await useSelectedThreadGitActions().onCheckoutSelectedThreadBranch("main")).toEqual({
      refName: "main",
    });
    expect(state.branch).toBe("main");
    expect(state.thread.branch).toBe("main");
    expect(state.results).toEqual([]);
  });
});
