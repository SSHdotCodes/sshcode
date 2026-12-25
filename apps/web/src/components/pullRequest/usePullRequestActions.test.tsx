import { EnvironmentId, GitManagerError, ProjectId, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { DraftId } from "~/composerDraftStore";

const { newThread, prepareThread, runAction } = vi.hoisted(() => ({
  runAction: vi.fn(),
  newThread: vi.fn(),
  prepareThread: vi.fn(),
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

let renderer: ReactTestRenderer | undefined;
afterEach(() => {
  act(() => renderer?.unmount());
  vi.unstubAllGlobals();
});

it("says why the checkout could not be prepared", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  newThread.mockResolvedValue({
    draftId: DraftId.make("draft"),
    threadId: ThreadId.make("thread"),
  });
  prepareThread.mockResolvedValue(
    AsyncResult.failure(
      Cause.fail(
        new GitManagerError({
          operation: "preparePullRequestThread",
          cwd: "/workspace",
          detail: "This pull request's branch is already checked out in the main repo.",
        }),
      ),
    ),
  );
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

  expect(toastManager.update).toHaveBeenLastCalledWith(undefined, {
    type: "error",
    title: "Could not prepare the pull request checkout",
    description: "This pull request's branch is already checked out in the main repo.",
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
