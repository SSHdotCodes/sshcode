import {
  EnvironmentId,
  GitManagerError,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vite-plus/test";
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
import { usePullRequestActionRunner, usePullRequestHandoffs } from "./usePullRequestActions";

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
