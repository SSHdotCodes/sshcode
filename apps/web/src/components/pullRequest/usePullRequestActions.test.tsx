import {
  EnvironmentId,
  GitManagerError,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { act, useLayoutEffect } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";

const { newThread, prepareThread, router, runAction } = vi.hoisted(() => ({
  router: {
    state: { location: { pathname: "/pull-requests", href: "/pull-requests?number=1" } },
    history: { replace: vi.fn() },
  },
  runAction: vi.fn(),
  newThread: vi.fn(),
  prepareThread: vi.fn(),
}));
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<object>()),
  useRouter: () => router,
}));
vi.mock("~/state/entities", () => ({ useProjects: () => [] }));
vi.mock("~/state/environments", () => ({ usePrimaryEnvironmentId: () => null }));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => runAction }));
vi.mock("~/state/pullRequests", () => ({ pullRequestEnvironment: {} }));
vi.mock("~/hooks/useHandleNewThread", () => ({ useNewThreadHandler: () => newThread }));
vi.mock("~/lib/sourceControlActions", () => ({
  usePreparePullRequestThreadAction: () => ({ run: prepareThread, isAllowed: true, error: null }),
}));
vi.mock("../ui/toast", () => ({ toastManager: { add: vi.fn(), update: vi.fn() } }));

import { toastManager } from "../ui/toast";
import {
  checkoutForDraft,
  usePullRequestActionRunner,
  usePullRequestHandoffs,
  usePullRequestCloseBatch,
} from "./usePullRequestActions";

const DRAFT = DraftId.make("draft");
let renderer: ReactTestRenderer | undefined;
afterEach(() => {
  act(() => renderer?.unmount());
  vi.unstubAllGlobals();
});

const goTo = (href: string) => {
  router.state.location = { pathname: href.split("?")[0]!, href };
};

/** Presses the button on the pull request page. The checkout is refused after `meanwhile`. */
async function refusedCheckout(meanwhile: () => void) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  router.history.replace.mockClear();
  goTo("/pull-requests?number=1");
  newThread.mockImplementation(async () => {
    goTo("/draft/draft");
    return { draftId: DraftId.make("draft"), threadId: ThreadId.make("thread") };
  });
  prepareThread.mockImplementation(async () => {
    meanwhile();
    return AsyncResult.failure(
      Cause.fail(
        new GitManagerError({
          operation: "preparePullRequestThread",
          cwd: "/workspace",
          detail: "This pull request's branch is already checked out in the main repo.",
        }),
      ),
    );
  });
  let start: ReturnType<typeof usePullRequestHandoffs>["startHandoff"] | undefined;
  function Probe() {
    start = usePullRequestHandoffs({
      environmentId: EnvironmentId.make("env"),
      detail: {
        projectId: ProjectId.make("project"),
        workspaceRoot: "/workspace",
        url: "https://github.com/owner/repo/pull/1",
      },
    }).startHandoff;
    return null;
  }
  act(() => {
    renderer = create(<Probe />);
  });
  await act(async () => start?.("checkout", null));
}

it("says why the checkout could not be prepared, back where it was asked for", async () => {
  await refusedCheckout(() => {});
  expect(toastManager.update).toHaveBeenLastCalledWith(undefined, {
    type: "error",
    title: "Could not prepare the pull request checkout",
    description: "This pull request's branch is already checked out in the main repo.",
  });
  expect(router.history.replace).toHaveBeenCalledExactlyOnceWith("/pull-requests?number=1");
});

it("still returns to the pull request when account balancing seeds a model on mount", async () => {
  await refusedCheckout(() =>
    useComposerDraftStore
      .getState()
      .setModelSelection(
        DRAFT,
        { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
        { replaceOptions: true },
      ),
  );
  expect(router.history.replace).toHaveBeenCalledExactlyOnceWith("/pull-requests?number=1");
  useComposerDraftStore.getState().clearDraftThread(DRAFT);
});

it.each([
  ["typed in the new chat", () => useComposerDraftStore.getState().setPrompt(DRAFT, "Look at")],
  [
    "picked a model in the new chat",
    () =>
      useComposerDraftStore
        .getState()
        .setModelSelection(
          DRAFT,
          { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
          { explicit: true },
        ),
  ],
  ["went to another chat", () => goTo("/env/other")],
])("stays after a refused checkout when the reader %s", async (_case, meanwhile) => {
  await refusedCheckout(meanwhile);
  expect(router.history.replace).not.toHaveBeenCalled();
  useComposerDraftStore.getState().clearComposerContent(DRAFT);
  useComposerDraftStore.getState().clearDraftThread(DRAFT);
});

describe("the draft a checkout was made for", () => {
  const project = {
    environmentId: EnvironmentId.make("env"),
    projectId: ProjectId.make("project"),
  };
  const other = { ...project, environmentId: EnvironmentId.make("other-computer") };
  const threadId = ThreadId.make("thread");
  const store = () => useComposerDraftStore.getState();
  type Context = Parameters<ReturnType<typeof store>["setDraftThreadContext"]>[1];
  const inWorktree = { branch: "feature", worktreePath: "/workspace/pr" };
  const here = { branch: "feature", worktreePath: null };
  const during = (
    start: Context,
    meanwhile: Context,
    checkout: typeof inWorktree | typeof here,
  ) => {
    store().setLogicalProjectDraftThreadId("logical", project, DRAFT, { threadId });
    store().setDraftThreadContext(DRAFT, start);
    const apply = checkoutForDraft(project, { draftId: DRAFT, threadId });
    store().setDraftThreadContext(DRAFT, meanwhile);
    return apply({ ...checkout, pullRequest: {} as never, isOnPullRequestHead: true }, null);
  };
  afterEach(() => store().clearDraftThread(DRAFT));

  // What the branch toolbar, the git panel and the computer balancer write by themselves.
  it.each<[string, Context, Context, typeof inWorktree | typeof here]>([
    [
      "fills in the base of a new worktree",
      { envMode: "worktree" },
      { branch: "main", worktreePath: null, environmentSelection: "auto" },
      inWorktree,
    ],
    [
      "fills it in after the computer was picked",
      { envMode: "worktree", environmentSelection: "manual" },
      { branch: "main", worktreePath: null, environmentSelection: "manual" },
      inWorktree,
    ],
    [
      "reads which branch the project is on",
      { envMode: "local" },
      { branch: "main", environmentSelection: "auto" },
      inWorktree,
    ],
    [
      "follows the project to the branch that was just checked out",
      { envMode: "local", branch: "main" },
      { branch: "feature", environmentSelection: "manual" },
      here,
    ],
    [
      "balances the empty chat onto another computer",
      { envMode: "worktree" },
      { projectRef: other, environmentSelection: "auto" },
      inWorktree,
    ],
  ])("takes the checkout when the app %s meanwhile", (_what, start, meanwhile, checkout) => {
    expect(during(start, meanwhile, checkout)).toBe(true);
    expect(store().getDraftSession(DRAFT)).toMatchObject({ ...project, ...checkout });
  });

  it("keeps the first of two checkouts asked for in the same empty chat", () => {
    store().setLogicalProjectDraftThreadId("logical", project, DRAFT, { threadId });
    const [first, second] = [0, 1].map(() =>
      checkoutForDraft(project, { draftId: DRAFT, threadId }),
    );
    const pullRequest = {} as never;
    expect(first!({ ...inWorktree, pullRequest, isOnPullRequestHead: true }, null)).toBe(true);
    const later = { branch: "later", worktreePath: "/workspace/later" };
    expect(second!({ ...later, pullRequest, isOnPullRequestHead: true }, null)).toBe(false);
    expect(store().getDraftSession(DRAFT)).toMatchObject(inWorktree);
  });

  it.each<[string, Context, Context]>([
    [
      "another base",
      { envMode: "worktree" },
      { branch: "release", environmentSelection: "manual" },
    ],
    [
      "another base once more",
      { envMode: "worktree", branch: "main", environmentSelection: "manual" },
      { branch: "release", environmentSelection: "manual" },
    ],
    ["another worktree", { envMode: "worktree" }, { branch: "x", worktreePath: "/workspace/x" }],
    ["another computer", {}, { projectRef: other, environmentSelection: "manual" }],
  ])("stays where the reader put it: %s", (_what, start, meanwhile) => {
    expect(during(start, meanwhile, inWorktree)).toBe(false);
    expect(store().getDraftSession(DRAFT)?.worktreePath).not.toBe(inWorktree.worktreePath);
  });
});

it("merges only the commit its caller shows, and has a refused one read again", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  runAction.mockResolvedValue(
    AsyncResult.failure(Cause.fail(new Error("Head branch was modified."))),
  );
  const readAgain = vi.fn();
  let perform: ReturnType<typeof usePullRequestActionRunner>["perform"] | undefined;
  function Probe() {
    perform = usePullRequestActionRunner({
      environmentId: EnvironmentId.make("env"),
      reference: { projectId: ProjectId.make("project"), repository: "owner/repo", number: 1 },
      headSha: "abc123",
      onMergeRefused: readAgain,
    }).perform;
    return null;
  }
  act(() => {
    renderer = create(<Probe />);
  });
  await act(async () => perform?.("close"));
  expect(runAction.mock.lastCall?.[0].input).not.toHaveProperty("expectedHeadSha");
  expect(readAgain).not.toHaveBeenCalled();

  await act(async () => perform?.("merge", "squash"));
  expect(runAction.mock.lastCall?.[0].input).toMatchObject({
    action: "merge",
    mergeMethod: "squash",
    expectedHeadSha: "abc123",
  });
  expect(readAgain).toHaveBeenCalledOnce();
});

it("counts only confirmed closes and distinguishes a refusal from a missing reply", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const closed = vi.fn();
  let close!: ReturnType<typeof usePullRequestCloseBatch>["close"];
  function Probe() {
    const batch = usePullRequestCloseBatch(closed);
    useLayoutEffect(() => {
      close = batch.close;
    });
    return null;
  }
  act(() => {
    renderer = create(<Probe />);
  });
  const entries = [1, 2, 3].map(
    (number) =>
      ({
        host: "host.invalid",
        repository: "test/project",
        number,
        environmentId: EnvironmentId.make("computer"),
        projectId: ProjectId.make("proj"),
        state: "open",
      }) as Parameters<typeof close>[0][number],
  );
  runAction
    .mockReset()
    .mockResolvedValueOnce(AsyncResult.success(undefined))
    .mockResolvedValueOnce(AsyncResult.fail(new Error("Already closed")))
    .mockResolvedValueOnce(AsyncResult.failure(Cause.interrupt()));
  await act(async () => close(entries));
  expect(closed).toHaveBeenCalledExactlyOnceWith(entries[0]);
  expect(toastManager.add).toHaveBeenLastCalledWith({
    type: "error",
    title: "1 of 3 confirmed closed",
    description: "#2: Already closed\n#3: No reply. Check before trying again.",
    data: {
      whenNamesHidden: {
        description: "#2: Could not close.\n#3: No reply. Check before trying again.",
      },
    },
  });
});
