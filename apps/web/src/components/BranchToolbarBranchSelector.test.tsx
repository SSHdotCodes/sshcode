// @vitest-environment jsdom

import * as Cause from "effect/Cause";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { act, useSyncExternalStore, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const git = vi.hoisted(() => ({
  answers: {} as Record<string, ReadonlyArray<string>>,
  keptRefs: [] as ReadonlyArray<string>,
  listeners: new Set<() => void>(),
  version: 0,
  created: [] as string[],
  interrupt: null as "create" | "switch" | "thread metadata update" | null,
  switched: [] as string[],
  namesHidden: false,
  isDraft: false,
  switching: null as Promise<void> | null,
  moreFailed: false,
  noBranch: false,
  chats: [] as Array<Record<string, unknown>>,
  asked: [] as string[],
  goOn: true,
}));

// Rows are drawn by a virtual list, which needs a real layout.
vi.mock("@legendapp/list/react", () => ({
  LegendList: ({
    data,
    renderItem,
  }: {
    data: string[];
    renderItem: (row: { item: string; index: number }) => ReactNode;
  }) => data.map((item, index) => <div key={item}>{renderItem({ item, index })}</div>),
}));
vi.mock("../state/queries", () => ({
  usePaginatedBranches: ({ query }: { query: string }) => {
    useSyncExternalStore(
      (listener) => {
        git.listeners.add(listener);
        return () => git.listeners.delete(listener);
      },
      () => git.version,
    );
    const names = git.answers[query];
    const refs = (names ?? git.keptRefs).map((name) => ({
      name,
      current: name === "main",
      worktreePath: null,
    }));
    return {
      data: names
        ? {
            refs,
            totalCount: git.moreFailed ? 300 : refs.length,
            nextCursor: git.moreFailed ? 100 : null,
          }
        : null,
      refs,
      error: git.moreFailed ? "Tower isn't connected." : null,
      isPending: !names,
      isFetchingNextPage: false,
      refresh: () => {},
      loadNext: () => {},
    };
  },
}));
vi.mock("~/hooks/usePrivacyMode", () => {
  const label = (kind: string, _identity: string, name: string) =>
    git.namesHidden ? `${kind} hidden` : name;
  return { usePrivacyLabel: () => label, privateNameNow: label };
});
vi.mock("../localApi", () => ({
  readLocalApi: () => ({
    contextMenu: { show: async () => "copy-branch-name" },
    dialogs: {
      confirm: async (question: string) => {
        git.asked.push(question);
        return git.goOn;
      },
    },
  }),
}));
vi.mock("../hooks/useCopyToClipboard", () => ({ writeTextToClipboard: async () => true }));
vi.mock("../state/entities", async (original) => ({
  ...(await original<object>()),
  useProject: () => ({ id: "project", workspaceRoot: "/repo" }),
  readProject: () => ({ id: "project", workspaceRoot: "/repo" }),
  readThreadShells: () => git.chats,
  useThreadShellPart: (_ref: unknown, select: (shell: unknown) => unknown) =>
    git.isDraft
      ? null
      : select({ id: "chat", environmentId: "computer", projectId: "project", branch: "main" }),
}));
vi.mock("../state/query", () => ({
  useEnvironmentQuery: (query: unknown) => ({
    data:
      query === "status"
        ? {
            refName: git.noBranch ? null : "main",
            workingTree: { rootPath: "/repo", files: [], insertions: 0, deletions: 0 },
          }
        : null,
    error: null,
    refresh: () => {},
  }),
}));
vi.mock("~/state/session", async (original) => ({
  ...(await original<object>()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));
vi.mock("../state/vcs", async (original) => ({
  ...(await original<object>()),
  vcsEnvironment: {
    status: () => "status",
    listRefs: () => null,
    createRef: "create",
    switchRef: "switch",
  },
}));
vi.mock("../state/use-atom-command", () => ({
  useAtomCommand:
    (command: unknown, label: unknown) =>
    async ({ input }: { input: { refName: string } }) => {
      if (command === "create") git.created.push(input.refName);
      if (command === "switch") {
        git.switched.push(input.refName);
        await git.switching;
      }
      if (git.interrupt === command || git.interrupt === label)
        return AsyncResult.failure(Cause.interrupt());
      return AsyncResult.success({ refName: input.refName });
    },
}));

import { BranchToolbarBranchSelector } from "./BranchToolbarBranchSelector";
import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { useBranchSwitches } from "../state/branchSwitches";
import { toastManager } from "./ui/toast";

let root: Root;
let container: HTMLElement;
const field = () => document.querySelector<HTMLInputElement>("input[placeholder^='Search']")!;
const type = (text: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field(), text);
    field().dispatchEvent(new Event("input", { bubbles: true }));
  });
const enter = () =>
  act(async () => {
    field().dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );
  });
const answer = (query: string, ...names: string[]) =>
  act(async () => {
    git.answers[query] = names;
    git.version += 1;
    for (const listener of git.listeners) listener();
  });
const rows = () => [...document.querySelectorAll('[role="option"]')].map((row) => row.textContent);

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  git.answers = { "": ["main", "old-login"] };
  git.keptRefs = [];
  git.created = [];
  git.interrupt = null;
  git.namesHidden = false;
  git.isDraft = false;
  git.switching = null;
  git.moreFailed = false;
  git.noBranch = false;
  git.switched = [];
  git.chats = [];
  git.asked = [];
  git.goOn = true;
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  await act(async () =>
    root.render(
      <BranchToolbarBranchSelector
        environmentId={EnvironmentId.make("computer")}
        threadId={ThreadId.make("chat")}
        envLocked={false}
        startFromOrigin={false}
        onStartFromOriginChange={() => {}}
      />,
    ),
  );
  await act(async () => container.querySelector("button")!.click());
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("offers no new branch while it does not know yet which branches there are", async () => {
  await type("login");
  expect(rows()).toEqual([]);
  expect(document.body.textContent).toContain("Loading branches…");
  expect(document.body.textContent).not.toContain("No branches found.");
  await answer("login", "login-page", "old-login");
  expect(rows()).toEqual(["login-page", "old-login", 'Create new branch "login"']);
});

it("switches to the first match when Enter came before the branches did", async () => {
  await type("login");
  await enter();
  await answer("login", "login-page", "old-login");
  expect(git.created).toEqual([]);
  expect(git.switched).toEqual(["login-page"]);
});

it("does not pick a kept branch from the previous query when Enter is pressed after clearing to empty", async () => {
  await type("login");
  await answer("login", "login-page", "old-login");
  // Move highlight onto a visible result before clearing back to "".
  await act(async () => {
    field().dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
    );
  });
  // Simulate clearing back to "" while the unfiltered list is loading and kept refs remain visible.
  delete git.answers[""];
  git.keptRefs = ["login-page", "old-login"];
  await type("");
  await enter();
  expect(git.switched).toEqual([]);
  await answer("", "main", "old-login");
  expect(git.switched).toEqual([]);
});

it("still makes the branch typed when there is none like it", async () => {
  await type("brand new");
  await enter();
  expect(git.created).toEqual([]);
  await answer("brand-new");
  expect(git.created).toEqual(["brand-new"]);
});

it("offers no other branch while a sent chat's worktree is being made", async () => {
  // A switch would change the project's own checkout, not the worktree on its way.
  await act(async () =>
    root.render(
      <BranchToolbarBranchSelector
        key="creating"
        environmentId={EnvironmentId.make("computer")}
        threadId={ThreadId.make("chat")}
        envLocked
        effectiveEnvModeOverride="worktree"
        startFromOrigin={false}
        onStartFromOriginChange={() => {}}
      />,
    ),
  );
  await act(async () => container.querySelector("button")!.click());
  await act(async () =>
    [...document.querySelectorAll<HTMLElement>('[role="option"]')]
      .find((row) => row.textContent === "old-login")
      ?.click(),
  );
  expect(git.switched).toEqual([]);
  expect(field()).toBeNull();
});

it("forgets an Enter when the search goes on", async () => {
  await type("login");
  await enter();
  await type("login-p");
  await answer("login", "login-page");
  await answer("login-p", "login-page");
  expect([git.created, git.switched]).toEqual([[], []]);
});

it("says a branch's name was copied without showing it while names are hidden", async () => {
  git.namesHidden = true;
  const add = vi.spyOn(toastManager, "add").mockReturnValue("toast");
  await act(async () => {
    container
      .querySelector("button")!
      .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  });
  const toast = add.mock.calls[0]![0];
  expect(toast.title).toBe("Branch name copied");
  expect(renderToStaticMarkup(toast.description)).toBe("Branch hidden");
  add.mockRestore();
});

const pick = (branch: string) =>
  act(async () =>
    [...document.querySelectorAll<HTMLElement>('[role="option"]')]
      .find((row) => row.textContent === branch)!
      .click(),
  );
const chat = (title: string, status: string, over: Record<string, unknown> = {}) => ({
  id: title,
  title,
  environmentId: "computer",
  projectId: "project",
  worktreePath: null,
  runtime: { status },
  ...over,
});

it("asks before the files change under agents at work in the same folder", async () => {
  git.chats = [
    chat("Fix the login", "running"),
    chat("Done long ago", "idle"),
    chat("In a worktree", "running", { worktreePath: "/worktrees/one" }),
    chat("On another computer", "running", { environmentId: "tower" }),
  ];
  git.goOn = false;
  await pick("old-login");
  expect(git.asked).toEqual([
    "Switch to “old-login”?\nThe agent of “Fix the login” is working in this folder. The files change under it, and what it writes next lands on that branch.",
  ]);
  expect(git.switched).toEqual([]);

  git.chats.push(chat("Waits for an answer", "waiting"));
  git.goOn = true;
  await act(async () => container.querySelector("button")!.click());
  await pick("old-login");
  expect(git.asked[1]).toContain("agents of “Fix the login” and 1 more chat are working");
  expect(git.switched).toEqual(["old-login"]);
});

it("asks before Enter creates a branch under a working agent", async () => {
  git.chats = [chat("Nested work", "running", { worktreePath: "/repo/" })];
  git.goOn = false;
  await type("brand new");
  await enter();
  await answer("brand-new");
  expect(git.created).toEqual([]);
  expect(git.asked[0]).toContain("Nested work");
});

it("switches at once where no agent works in the folder", async () => {
  git.chats = [chat("Done long ago", "completed")];
  await pick("old-login");
  expect(git.asked).toEqual([]);
  expect(git.switched).toEqual(["old-login"]);
});

it("leaves a new chat where it was moved to while a branch was still being switched", async () => {
  const draftId = DraftId.make("draft");
  const on = (computer: string) => ({
    environmentId: EnvironmentId.make(computer),
    projectId: ProjectId.make("project"),
  });
  const store = useComposerDraftStore.getState();
  store.setLogicalProjectDraftThreadId("project", on("computer"), draftId, {
    threadId: ThreadId.make("chat"),
    branch: "main",
  });
  let switched = () => {};
  git.isDraft = true;
  git.switching = new Promise((resolve) => (switched = resolve));
  await act(async () =>
    root.render(
      <BranchToolbarBranchSelector
        key="draft"
        environmentId={EnvironmentId.make("computer")}
        threadId={ThreadId.make("chat")}
        draftId={draftId}
        envLocked={false}
        startFromOrigin={false}
        onStartFromOriginChange={() => {}}
      />,
    ),
  );
  await act(async () => container.querySelector("button")!.click());
  await act(async () =>
    [...document.querySelectorAll<HTMLElement>('[role="option"]')]
      .find((row) => row.textContent === "old-login")!
      .click(),
  );
  expect(git.switched).toEqual(["old-login"]);
  // A message sent now would start the agent in the old branch's files.
  expect([...useBranchSwitches.getState().switching]).toEqual(["computer:chat"]);
  // "Run on" is still open to a click while Git works.
  await act(async () => store.setDraftThreadContext(draftId, { projectRef: on("tower") }));
  await act(async () => switched());
  expect(useBranchSwitches.getState().switching.size).toBe(0);
  expect(store.getDraftSession(draftId)).toMatchObject({ environmentId: "tower", branch: null });
});

it("says why there are no more branches when the next ones could not be read", async () => {
  git.moreFailed = true;
  await answer("", "main", "old-login");
  expect(document.body.textContent).toContain("Tower isn't connected.");
});

it("asks for a branch while names are hidden and none is chosen", async () => {
  git.isDraft = true;
  git.noBranch = true;
  git.answers = { "": ["old-login"] };
  const show = (key: string) =>
    act(async () =>
      root.render(
        <BranchToolbarBranchSelector
          key={key}
          environmentId={EnvironmentId.make("computer")}
          threadId={ThreadId.make("chat")}
          envLocked={false}
          startFromOrigin={false}
          onStartFromOriginChange={() => {}}
        />,
      ),
    );
  await show("shown");
  expect(container.textContent).toBe("Select branch");
  git.namesHidden = true;
  await show("hidden");
  expect(container.textContent).toBe("Select branch");
});

it("keeps the typed branch and flags an unanswered creation", async () => {
  git.interrupt = "create";
  const add = vi.spyOn(toastManager, "add").mockReturnValue("toast");
  try {
    await type("garden notes");
    await enter();
    await answer("garden-notes");
    expect(git.created).toEqual(["garden-notes"]);
    await act(async () => container.querySelector("button")!.click());
    expect(field().value).toBe("garden notes");
    expect(add).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: "warning" }));
  } finally {
    add.mockRestore();
  }
});

it.each(["switch", "thread metadata update"] as const)(
  "warns once when the %s loses its reply and Git and the chat might disagree",
  async (action) => {
    git.interrupt = action;
    const add = vi.spyOn(toastManager, "add").mockReturnValue("toast");
    try {
      await pick("old-login");
      expect(git.switched).toEqual(["old-login"]);
      expect(add).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          type: "warning",
          description: expect.stringMatching(/branch.*folder/i),
        }),
      );
    } finally {
      add.mockRestore();
    }
  },
);
