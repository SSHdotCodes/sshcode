// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  SourceControlProviderKind,
  SourceControlRepositoryError,
  ThreadId,
} from "@t3tools/contracts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  publishCalls: [] as unknown[],
  gitStatus: {} as object,
  shell: { hasPendingUserInput: false, hasPendingApprovals: false },
}));

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => vi.fn(),
  useParams: () => ({}),
}));
vi.mock("~/localApi", () => ({ readLocalApi: () => undefined }));
vi.mock("~/state/entities", () => ({
  readThreadShell: () => mocks.shell,
  readThreadShells: () => [],
  useThreadProjectionPart: () => null,
  useThreadShellPart: () => ({ id: "t-1", branch: "main" }),
}));
vi.mock("~/state/environments", () => ({
  usePrimaryEnvironmentId: () => EnvironmentId.make("env-1"),
  usePrimaryEnvironment: () => null,
  useEnvironments: () => ({ environments: [] }),
}));
vi.mock("~/state/session", async (original) => ({
  ...(await original<object>()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));
vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: () => async () => AsyncResult.success({}),
}));
vi.mock("~/state/use-orchestration-command", () => ({
  useOrchestrationCommand: () => async () => AsyncResult.success({}),
}));
vi.mock("~/state/vcs", async (original) => {
  const actual = await original<object>();
  const { Atom } = await import("effect/reactivity");
  return {
    ...actual,
    vcsActionManager: {
      stateAtom: () => Atom.make({ isRunning: false, action: null, progress: null }),
      runStackedAction: () => ({}),
      pull: () => ({}),
      init: () => ({}),
      publishRepository: () => ({}),
    },
    useGitStatus: () => ({
      data: {
        branch: "main",
        hasWorkingTreeChanges: false,
        workingTree: { files: [], insertions: 0, deletions: 0 },
        hasUpstream: false,
        aheadCount: 1,
        behindCount: 0,
        hasOriginRemote: false,
        isDefaultBranch: true,
        defaultBranch: "main",
        pr: null,
      },
      isPending: false,
      error: null,
    }),
    useGitBranches: () => ({ data: { branches: [] } }),
  };
});
vi.mock("~/state/sourceControlActions", async (original) => ({
  ...(await original<object>()),
  useGitStackedAction: () => ({
    isAllowed: true,
    isPending: false,
    run: async () => AsyncResult.success({}),
  }),
  useGitPullAction: () => ({
    isAllowed: true,
    isPending: false,
    run: async () => AsyncResult.success({}),
  }),
  useGitInitAction: () => ({
    isAllowed: true,
    isPending: false,
    run: async () => AsyncResult.success({}),
  }),
  useSourceControlPublishRepositoryAction: () => ({
    isAllowed: true,
    isPending: false,
    run: async (input: unknown) => {
      mocks.publishCalls.push(input);
      return AsyncResult.fail(
        new SourceControlRepositoryError({
          provider: SourceControlProviderKind.make("github"),
          operation: "publishRepository",
          detail: "notes.md mentions ZrqPublishError",
        }),
      );
    },
  }),
}));
vi.mock("~/state/query", async (original) => ({
  ...(await original<object>()),
  useEnvironmentQuery: (query: { queryKey?: unknown[] } | null) => {
    if (query?.queryKey?.[0] === "discovery") {
      return {
        isPending: false,
        data: {
          sourceControlProviders: [
            {
              kind: "github",
              status: "available",
              auth: {
                status: "authenticated",
                account: Option.some("zrq-user"),
                host: Option.some("github.com"),
                detail: Option.none(),
              },
              installed: true,
              ready: true,
            },
            {
              kind: "gitlab",
              status: "available",
              auth: {
                status: "authenticated",
                account: Option.some("zrq-corp"),
                host: Option.some("git.zrq.internal"),
                detail: Option.none(),
              },
              installed: true,
              ready: true,
            },
          ],
        },
      };
    }
    return {
      isPending: false,
      error: null,
      data: {
        branch: "main",
        hasWorkingTreeChanges: false,
        workingTree: { files: [], insertions: 0, deletions: 0 },
        hasUpstream: false,
        aheadCount: 1,
        behindCount: 0,
        hasOriginRemote: false,
        isDefaultBranch: true,
        defaultBranch: "main",
        pr: null,
        branches: [],
        ...mocks.gitStatus,
      },
    };
  },
}));
vi.mock("~/state/sourceControl", async (original) => ({
  ...(await original<object>()),
  sourceControlEnvironment: {
    discovery: () => ({ queryKey: ["discovery"] }),
  },
}));

import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
  persistClientSettingsPatch,
} from "~/hooks/useSettings";
import GitActionsControl from "~/components/GitActionsControl";
import { Toast } from "@base-ui/react/toast";
import { toastManager } from "~/components/ui/toast";
import { useComposerDraftStore } from "~/composerDraftStore";

let container: HTMLDivElement;
let root: Root;

function render(node: ReactNode) {
  act(() => {
    root.render(node);
  });
}

function findButton(label: string): HTMLButtonElement | undefined {
  return [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === label);
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  mocks.publishCalls.length = 0;
  mocks.gitStatus = {};
  mocks.shell = { hasPendingUserInput: false, hasPendingApprovals: false };
  __resetClientSettingsPersistenceForTests();
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  __resetClientSettingsPersistenceForTests();
});

it("hides a publish error during screen recording and clears it for another repository", async () => {
  const hideNames = (screenRecordingPrivacy: boolean) =>
    act(async () => persistClientSettingsPatch({ screenRecordingPrivacy }, async () => undefined));
  const press = (label: string) => act(async () => findButton(label)!.click());
  const choose = (label: string) =>
    act(async () =>
      [...document.querySelectorAll<HTMLElement>('[role="radio"]')]
        .find((each) => each.textContent?.includes(label))!
        .click(),
    );
  render(
    <GitActionsControl
      gitCwd="/work/repo"
      activeThreadRef={{
        environmentId: EnvironmentId.make("env-1"),
        threadId: ThreadId.make("t-1"),
      }}
      displayMode="toolbar"
    />,
  );
  await act(async () =>
    [...document.querySelectorAll("button")]
      .find((each) => each.textContent?.includes("Publish"))!
      .click(),
  );
  await press("Next");
  const path = document.querySelector<HTMLInputElement>("#publish-repository-path")!;
  const type = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    type.call(path, "zrq-user/demo");
    path.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await choose("Public");
  await press("Publish");
  expect(document.body.textContent).toContain("ZrqPublishError");

  await hideNames(true);
  expect(document.body.textContent).not.toContain("ZrqPublishError");
  expect(document.body.textContent).toContain("Error details hidden.");
  await choose("Private");
  expect(document.body.textContent).not.toContain("Error details hidden.");
  expect(findButton("Publish")!.disabled).toBe(false);
  await press("Publish");
  expect(mocks.publishCalls).toHaveLength(2);
  expect(document.body.textContent).toContain("Error details hidden.");
});

function TaskNotices() {
  return <output>{Toast.useToastManager().toasts.map((toast) => toast.title)}</output>;
}

it("says where the task for the agent went while a question covers the message box", async () => {
  const thread = { environmentId: EnvironmentId.make("env-1"), threadId: ThreadId.make("t-1") };
  mocks.gitStatus = { isRepo: true, refName: "main", unfinishedWork: { kind: "revert" } };
  const added = vi.spyOn(toastManager, "add");
  const press = () =>
    act(async () => document.querySelector<HTMLElement>('[aria-label="Finish revert"]')!.click());
  render(
    <Toast.Provider toastManager={toastManager}>
      <TaskNotices />
      <GitActionsControl gitCwd="/work/repo" activeThreadRef={thread} displayMode="panel" />
    </Toast.Provider>,
  );
  await press();
  expect(useComposerDraftStore.getState().getComposerDraft(thread)?.prompt).toContain("revert");
  expect(added).not.toHaveBeenCalled();
  mocks.shell = { hasPendingUserInput: true, hasPendingApprovals: false };
  await press();
  expect(added).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ title: "The task is in your message" }),
  );
  added.mockRestore();
  await press();
  expect(container.querySelector("output")?.textContent).toBe("The task is in your message");
});
