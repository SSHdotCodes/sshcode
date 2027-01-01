// @vitest-environment jsdom
import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import { privacyLabel } from "@t3tools/client-runtime/privacy";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  actions: [] as {
    scope: { environmentId: string | null; cwd: string | null };
    input: { threadId?: string; action: string };
  }[],
  toasts: [] as {
    type?: string;
    title?: string;
    description?: string;
    data?: unknown;
    actionProps?: { onClick: () => void };
  }[],
  closedToasts: [] as string[],
  fails: false,
  interrupted: false,
  files: [] as string[],
  renames: 0,
  renamedFrom: {} as Record<string, string>,
  /** Of every file. */
  insertions: 1,
  branchChanges: undefined as object | undefined,
  hidden: false,
  progress: false,
  pushed: false,
  published: true,
  hasUpstream: true,
  aheadCount: 2,
  behindCount: 0,
  unfinishedWork: undefined as { kind: string; branch?: string } | undefined,
  conflicted: false,
  /** What stands in the chat's message box. */
  draft: "",
  pulls: [] as unknown[],
  /** Whether the server is new enough to undo a commit. */
  canUndo: true,
  refName: "main" as string | null,
  isDefaultRef: false,
  /** "checking" until the computer has said which hosts are signed in. */
  hosts: "ready" as "ready" | "checking" | "signed-out",
  opened: [] as unknown[],
  hasChanges: true,
  skippedCommit: false,
  workingFolder: null as string | null,
  confirmed: false,
  asked: [] as string[],
  createdRefs: [] as unknown[],
  createRef: async (request: unknown): Promise<unknown> => request,
  threadBranches: [] as unknown[],
  publish: async (): Promise<unknown> => undefined,
  scopes: new Set<string>(),
  primaryScopes: new Set<string>(),
}));

vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) =>
    atom === "vcs-state"
      ? state.progress
        ? {
            isRunning: true,
            operation: "run_change_request",
            currentLabel: "Running marble-hook...",
            lastOutputLine: "Checking marble/index.ts",
            phaseStartedAtMs: null,
            hookStartedAtMs: null,
          }
        : { isRunning: false }
      : atom === "config"
        ? { environment: { capabilities: { vcsUndoCommit: state.canUndo } } }
        : null,
}));
vi.mock("~/localApi", () => ({
  readLocalApi: () => ({
    dialogs: {
      confirm: async (question: string) => {
        state.asked.push(question);
        return state.confirmed;
      },
    },
  }),
}));
vi.mock("~/hooks/usePrivacyMode", () => ({
  usePrivacyMode: () => state.hidden,
  usePrivacyLabel: () => privacyLabel.bind(null, state.hidden),
  privateNameNow: (_kind: string, _id: string, name: string) => name,
}));
vi.mock("~/state/entities", () => ({
  readThreadShell: () => null,
  readThreadShells: () =>
    state.workingFolder
      ? [
          {
            environmentId: "environment",
            worktreePath: state.workingFolder,
            title: "Working agent",
            id: "busy",
            runtime: { status: "running" },
          },
        ]
      : [],
  useThreadProjectionPart: () => null,
  useThreadShellPart: (ref: { threadId: string }, select: (shell: unknown) => unknown) =>
    select({ branch: "main", id: ref.threadId }),
}));
vi.mock("~/state/session", () => ({
  useEnvironmentScope: (environmentId: unknown, scope: string) =>
    (environmentId === "environment" ? state.scopes : state.primaryScopes).has(scope),
  readEnvironmentScope: (environmentId: unknown, scope: string) =>
    (environmentId === "environment" ? state.scopes : state.primaryScopes).has(scope),
}));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: (command: unknown) => command }));
vi.mock("~/state/server", () => ({ serverEnvironment: { configValueAtom: () => "config" } }));
vi.mock("~/state/sourceControl", () => ({
  sourceControlEnvironment: { discovery: () => "hosts" },
}));
vi.mock("~/state/vcs", () => ({
  vcsEnvironment: {
    status: () => null,
    listRefs: () => null,
    createRef: (request: unknown) => state.createRef(request),
  },
  vcsActionManager: { stateAtom: () => "vcs-state" },
}));
vi.mock("~/state/threads", () => ({
  threadEnvironment: {
    updateMetadata: async (request: { input: { branch: string } }) => {
      state.threadBranches.push(request.input.branch);
      return AsyncResult.success(undefined);
    },
  },
}));
/** As in the app, a status that did not change is the same list again. */
const changedFiles = (() => {
  let last: { from: string[]; insertions: number; files: unknown[] } | undefined;
  return () => {
    if (last?.from !== state.files || last.insertions !== state.insertions) {
      const { insertions } = state;
      const files = state.files.map((path) => ({
        path,
        renamedFrom: state.renamedFrom[path],
        insertions: path.endsWith("/") ? 0 : insertions,
        deletions: 0,
        ...(state.conflicted ? { conflicted: true } : {}),
      }));
      last = { from: state.files, insertions, files };
    }
    return last.files;
  };
})();
vi.mock("~/state/query", () => ({
  useEnvironmentQuery: (atom: unknown) => ({
    isPending: atom === "hosts" && state.hosts === "checking",
    data:
      atom === "hosts" && state.hosts === "checking"
        ? null
        : {
            sourceControlProviders: [
              {
                kind: "github",
                label: "GitHub",
                status: "available",
                auth: {
                  status: state.hosts === "signed-out" ? "unauthenticated" : "authenticated",
                  account: Option.some("me"),
                  host: Option.none(),
                  detail: Option.none(),
                },
              },
            ],
            isRepo: true,
            refName: state.refName,
            isDefaultRef: state.isDefaultRef,
            hasPrimaryRemote: state.published,
            hasWorkingTreeChanges: state.hasChanges,
            hasUpstream: state.hasUpstream,
            aheadCount: state.aheadCount,
            behindCount: state.behindCount,
            ...(state.unfinishedWork ? { unfinishedWork: state.unfinishedWork } : {}),
            refs: [{ name: "feature/update", isRemote: false }],
            workingTree: {
              files: changedFiles(),
              renames: state.renames,
              insertions: state.insertions * state.files.length,
              deletions: 0,
            },
            branchChanges: state.branchChanges,
          },
    error: null,
  }),
}));
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => (target: unknown) => state.opened.push(target),
}));
vi.mock("~/composerDraftStore", () => ({
  useComposerDraftStore: Object.assign(
    (
      select: (store: {
        getDraftSession: () => null;
        getDraftThreadByRef: () => null;
        setDraftThreadContext: () => void;
      }) => unknown,
    ) =>
      select({
        getDraftSession: () => null,
        getDraftThreadByRef: () => null,
        setDraftThreadContext: () => {},
      }),
    {
      getState: () => ({
        getComposerDraft: () => ({ prompt: state.draft }),
        setPrompt: (_target: unknown, prompt: string) => {
          state.draft = prompt;
        },
      }),
    },
  ),
}));
vi.mock("~/lib/sourceControlActions", () => ({
  useSourceControlActionRunning: () => false,
  useVcsInitAction: () => ({}),
  useVcsPullAction: () => ({
    run: async (options: unknown) => {
      state.pulls.push(options);
      if (state.interrupted) return AsyncResult.failure(Cause.interrupt());
      return AsyncResult.failure(Cause.fail(new Error("Both sides changed a.ts.")));
    },
  }),
  useVcsUndoCommitAction: () => ({
    run: async () =>
      state.interrupted
        ? AsyncResult.failure(Cause.interrupt())
        : AsyncResult.success({ message: "Fix the login" }),
  }),
  useSourceControlPublishRepositoryAction: () => ({
    isAllowed: true,
    isPending: false,
    run: state.publish,
  }),
  useGitStackedAction: (scope: { environmentId: string | null; cwd: string | null }) => ({
    run: async (input: { featureBranch?: boolean; threadId?: string; action: string }) => {
      state.actions.push({ scope, input });
      if (state.interrupted) return AsyncResult.failure(Cause.interrupt());
      if (state.fails) return AsyncResult.failure(Cause.fail(new Error("The hook said no.")));
      return {
        _tag: "Success",
        value: {
          branch: { status: "skipped_not_requested" },
          commit: { status: state.skippedCommit ? "skipped_no_changes" : "created" },
          toast: {
            title: state.pushed ? "Pushed 1fb3 to marble-plan" : "Committed",
            description: state.pushed ? "Add marble/package.ts" : "Committed",
            cta: {
              kind: "run_action",
              label: "Push & create PR",
              action: { kind: "commit_push_pr" },
            },
          },
        },
      };
    },
  }),
}));
vi.mock("~/lib/utils", () => ({ cn: () => "", randomUUID: () => "action" }));
vi.mock("~/editorPreferences", () => ({ useOpenInPreferredEditor: () => () => {} }));
vi.mock("~/browser/useOpenLink", () => ({ useOpenLink: () => () => {} }));
vi.mock("~/lib/openPullRequestLink", () => ({ useOpenPrLink: () => () => {} }));
vi.mock("~/components/ui/toast", () => ({
  stackedThreadToast: (input: unknown) => input,
  toastManager: {
    add: (input: {
      type?: string;
      description?: string;
      actionProps?: { onClick: () => void };
    }) => {
      state.toasts.push(input);
      return `toast-${state.toasts.length}`;
    },
    update: () => {},
    close: (id: string) => state.closedToasts.push(id),
  },
}));
vi.mock("~/components/ui/dialog", () => ({
  Dialog: "Dialog",
  DialogDescription: "DialogDescription",
  DialogFooter: "DialogFooter",
  DialogHeader: "DialogHeader",
  DialogPanel: "DialogPanel",
  DialogPopup: "DialogPopup",
  DialogTitle: "DialogTitle",
}));
vi.mock("~/components/ui/group", () => ({ Group: "Group", GroupSeparator: "GroupSeparator" }));
vi.mock("~/components/ui/menu", () => ({
  Menu: "Menu",
  MenuDisabledItem: "MenuDisabledItem",
  MenuItem: "MenuItem",
  MenuItemLabel: "MenuItemLabel",
  MenuPopup: "MenuPopup",
  MenuTrigger: "MenuTrigger",
}));
vi.mock("~/components/ui/popover", () => ({
  Popover: "Popover",
  PopoverPopup: "PopoverPopup",
  PopoverTrigger: "PopoverTrigger",
}));
vi.mock("~/components/ui/tooltip", () => ({
  Tooltip: "Tooltip",
  TooltipPopup: "TooltipPopup",
  // A trigger without words of its own is the control it is put on.
  TooltipTrigger: (props: { render?: ReactNode; children?: ReactNode }) =>
    createElement("TooltipTrigger", props as object, props.children ?? props.render),
}));
vi.mock("~/components/ui/button", () => ({ Button: "button" }));
vi.mock("~/components/ui/checkbox", () => ({ Checkbox: "Checkbox" }));
vi.mock("~/components/ui/input", () => ({ Input: "Input" }));
vi.mock("~/components/ui/radio-group", () => ({ RadioGroup: "RadioGroup" }));
vi.mock("~/components/ui/scroll-area", () => ({ ScrollArea: "ScrollArea" }));
vi.mock("~/components/ui/spinner", () => ({ Spinner: "Spinner" }));
vi.mock("~/components/ui/textarea", () => ({ Textarea: "Textarea" }));
vi.mock("~/components/ui/toggle", () => ({ toggleVariants: () => "" }));
vi.mock("./AnimatedHeight", () => ({ AnimatedHeight: "AnimatedHeight" }));

import GitActionsControl from "./GitActionsControl";

import { createElement, memo, type ReactNode } from "react";
import { act, create } from "react-test-renderer";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

const renderers: ReturnType<typeof create>[] = [];
// ThreadDetailsPanel keeps this component mounted behind React.memo when threads change.
const MemoGitActionsControl = memo(GitActionsControl);
const props = (thread: string, cwd: string) => ({
  gitCwd: cwd,
  activeThreadRef: {
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make(thread),
  },
});

async function renderActions(thread: string, cwd: string) {
  let renderer!: ReturnType<typeof create>;
  await act(async () => {
    renderer = create(createElement(MemoGitActionsControl, props(thread, cwd)));
  });
  renderers.push(renderer);
  return renderer;
}

async function clickQuickAction(renderer: ReturnType<typeof create>) {
  const button = renderer.root
    .findAllByType("button")
    .find((button) => button.props.onClick && !button.props.disabled);
  expect(button).toBeDefined();
  await act(async () => {
    button!.props.onClick({});
  });
}

beforeEach(() => {
  state.scopes = new Set([AuthSourceControlWriteScope]);
  state.primaryScopes = new Set([AuthSourceControlWriteScope]);
  state.actions = [];
  state.toasts = [];
  state.closedToasts = [];
  state.hidden = false;
  state.progress = false;
  state.pushed = false;
  state.fails = false;
  state.interrupted = false;
  state.files = ["file.ts"];
  state.renames = 0;
  state.renamedFrom = {};
  state.insertions = 1;
  state.branchChanges = undefined;
  state.published = true;
  state.hasUpstream = true;
  state.aheadCount = 2;
  state.behindCount = 0;
  state.unfinishedWork = undefined;
  state.conflicted = false;
  state.draft = "";
  state.pulls = [];
  state.refName = "main";
  state.isDefaultRef = false;
  state.hosts = "ready";
  state.opened = [];
  state.hasChanges = true;
  state.skippedCommit = false;
  state.workingFolder = null;
  state.confirmed = false;
  state.asked = [];
  state.createdRefs = [];
  state.threadBranches = [];
  state.createRef = async (request) => {
    state.createdRefs.push(request);
    return AsyncResult.success({
      refName: (request as { input: { refName: string } }).input.refName,
    });
  };
});

afterEach(async () => {
  await act(async () => {
    for (const renderer of renderers.splice(0)) renderer.unmount();
  });
});

const words = (renderer: ReturnType<typeof create>) =>
  renderer.root
    .findAll((node) => typeof node.type === "string")
    .map((node) => node.children.filter((child) => typeof child === "string").join(""))
    .filter((text) => text !== "");

describe("Git action targets across thread navigation", () => {
  it.each([false, true])(
    "handles hook output and the live status with privacy %s",
    async (hidden) => {
      state.hidden = hidden;
      state.progress = true;
      const renderer = await renderActions("first", "/progress");
      const visible = [
        ...words(renderer),
        ...renderer.root
          .findAll((node) => node.props["aria-label"])
          .map((node) => node.props["aria-label"]),
      ].join(" ");
      if (hidden) {
        expect(visible).not.toContain("marble");
        expect(visible).toContain("Running");
      } else {
        expect(visible).toContain("Running marble-hook");
        expect(visible).toContain("Checking marble/index.ts");
      }
    },
  );

  it("keeps the branch and subject out of a retained push notice", async () => {
    state.pushed = true;
    const renderer = await renderActions("first", "/push");
    await clickQuickAction(renderer);
    expect(state.toasts.at(-1)).toMatchObject({
      title: "Pushed 1fb3 to marble-plan",
      description: "Add marble/package.ts",
      data: { whenNamesHidden: { title: "Pushed", description: "" } },
    });
  });

  it("runs a retained PR toast in the thread that produced it", async () => {
    const renderer = await renderActions("first", "/first");
    await clickQuickAction(renderer);
    const toast = state.toasts.find((toast) => toast.actionProps)!;
    expect(toast).toBeDefined();
    await act(async () => {
      renderer.update(createElement(MemoGitActionsControl, props("second", "/second")));
    });
    await act(async () => {
      toast.actionProps!.onClick();
    });
    expect(state.actions.at(-1)).toMatchObject({
      scope: { cwd: "/first" },
      input: { threadId: "first", action: "commit_push_pr" },
    });
  });

  it("runs the memoized panel button in the current thread after navigation", async () => {
    const renderer = await renderActions("first", "/first");
    for (const [thread, cwd] of [
      ["first", "/first"],
      ["second", "/second"],
      ["first", "/first"],
    ] as const) {
      await act(async () => {
        renderer.update(createElement(MemoGitActionsControl, props(thread, cwd)));
      });
      await clickQuickAction(renderer);
      expect(state.actions.at(-1)).toMatchObject({ scope: { cwd }, input: { threadId: thread } });
    }
  });
});

describe("what a failed action said", () => {
  it("goes once an action in the same folder works, not before and not elsewhere", async () => {
    const renderer = await renderActions("first", "/failing");
    state.fails = true;
    await clickQuickAction(renderer);
    expect(state.toasts.map((toast) => toast.type)).toEqual(["error"]);

    state.fails = false;
    await clickQuickAction(await renderActions("second", "/other"));
    expect(state.closedToasts).toEqual([]);

    await clickQuickAction(renderer);
    expect(state.closedToasts).toEqual(["toast-1"]);
  });

  it("is said once however often the same fails, each time with the newest reason", async () => {
    const renderer = await renderActions("first", "/failing-again");
    state.fails = true;
    await clickQuickAction(renderer);
    expect(state.closedToasts).toEqual([]);
    await clickQuickAction(renderer);
    expect(state.closedToasts).toEqual(["toast-1"]);
    await clickQuickAction(renderer);
    expect(state.toasts).toHaveLength(3);
    expect(state.closedToasts).toEqual(["toast-1", "toast-2"]);
  });
});

const undo = async (renderer: ReturnType<typeof create>) => {
  const item = renderer.root
    .findAll((node) => (node.type as unknown) === "MenuItem")
    .find((node) => words({ root: node } as never).includes("Undo commit"));
  await act(async () => item!.props.onClick());
};

describe("the commit dialog", () => {
  const openDialog = async (renderer: ReturnType<typeof create>) => {
    const item = renderer.root
      .findAll((node) => (node.type as unknown) === "MenuItem")
      .find((node) => node.findAll((part) => part.props.children === "Commit").length > 0);
    await act(async () => item!.props.onClick());
  };
  const isOpen = (renderer: ReturnType<typeof create>) =>
    renderer.root
      .findAll((node) => (node.type as unknown) === "Dialog")
      .some((dialog) => dialog.props.open);
  const field = (renderer: ReturnType<typeof create>) =>
    renderer.root.find((node) => (node.type as unknown) === "Textarea");
  const type = (renderer: ReturnType<typeof create>, value: string) =>
    act(async () => field(renderer).props.onChange({ target: { value } }));
  const press = (renderer: ReturnType<typeof create>, label: string) =>
    act(async () =>
      renderer.root
        .findAllByType("button")
        .find((button) => button.props.children === label)!
        .props.onClick(),
    );

  it("keeps branch, folder and file names out of a private commit and sends the real selection", async () => {
    state.hidden = true;
    state.refName = "marble-plan";
    state.files = ["marble/package.ts", "marble/assets/"];
    const renderer = await renderActions("first", "/private-commit");
    await openDialog(renderer);
    await press(renderer, "Edit");
    const visible = [
      ...words(renderer),
      ...renderer.root
        .findAll((node) => node.props["aria-label"])
        .map((node) => node.props["aria-label"]),
    ].join(" ");
    expect(visible).not.toMatch(/marble|package\.ts|assets/);
    expect(visible).toMatch(/Branch \w+/);
    expect(visible).toMatch(/Open File \w+ in editor/);
    expect(visible).toContain("1 file · 1 folder");
    await act(async () =>
      renderer.root
        .find((node) => node.props["aria-label"]?.startsWith("Folder "))
        .props.onCheckedChange(),
    );
    await press(renderer, "Commit");
    expect(state.actions.at(-1)?.input).toMatchObject({
      expectedBranch: "marble-plan",
      filePaths: ["marble/package.ts"],
    });
  });

  it("keeps the draft and the checkout until the person confirms Commit on new branch", async () => {
    state.scopes.add(AuthOrchestrationOperateScope);
    state.workingFolder = "/active";
    const renderer = await renderActions("first", "/active");
    await openDialog(renderer);
    await type(renderer, "My draft");
    await press(renderer, "Commit on new branch");
    expect(state.actions).toEqual([]);
    expect(state.asked[0]).toContain("Working agent");
    expect(isOpen(renderer)).toBe(true);
    expect(field(renderer).props.value).toBe("My draft");
    state.confirmed = true;
    await press(renderer, "Commit on new branch");
    expect(state.actions).toMatchObject([
      { input: { commitMessage: "My draft", featureBranch: true } },
    ]);
  });

  it("does not move a detached checkout out from under another chat", async () => {
    state.scopes.add(AuthOrchestrationOperateScope);
    state.workingFolder = "/detached";
    state.refName = null;
    await clickQuickAction(await renderActions("first", "/detached"));
    expect(state.actions).toEqual([]);
    expect(state.asked[0]).toContain("Working agent");
  });

  it("keeps an overlong message open for editing and commits the corrected text", async () => {
    state.scopes.add(AuthOrchestrationOperateScope);
    const renderer = await renderActions("first", "/long-message");
    await openDialog(renderer);
    const valid = "x".repeat(10_000);
    await type(renderer, valid + "y");
    for (const action of ["Commit", "Commit on new branch"]) {
      await press(renderer, action);
      expect(state.actions).toHaveLength(0);
      expect(isOpen(renderer)).toBe(true);
      expect(field(renderer).props.value).toBe(valid + "y");
      expect(words(renderer).join(" ")).toContain("10,000 characters");
    }
    await type(renderer, ` ${valid}\n`);
    await press(renderer, "Commit");
    expect(state.actions).toMatchObject([{ input: { commitMessage: valid } }]);
    expect(isOpen(renderer)).toBe(false);
  });

  it("keeps the draft and waits if a checkout changes under the commit dialog", async () => {
    const renderer = await renderActions("first", "/changed");
    await openDialog(renderer);
    state.refName = "chapter";
    await type(renderer, "Add the chapter");
    await press(renderer, "Commit");
    expect(state.actions).toHaveLength(0);
    expect(words(renderer).join(" ")).toContain("branch changed");
    expect(field(renderer).props.value).toBe("Add the chapter");
    state.refName = "main";
    await act(async () => {
      renderer.update(createElement(MemoGitActionsControl, props("first", "/changed")));
    });
    await press(renderer, "Commit");
    expect(state.actions).toMatchObject([
      { input: { expectedBranch: "main", commitMessage: "Add the chapter" } },
    ]);
  });

  it("says which message it kept when Undo finds an existing draft", async () => {
    const renderer = await renderActions("first", "/undo-with-draft");
    await openDialog(renderer);
    await type(renderer, "My next commit");
    const dialog = renderer.root.find(
      (node) => (node.type as unknown) === "Dialog" && node.props.open,
    );
    await act(async () => dialog.props.onOpenChange(false));
    await undo(renderer);
    expect(state.toasts.at(-1)).toMatchObject({
      title: "Commit undone",
      description: "Changes kept. Your draft message is unchanged.",
    });
    await openDialog(renderer);
    expect(field(renderer).props.value).toBe("My next commit");
  });

  it("keeps the message when another agent already committed the files", async () => {
    const renderer = await renderActions("first", "/skipped");
    await openDialog(renderer);
    await type(renderer, "Keep the review notes");
    state.skippedCommit = true;
    await press(renderer, "Commit");
    await openDialog(renderer);
    expect(field(renderer).props.value).toBe("Keep the review notes");
    state.skippedCommit = false;
    await press(renderer, "Commit");
    await openDialog(renderer);
    expect(field(renderer).props.value).toBe("");
  });

  it("warns once and keeps the message when a commit goes unanswered", async () => {
    state.interrupted = true;
    const renderer = await renderActions("first", "/interrupted");
    await openDialog(renderer);
    await type(renderer, "My changes");
    await press(renderer, "Commit");
    expect(state.toasts).toMatchObject([
      { type: "warning", description: expect.stringMatching(/commit/i) },
    ]);
    await openDialog(renderer);
    expect(field(renderer).props.value).toBe("My changes");
  });

  it("keeps the warning about an unanswered commit in its chat, until a commit works", async () => {
    state.interrupted = true;
    const renderer = await renderActions("first", "/unanswered-commit");
    await openDialog(renderer);
    await type(renderer, "My changes");
    await press(renderer, "Commit");
    expect(state.toasts[0]!.data).toMatchObject({ threadRef: { threadId: "first" } });
    state.interrupted = false;
    await openDialog(renderer);
    await press(renderer, "Commit");
    expect(state.closedToasts).toHaveLength(1);
  });

  it("still has the message after a hook refused the commit", async () => {
    const renderer = await renderActions("first", "/first");
    await openDialog(renderer);
    await type(renderer, "Fix the login");
    state.fails = true;
    await press(renderer, "Commit");
    expect(state.actions).toMatchObject([{ input: { commitMessage: "Fix the login" } }]);
    expect(isOpen(renderer)).toBe(false);
    await openDialog(renderer);
    expect(field(renderer).props.value).toBe("Fix the login");

    state.fails = false;
    await press(renderer, "Commit");
    await openDialog(renderer);
    expect(field(renderer).props.value).toBe("");
  });

  it.each(["message", "selection"])(
    "the quick action reopens a refused commit with its %s before running Git",
    async (draft) => {
      state.files = ["first.ts", "other.ts"];
      state.published = draft === "selection";
      state.hasUpstream = state.published;
      const renderer = await renderActions("first", `/refused-${draft}`);
      await openDialog(renderer);
      if (draft === "message") {
        await type(renderer, "Keep my words");
      } else {
        await press(renderer, "Edit");
        await act(async () =>
          renderer.root
            .find(
              (node) =>
                (node.type as unknown) === "Checkbox" && node.props["aria-label"] === "other.ts",
            )
            .props.onCheckedChange(),
        );
      }
      state.fails = true;
      await press(renderer, "Commit");
      state.fails = false;
      await clickQuickAction(renderer);
      expect(state.actions).toHaveLength(1);
      expect(isOpen(renderer)).toBe(true);
      if (draft === "message") expect(field(renderer).props.value).toBe("Keep my words");
      else expect(words(renderer)).toContain("Excluded");
      await press(renderer, "Commit");
      expect(state.actions[1]?.input).toMatchObject({
        action: "commit",
        ...(draft === "message" ? { commitMessage: "Keep my words" } : { filePaths: ["first.ts"] }),
      });
      await clickQuickAction(renderer);
      expect(state.actions).toHaveLength(3);
    },
  );

  it("still has the message after the details it sits in were closed", async () => {
    const renderer = await renderActions("first", "/first");
    await openDialog(renderer);
    await type(renderer, "Fix the login");
    state.fails = true;
    await press(renderer, "Commit");
    await act(async () => renderer.unmount());
    const again = await renderActions("first", "/first");
    await openDialog(again);
    expect(field(again).props.value).toBe("Fix the login");
    await press(again, "Cancel");
  });

  it("closes when another chat comes to the front, and offers it no message of the first", async () => {
    const renderer = await renderActions("first", "/first");
    await openDialog(renderer);
    await type(renderer, "Fix the login");
    await act(async () => {
      renderer.update(createElement(MemoGitActionsControl, props("second", "/second")));
    });
    expect(isOpen(renderer)).toBe(false);
    await openDialog(renderer);
    expect(field(renderer).props.value).toBe("");
  });

  it("edits matching files without changing the selection outside the filter", async () => {
    const rest = Array.from({ length: 12 }, (_, i) => `ui/page-${i}.ts`);
    state.files = ["api/index.ts", "api/query.ts", ...rest];
    const renderer = await renderActions("first", "/filter");
    await openDialog(renderer);
    await press(renderer, "Edit");
    const filter = (value: string) =>
      act(async () =>
        renderer.root
          .findByProps({ "aria-label": "Filter files" })
          .props.onChange({ target: { value } }),
      );
    await filter("API/");
    expect(words(renderer)).toContain("query.ts");
    expect(words(renderer)).not.toContain("page-0.ts");
    await act(async () =>
      renderer.root.findByProps({ "aria-label": "Matching files" }).props.onCheckedChange(),
    );
    await filter("missing");
    expect(words(renderer)).toContain("No matching files");
    await filter("");
    expect(words(renderer)).toContain("page-0.ts");
    await press(renderer, "Commit");
    expect(state.actions.at(-1)?.input).toMatchObject({ filePaths: rest });
  });

  it("names a new folder like a file, apart from where it is", async () => {
    state.files = ["docs/", "packages/app/new/", "a.ts"];
    const renderer = await renderActions("first", "/folders");
    await openDialog(renderer);
    const places = renderer.root
      .findAll((node) => (node.type as unknown) === "bdi")
      .map((node) => node.children.join(""));
    expect(places).toEqual(["", "packages/app/", ""]);
    expect(words(renderer)).toContain("docs/");
    expect(words(renderer)).toContain("1 file · 2 folders");
    await press(renderer, "Edit");
    await act(async () =>
      renderer.root.findByProps({ "aria-label": "docs/" }).props.onCheckedChange(),
    );
    expect(words(renderer)).toContain("2 of 3 selected");
  });

  it("counts a rename once and keeps both paths selectable", async () => {
    state.files = ["old.ts", "new.ts"];
    state.renames = 1;
    const renderer = await renderActions("first", "/rename");
    await openDialog(renderer);
    expect(words(renderer)).toContain("1 file · 1 renamed");
    await press(renderer, "Edit");
    await act(async () =>
      renderer.root.findByProps({ "aria-label": "old.ts" }).props.onCheckedChange(),
    );
    expect(words(renderer)).toContain("1 of 2 selected");
    await press(renderer, "Commit");
    expect(state.actions.at(-1)?.input).toMatchObject({ filePaths: ["new.ts"] });
  });

  it("counts each selected or excluded rename once, also while filtering", async () => {
    state.files = ["old.ts", "new.ts", ...Array.from({ length: 7 }, (_, i) => `file-${i}.ts`)];
    state.renames = 1;
    state.renamedFrom = { "new.ts": "old.ts" };
    const renderer = await renderActions("first", "/rename-selection");
    await openDialog(renderer);
    await press(renderer, "Edit");
    const toggle = (name: string) =>
      act(async () => renderer.root.findByProps({ "aria-label": name }).props.onCheckedChange());
    await toggle("file-0.ts");
    expect(words(renderer)).toContain("7 of 8 selected");
    await act(async () =>
      renderer.root
        .findByProps({ "aria-label": "Filter files" })
        .props.onChange({ target: { value: ".ts" } }),
    );
    expect(words(renderer)).toContain("7 of 8 selected");
    await toggle("old.ts");
    expect(words(renderer)).toContain("7 of 9 paths selected");
    await toggle("new.ts");
    expect(words(renderer)).toContain("6 of 8 selected");
    await press(renderer, "Commit");
    expect(state.actions.at(-1)?.input).toMatchObject({ filePaths: state.files.slice(3) });
  });

  it("does not count a whole new folder as one file", async () => {
    state.files = ["docs/"];
    const renderer = await renderActions("first", "/only-folder");
    await openDialog(renderer);
    expect(words(renderer)).toContain("1 folder");
  });

  it("labels a partial line total while a new folder is included in a commit", async () => {
    state.files = ["new/", "tracked.ts"];
    const renderer = await renderActions("first", "/mixed");
    await openDialog(renderer);
    expect(words(renderer)).toContain("Tracked lines");
    expect(words(renderer)).toContain("+1");
    await press(renderer, "Edit");
    await act(async () =>
      renderer.root.findByProps({ "aria-label": "new/" }).props.onCheckedChange(),
    );
    expect(words(renderer)).not.toContain("Tracked lines");
    expect(words(renderer)).toContain("+1");
  });

  it("leaves the list of files alone while the message is typed", async () => {
    state.files = ["a.ts", "b.ts", "c.ts"];
    const renderer = await renderActions("first", "/typing");
    await openDialog(renderer);
    const list = () => renderer.root.findAllByType("ScrollArea" as never)[0]!.props;
    for (const chosen of [false, true]) {
      if (chosen) {
        await press(renderer, "Edit");
        await act(async () =>
          renderer.root.findByProps({ "aria-label": "b.ts" }).props.onCheckedChange(),
        );
      }
      const before = list();
      await type(renderer, `Fix ${chosen}`);
      expect(field(renderer).props.value).toBe(`Fix ${chosen}`);
      expect(list()).toBe(before);
    }
  });

  it("commits with Cmd+Enter from the message, once", async () => {
    const renderer = await renderActions("first", "/first");
    await openDialog(renderer);
    await type(renderer, "Fix the login");
    const before = state.actions.length;
    const enter = (held: object) =>
      act(async () =>
        field(renderer).props.onKeyDown({
          key: "Enter",
          nativeEvent: {},
          preventDefault() {},
          ...held,
        }),
      );
    await enter({});
    await enter({ metaKey: true, repeat: true });
    await enter({ metaKey: true, nativeEvent: { isComposing: true } });
    await enter({ ctrlKey: true, keyCode: 229 });
    expect(state.actions).toHaveLength(before);
    expect(isOpen(renderer)).toBe(true);
    await enter({ metaKey: true });
    expect(isOpen(renderer)).toBe(false);
    expect(state.actions).toHaveLength(before + 1);
    expect(state.actions.at(-1)?.input).toMatchObject({ commitMessage: "Fix the login" });
  });

  it("does not commit a file that an agent makes after some were chosen", async () => {
    state.files = ["a.ts", "b.ts"];
    const renderer = await renderActions("first", "/first");
    const tick = (path: string) =>
      act(async () =>
        renderer.root
          .find(
            (node) => (node.type as unknown) === "Checkbox" && node.props["aria-label"] === path,
          )
          .props.onCheckedChange(),
      );
    await openDialog(renderer);
    await press(renderer, "Edit");
    await tick("b.ts");
    state.files = ["a.ts", "b.ts", "c.ts"];
    await type(renderer, "Only a");
    await press(renderer, "Commit");
    expect(state.actions.at(-1)?.input).toMatchObject({ filePaths: ["a.ts"] });

    // With every file wanted, the new one is as well.
    await openDialog(renderer);
    await press(renderer, "Commit");
    expect(state.actions.at(-1)?.input).not.toHaveProperty("filePaths");

    await openDialog(renderer);
    await press(renderer, "Edit");
    await tick("All files");
    await tick("c.ts");
    await press(renderer, "Commit");
    expect(state.actions.at(-1)?.input).toMatchObject({ filePaths: ["c.ts"] });
  });

  it.each(["Commit", "Commit on new branch"])(
    "%s keeps a selection even if an excluded file disappears before the click",
    async (action) => {
      state.scopes.add(AuthOrchestrationOperateScope);
      state.files = ["notes.md", "draft.md"];
      const renderer = await renderActions("first", "/selection");
      await openDialog(renderer);
      await press(renderer, "Edit");
      await act(async () =>
        renderer.root
          .find(
            (node) =>
              (node.type as unknown) === "Checkbox" && node.props["aria-label"] === "draft.md",
          )
          .props.onCheckedChange(),
      );
      // The agent moves draft.md away, then puts it back before Git reads the folder.
      state.files = ["notes.md"];
      await type(renderer, "Only notes");
      await press(renderer, action);
      expect(state.actions.at(-1)?.input).toMatchObject({ filePaths: ["notes.md"] });
    },
  );

  it("still leaves out the files that were left out when a hook refused the commit", async () => {
    state.files = ["a.ts", "b.ts"];
    const renderer = await renderActions("first", "/first");
    await openDialog(renderer);
    await press(renderer, "Edit");
    await act(async () =>
      renderer.root
        .find(
          (node) => (node.type as unknown) === "Checkbox" && node.props["aria-label"] === "b.ts",
        )
        .props.onCheckedChange(),
    );
    state.fails = true;
    await press(renderer, "Commit");
    await openDialog(renderer);
    expect(words(renderer)).toContain("Excluded");
    state.fails = false;
    await press(renderer, "Commit");
    expect(state.actions.map(({ input }) => input)).toEqual([
      expect.objectContaining({ filePaths: ["a.ts"] }),
      expect.objectContaining({ filePaths: ["a.ts"] }),
    ]);

    // Committed, the choice has done its work; so it has once its files are gone.
    await openDialog(renderer);
    expect(words(renderer)).not.toContain("Excluded");
    await press(renderer, "Cancel");
  });

  it("shows no +0 / -0 for a file that only has another name or mode", async () => {
    state.files = ["run.sh", "new-name.ts"];
    const renderer = await renderActions("first", "/first");
    await openDialog(renderer);
    expect(words(renderer)).toContain("+1");
    state.insertions = 0;
    await type(renderer, "Rename");
    expect(words(renderer)).toContain("new-name.ts");
    expect(words(renderer).filter((text) => /^[+-]\d/.test(text))).toEqual([]);
  });
});

describe("the Changes row", () => {
  it("counts files that changed without a changed line instead of saying None", async () => {
    state.insertions = 0;
    let renderer!: ReturnType<typeof create>;
    const show = (branchChanges: object | undefined) =>
      act(async () => {
        state.branchChanges = branchChanges;
        const key = JSON.stringify(branchChanges);
        const element = createElement(GitActionsControl, {
          ...props("first", "/first"),
          displayMode: "panel",
          onOpenChanges: () => {},
          key,
        });
        if (renderer) renderer.update(element);
        else renderer = create(element);
        renderers[0] = renderer;
      });
    const lines = { baseRef: "main", insertions: 0, deletions: 0 };
    // An older server does not count them, but it lists the ones that are not committed.
    await show(lines);
    expect(words(renderer)).toContain("1 file");
    await show({ ...lines, files: 3 });
    expect(words(renderer)).toContain("3 files");
    await show({ ...lines, files: 0 });
    expect(words(renderer)).toContain("None");
  });
});

describe("the publish dialog", () => {
  it("copies the actual repository owner but keeps the prefill read-only and masked", async () => {
    state.hidden = true;
    state.published = false;
    const renderer = await renderActions("first", "/private-publish");
    const repository = renderer.root.findByProps({ id: "publish-repository-path" });
    expect(repository.props.value).toMatch(/^Project \w+$/);
    expect(repository.props.readOnly).toBe(true);
    const setData = vi.fn();
    repository.props.onCopy({ preventDefault: vi.fn(), clipboardData: { setData } });
    expect(setData).toHaveBeenCalledWith("text/plain", "me/");
  });

  const preparePublish = async () => {
    state.published = false;
    let finish!: (result: unknown) => void;
    state.publish = () => new Promise((resolve) => (finish = resolve));
    const renderer = await renderActions("first", "/first");
    const labelled = (text: string) =>
      renderer.root
        .findAll((node) => node.props.onClick !== undefined)
        .find((node) => node.findAll((part) => part.props.children === text).length > 0)!;
    const openDialog = () =>
      renderer.root
        .findAll((node) => (node.type as unknown) === "Dialog")
        .find((dialog) => dialog.props.open);
    const publish = async () => {
      await act(async () => labelled("Publish repository…").props.onClick());
      await act(async () => labelled("Next").props.onClick());
      await act(async () =>
        renderer.root
          .find((node) => node.props.id === "publish-repository-path")
          .props.onChange({ target: { value: "me/repo" } }),
      );
      await act(async () => labelled("Publish").props.onClick());
    };
    return { renderer, labelled, openDialog, publish, finish: (result: unknown) => finish(result) };
  };

  it("warns once when publishing may already have created a repository", async () => {
    const { renderer, publish, finish } = await preparePublish();
    await publish();
    await act(async () => finish(AsyncResult.failure(Cause.interrupt())));
    expect(state.toasts).toMatchObject([
      { type: "warning", description: expect.stringMatching(/repository/i) },
    ]);
    expect(
      renderer.root.find((node) => node.props.id === "publish-repository-path").props.value,
    ).toBe("me/repo");
  });

  it("says that a repository was published also when the dialog was closed meanwhile", async () => {
    const { renderer, labelled, openDialog, publish, finish } = await preparePublish();
    const published = AsyncResult.success({
      status: "pushed",
      branch: "main",
      remoteName: "origin",
      repository: { nameWithOwner: "me/repo", url: "https://github.com/me/repo" },
    });

    await publish();
    await act(async () => openDialog()!.props.onOpenChange(false));
    await act(async () => finish(published));
    expect(state.toasts).toMatchObject([
      {
        type: "success",
        title: "Repository published",
        description: "me/repo",
        data: { whenNamesHidden: { description: "" } },
      },
    ]);

    // Open, the dialog says it itself.
    await publish();
    await act(async () => finish(published));
    expect(state.toasts).toHaveLength(1);
    expect(labelled("Done")).toBeDefined();

    // While it fades out it still says so, instead of going back to its first step.
    await act(async () => labelled("Done").props.onClick());
    expect(openDialog()).toBeUndefined();
    expect(words(renderer)).toContain("Repository published");
    await act(async () => labelled("Publish repository…").props.onClick());
    expect(words(renderer)).not.toContain("Repository published");
    expect(labelled("Next")).toBeDefined();
  });

  it("starts at private again after a public one was cancelled", async () => {
    state.published = false;
    const renderer = await renderActions("first", "/first");
    const find = (prop: string, value: string) =>
      renderer.root.findAll((node) => node.props[prop] === value)[0]!;
    const setOpen = (open: boolean) =>
      act(async () => {
        renderer.root
          .findAll((node) => (node.type as unknown) === "Dialog")
          .find((dialog) => dialog.findAllByProps({ id: "publish-repository-path" }).length > 0)!
          .props.onOpenChange(open);
      });
    const visibility = () => find("aria-labelledby", "publish-visibility-cards-label").props;

    await setOpen(true);
    await act(async () => visibility().onValueChange("public"));
    expect(visibility().value).toBe("public");
    await setOpen(false);
    await setOpen(true);
    expect(visibility().value).toBe("private");
  });
});

describe("a host that is not signed in", () => {
  const openPublish = (renderer: ReturnType<typeof create>) =>
    act(async () =>
      renderer.root
        .findAll((node) => (node.type as unknown) === "MenuItem")
        .find(
          (node) => node.findAll((part) => part.props.children === "Publish repository…").length,
        )!
        .props.onClick(),
    );

  it("opens the settings of the computer the folder is on", async () => {
    state.published = false;
    state.hosts = "signed-out";
    const renderer = await renderActions("first", "/first");
    await openPublish(renderer);
    const setup = renderer.root
      .findAll((node) => (node.type as unknown) === "TooltipTrigger")
      .map((node) => node.props.render)
      .find((element) => element?.props.children === "Setup Required")!;
    await act(async () => setup.props.onClick({ preventDefault() {}, stopPropagation() {} }));
    expect(state.opened).toEqual([
      { to: "/settings/source-control", search: { machine: "environment" } },
    ]);
  });

  it("does not ask to set up a host while it still asks which are signed in", async () => {
    state.published = false;
    state.hosts = "checking";
    const renderer = await renderActions("first", "/first");
    await openPublish(renderer);
    expect(words(renderer)).toContain("Checking…");
    expect(words(renderer)).not.toContain("Setup Required");
  });
});

describe("commits already made on the default branch", () => {
  const toFeatureBranch = async (renderer: ReturnType<typeof create>) => {
    await clickQuickAction(renderer);
    const button = renderer.root
      .findAllByType("button")
      .find((node) => words({ root: node } as never).includes("Use a new branch"));
    expect(button).toBeDefined();
    await act(async () => button!.props.onClick({}));
  };
  beforeEach(() => {
    state.scopes = new Set([AuthSourceControlWriteScope, AuthOrchestrationOperateScope]);
    state.isDefaultRef = true;
  });

  it("does not push or create a branch if the checkout changed during confirmation", async () => {
    state.hasChanges = false;
    const renderer = await renderActions("thread", "/repo");
    await clickQuickAction(renderer);
    state.refName = "chapter";
    state.isDefaultRef = false;
    await act(async () => {
      renderer.update(createElement(MemoGitActionsControl, props("thread", "/repo")));
    });
    for (const label of ["Push to main", "Use a new branch"]) {
      const button = renderer.root
        .findAllByType("button")
        .find((node) => node.props.children === label)!;
      await act(async () => button.props.onClick({}));
    }
    expect(state.actions).toEqual([]);
    expect(state.createdRefs).toEqual([]);
    expect(words(renderer).join(" ")).toContain("branch changed");
  });

  it("stops a pending commit and push after its remote is removed", async () => {
    const renderer = await renderActions("thread", "/repo");
    await clickQuickAction(renderer);
    state.hasUpstream = false;
    state.published = false;
    await act(async () => {
      renderer.update(createElement(MemoGitActionsControl, props("thread", "/repo")));
    });
    const confirm = renderer.root
      .findAllByType("button")
      .find((node) => node.props.children === "Commit & push to main")!;
    await act(async () => confirm.props.onClick({}));
    expect(state.actions).toHaveLength(0);
    expect(words(renderer).join(" ")).toContain("no remote to push to");
  });

  it("does not widen a commit while waiting for confirmation on the default branch", async () => {
    state.files = ["reviewed.ts", "folder/"];
    const renderer = await renderActions("thread", "/repo");
    await clickQuickAction(renderer);
    state.files = [...state.files, "late.txt"];
    await act(async () => {
      renderer.update(createElement(MemoGitActionsControl, props("thread", "/repo")));
    });
    const confirm = renderer.root
      .findAllByType("button")
      .find((node) => node.props.children === "Commit & push to main")!;
    await act(async () => confirm.props.onClick({}));
    expect(state.actions).toMatchObject([
      { input: { action: "commit_push", reviewedPaths: ["reviewed.ts", "folder/"] } },
    ]);
  });

  it.each([true, false])("asks before Use a new branch with changes %s", async (hasChanges) => {
    state.hasChanges = hasChanges;
    state.workingFolder = "/active";
    await toFeatureBranch(await renderActions("thread", "/active"));
    expect(state.actions).toEqual([]);
    expect(state.createdRefs).toEqual([]);
    expect(state.asked[0]).toContain("Working agent");
  });

  it("go to a new branch, which the server only makes itself when there is something to commit", async () => {
    state.hasChanges = false;
    const renderer = await renderActions("thread", "/repo");
    await toFeatureBranch(renderer);

    expect(state.createdRefs).toEqual([
      {
        environmentId: "environment",
        input: {
          cwd: "/repo",
          refName: "feature/update-2",
          switchRef: true,
          expectedBranch: "main",
        },
      },
    ]);
    expect(state.threadBranches).toEqual(["feature/update-2"]);
    expect(state.actions[0]?.input).toMatchObject({ expectedBranch: "feature/update-2" });
    expect(state.actions.map(({ input }) => input)).toEqual([
      expect.not.objectContaining({ featureBranch: true }),
    ]);
  });

  it("says the push never started if branch creation went unanswered", async () => {
    state.hasChanges = false;
    state.createRef = async () => AsyncResult.failure(Cause.interrupt());
    await toFeatureBranch(await renderActions("thread", "/interrupted-branch"));
    expect(state.actions).toEqual([]);
    expect(state.toasts).toMatchObject([
      { type: "warning", description: expect.stringMatching(/branch.*push/i) },
    ]);
  });

  it("stay where they are, with the reason, when the branch cannot be made", async () => {
    state.hasChanges = false;
    state.createRef = async () => AsyncResult.failure(Cause.fail(new Error("Disk full.")));
    await toFeatureBranch(await renderActions("thread", "/repo"));

    expect(state.actions).toEqual([]);
    expect(state.toasts).toEqual([
      expect.objectContaining({ type: "error", title: "Could not make the branch" }),
    ]);
  });

  it("leave the branch to the server when files are committed with them", async () => {
    await toFeatureBranch(await renderActions("thread", "/repo"));

    expect(state.createdRefs).toEqual([]);
    expect(state.actions.map(({ input }) => input)).toEqual([
      expect.objectContaining({ featureBranch: true, expectedBranch: "main" }),
    ]);
  });

  it("keeps its question on screen while it fades out", async () => {
    const renderer = await renderActions("thread", "/repo");
    await clickQuickAction(renderer);
    const title = () => words(renderer).filter((text) => /default branch\?$/.test(text));
    expect(title()).toEqual(["Commit & push to default branch?"]);
    const abort = renderer.root
      .findAllByType("button")
      .find((node) => words({ root: node } as never).includes("Cancel"))!;
    await act(async () => abort.props.onClick());
    expect(title()).toEqual(["Commit & push to default branch?"]);
  });
});

describe("what comes after a finished action", () => {
  const panel = async () => {
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(
        createElement(MemoGitActionsControl, { ...props("next", "/next"), displayMode: "panel" }),
      );
    });
    renderers.push(renderer);
    return renderer;
  };

  const again = (renderer: ReturnType<typeof create>) =>
    act(async () => {
      const element = { ...props("next", "/next"), displayMode: "panel" as const, compact: false };
      renderer.update(createElement(MemoGitActionsControl, element));
    });

  it("can be clicked at once, with what was done below it", async () => {
    state.hasUpstream = false;
    const renderer = await panel();
    await clickQuickAction(renderer);
    state.hasChanges = false;
    await again(renderer);
    expect(words(renderer)).toContain("Push & create PR");
    expect(words(renderer)).toContain("Committed · Committed");
    await clickQuickAction(renderer);
    expect(state.actions.map(({ input }) => input.action)).toEqual(["commit_push_pr", "create_pr"]);
  });

  it("is only what was done when nothing is left to do", async () => {
    const renderer = await panel();
    await clickQuickAction(renderer);
    state.hasChanges = false;
    state.aheadCount = 0;
    await again(renderer);
    expect(words(renderer)).toContain("Committed");
    expect(words(renderer)).not.toContain("Committed · Committed");
  });
});

describe("undoing the last commit", () => {
  const messages = () =>
    state.actions.map(({ input }) => (input as { commitMessage?: string }).commitMessage);

  it("warns before Undo could target a second commit", async () => {
    state.interrupted = true;
    await undo(await renderActions("thread", "/interrupted-undo"));
    expect(state.toasts).toMatchObject([
      { type: "warning", description: expect.stringMatching(/commit/i) },
    ]);
  });

  it("gives its message to the next commit, and to that one only", async () => {
    const renderer = await renderActions("undone", "/undone");
    await undo(renderer);
    expect(state.toasts.at(-1)).toMatchObject({ type: "success", title: "Commit undone" });
    // A refused commit gives nothing away.
    state.fails = true;
    await clickQuickAction(renderer);
    state.fails = false;
    await clickQuickAction(renderer);
    await clickQuickAction(renderer);
    expect(messages()).toEqual(["Fix the login", "Fix the login", undefined]);
  });

  it("is not offered by a computer that cannot do it yet", async () => {
    state.canUndo = false;
    const renderer = await renderActions("undone", "/undone");
    state.canUndo = true;
    expect(words(renderer)).toContain("Commit");
    expect(words(renderer)).not.toContain("Undo commit");
  });
});

describe("Git work the window cannot finish by itself", () => {
  beforeEach(() => {
    // Writing into the message box needs only what sending a message needs.
    state.scopes = new Set([AuthOrchestrationOperateScope, AuthSourceControlWriteScope]);
  });

  it("goes after what already stands in the message box, once, and nothing is committed", async () => {
    state.unfinishedWork = { kind: "merge", branch: "sort-orders" };
    state.conflicted = true;
    state.files = ["src/orders.ts"];
    state.draft = "And fix the title.\n";
    const renderer = await renderActions("thread", "/repo");
    expect(words(renderer)).toContain("Resolve conflicts");
    await clickQuickAction(renderer);
    expect(state.draft).toMatch(/^And fix the title\.\n\nThe merge of `sort-orders` /);
    const asked = state.draft;
    await clickQuickAction(renderer);
    expect(state.draft).toBe(asked);
    expect(state.actions).toEqual([]);
  });

  it("takes the remote's commits in also while there are changes to commit", async () => {
    state.behindCount = 3;
    state.aheadCount = 0;
    const renderer = await renderActions("thread", "/repo");
    const item = renderer.root
      .findAll((node) => (node.type as unknown) === "MenuItem")
      .find((node) => words({ root: node } as never).includes("Pull 3 commits"));
    await act(async () => item!.props.onClick());
    expect(state.pulls).toEqual([{ joinDiverged: false }]);
    expect(state.actions).toEqual([]);
  });

  it("warns once if sync may already have merged changes", async () => {
    state.interrupted = true;
    state.hasChanges = false;
    state.behindCount = 1;
    await clickQuickAction(await renderActions("thread", "/interrupted-sync"));
    expect(state.pulls).toEqual([{ joinDiverged: true }]);
    expect(state.toasts).toMatchObject([
      { type: "warning", description: expect.stringMatching(/branch/i) },
    ]);
  });

  it("joins a branch with its remote, and offers the agent where Git cannot", async () => {
    state.hasChanges = false;
    state.behindCount = 1;
    await clickQuickAction(await renderActions("thread", "/repo"));
    expect(state.pulls).toEqual([{ joinDiverged: true }]);
    const toast = state.toasts.at(-1)!;
    expect(toast).toMatchObject({
      title: "Could not sync the branch",
      description: "Both sides changed a.ts.",
      data: { whenNamesHidden: { description: "Error details hidden." } },
    });
    expect(state.draft).toBe("");
    await act(async () => toast.actionProps!.onClick());
    expect(state.draft).toContain("Do not force-push");
  });
});
