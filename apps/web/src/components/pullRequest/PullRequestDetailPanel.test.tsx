import { GitManagerError, SourceControlProviderKind } from "@t3tools/contracts";
import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  type ScopedThreadRef,
  type ScopedProjectRef,
  type PullRequestDetailView,
  PullRequestOperationError,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { EnvironmentRpcUnavailableError } from "@t3tools/client-runtime/rpc";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { act, type ReactNode, type ReactElement, type ComponentProps } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";

const { live, newThread, prepareThread, refresh, refreshStack, runCommand, Wrapper, Trigger } =
  vi.hoisted(() => ({
    live: { hidden: false, refresh: () => {} },
    refreshStack: vi.fn(),
    runCommand: vi.fn(),
    newThread: vi.fn(),
    prepareThread: vi.fn(),
    refresh: vi.fn(),
    Wrapper: ({ children }: { children?: ReactNode }) => children,
    Trigger: ({ children, render }: { children?: ReactNode; render?: ReactElement }) => (
      <>
        {render}
        {children}
      </>
    ),
  }));
vi.mock("~/state/session", async (original) => ({
  ...(await original<typeof import("~/state/session")>()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => [] }));
vi.mock("~/state/server", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    primaryServerKeybindingsAtom: {},
    serverEnvironment: { settingsValueAtom: () => Atom.make(null) },
  };
});
vi.mock("~/state/entities", () => ({ useProjects: () => [], useServerConfigs: () => new Map() }));
vi.mock("~/state/environments", () => ({
  useEnvironments: () => ({ environments: [] }),
  usePrimaryEnvironmentId: () => EnvironmentId.make("env-1"),
}));
vi.mock("~/hooks/useSettings", () => ({
  useEnvironmentSettings: () => undefined,
  useClientSettings: (select: (settings: typeof DEFAULT_CLIENT_SETTINGS) => unknown) =>
    select({ ...DEFAULT_CLIENT_SETTINGS, screenRecordingPrivacy: live.hidden }),
  useClientSettingsHydrated: () => true,
}));
vi.mock("~/hooks/useLiveRefresh", () => ({
  useLiveRefresh: (read: () => void) => {
    live.refresh = read;
  },
}));
vi.mock("~/hooks/useHandleNewThread", () => ({ useNewThreadHandler: () => newThread }));
vi.mock("~/lib/sourceControlActions", () => ({
  usePreparePullRequestThreadAction: () => ({ run: prepareThread, isAllowed: true, error: null }),
}));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => runCommand }));
vi.mock("~/state/pullRequests", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/pullRequests")>()),
  pullRequestEnvironment: {
    detail: () => "detail",
    activity: () => "activity",
    // The header menu reads the stored guide to label "Write guide" or "Rewrite guide".
    reviewGuide: () => "review-guide",
    generateReviewGuide: { permissionAtom: () => "generate-review-guide" },
  },
  usePullRequestTurnRefresh: () => 0,
  useSharedPullRequestSummary: () => null,
}));
vi.mock("~/state/vcs", () => ({ vcsEnvironment: { listRefs: () => null } }));
vi.mock("~/state/query", () => ({
  useEnvironmentQuery: (query: string) => ({
    data: query === "detail" ? currentDetail : null,
    isPending: false,
    isSuccess: true,
    error: query === "detail" ? refreshError : null,
    refresh,
  }),
}));
vi.mock("~/state/usePullRequestStack", () => ({
  usePullRequestStack: () => ({
    data: null,
    isSuccess: true,
    isPending: false,
    isFresh: true,
    error: null,
    refresh: refreshStack,
  }),
}));
vi.mock("../ui/toast", () => ({ toastManager: { add: vi.fn(), update: vi.fn() } }));
// Keep the comment form in the test renderer instead of a browser portal.
vi.mock("../ui/popover", async (original) => {
  const actual = await original<typeof import("../ui/popover")>();
  return {
    ...actual,
    PopoverPopup: (props: ComponentProps<typeof actual.PopoverPopup>) =>
      props["aria-label"] === "Pull request composer" ? (
        props.children
      ) : (
        <actual.PopoverPopup {...props} />
      ),
  };
});
vi.mock("../ui/tooltip", () => ({
  TooltipProvider: Wrapper,
  Tooltip: Wrapper,
  TooltipTrigger: Trigger,
  TooltipPopup: () => null,
}));
vi.mock("../ui/menu", () => ({
  Menu: Wrapper,
  MenuPopup: Wrapper,
  MenuTrigger: Trigger,
  MenuItem: "button",
  MenuRadioGroup: Wrapper,
  MenuRadioItem: "button",
  MenuSeparator: () => null,
  MenuShortcut: () => null,
}));
vi.mock("../ui/alert-dialog", () => ({
  AlertDialog: () => null,
  AlertDialogPopup: Wrapper,
  AlertDialogHeader: Wrapper,
  AlertDialogTitle: Wrapper,
  AlertDialogDescription: Wrapper,
  AlertDialogFooter: Wrapper,
  AlertDialogClose: Wrapper,
}));
vi.mock("./PullRequestMarkdown", () => ({
  PullRequestMarkdownContext: Wrapper,
  PullRequestMarkdown: () => null,
}));
vi.mock("~/browser/useOpenLink", () => ({ useOpenLink: () => vi.fn() }));
vi.mock("./PullRequestThreadLinks", () => ({ PullRequestThreadLinks: () => null }));
vi.mock("./PullRequestSummaryTab", () => ({
  PullRequestSummaryTab: ({
    onFixFinding,
    scrollerRef,
  }: ComponentProps<typeof import("./PullRequestSummaryTab").PullRequestSummaryTab>) => (
    <div ref={scrollerRef} data-test-scroll="summary">
      {onFixFinding ? (
        <button
          onClick={() =>
            onFixFinding({
              kind: "check",
              check: {
                name: "Unit tests",
                status: "failure",
                description: "Test failed",
                url: null,
              },
            })
          }
        >
          Fix check
        </button>
      ) : null}
    </div>
  ),
}));
// The guide renders diffs, which start the diff worker; this suite never opens it.
vi.mock("./PullRequestGuideTab", () => ({ PullRequestGuideTab: () => null }));
vi.mock("./PullRequestCodeTab", () => ({
  default: ({
    onAddToAgentSelection,
    onPlaceRestored,
    scrollerRef,
  }: ComponentProps<typeof import("./PullRequestCodeTab").default>) => (
    <div ref={scrollerRef} data-test-scroll="code">
      <button onClick={onPlaceRestored}>Back to the place</button>
      <button
        onClick={() =>
          onAddToAgentSelection?.({
            request: "Fix this line",
            comment: {
              id: "note-1",
              sectionId: "file:a.ts",
              sectionTitle: "a.ts",
              filePath: "a.ts",
              startIndex: 0,
              endIndex: 0,
              rangeLabel: "L1",
              text: "Please fix",
              diff: "+broken()",
            },
          })
        }
      >
        Add to agent
      </button>
    </div>
  ),
}));

import { deferred } from "../../test/deferred";
import { PullRequestDetailPanel } from "./PullRequestDetailPanel";
import { toastManager } from "../ui/toast";
import { pullRequestPanelContext } from "./pullRequestDetail.logic";

const detail: PullRequestDetailView = {
  provider: SourceControlProviderKind.make("github"),
  projectId: ProjectId.make("project"),
  projectTitle: "Project",
  workspaceRoot: "/workspace",
  repository: "owner/repo",
  number: 1,
  title: "Test pull request",
  body: "Original description",
  url: "https://github.com/owner/repo/pull/1",
  author: { login: "author", name: null, avatarUrl: null },
  viewer: "author",
  state: "open",
  isDraft: false,
  mergeability: "conflicting",
  additions: 1,
  deletions: 0,
  changedFiles: 1,
  headBranch: "feature",
  baseBranch: "main",
  createdAt: "2026-09-01T00:00:00Z",
  updatedAt: "2026-09-01T00:00:00Z",
  mergedAt: null,
  closedAt: null,
  reviewers: [],
  labels: [],
  checks: [{ name: "Unit tests", status: "success", description: null, url: null }],
  comments: [],
  commentCount: 0,
  commentsTruncated: false,
  reviewThreads: [],
  commits: [],
  mergeCapabilities: { merge: false, squash: false, rebase: false },
  capabilities: {
    diff: true,
    comment: false,
    search: true,
    actions: [],
    mergeMethods: [],
    review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
    reviewers: { request: false, listCandidates: false },
    edit: { changeRequest: true, comment: false },
  },
  viewerPermissions: {
    actions: [],
    comment: false,
    resolve: false,
    verdicts: [],
    requestReviewers: false,
  },
};

const threadRef: ScopedThreadRef = {
  environmentId: EnvironmentId.make("env-1"),
  threadId: ThreadId.make("thread-1"),
};
const draftId = DraftId.make("draft-1");
const newDraftId = DraftId.make("new-draft");
let currentDetail: PullRequestDetailView = detail;
let refreshError: string | null = null;
let renderer: ReactTestRenderer;

beforeEach(() => {
  live.hidden = false;
  currentDetail = detail;
  refreshError = null;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("HTMLElement", EventTarget);
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), { setTimeout, clearTimeout, HTMLElement }),
  );
  vi.stubGlobal("document", new EventTarget());
  useComposerDraftStore.setState({ draftsByThreadKey: {}, draftThreadsByThreadKey: {} });
  newThread.mockReset().mockImplementation(async (project: ScopedProjectRef) => {
    const threadId = ThreadId.make("new-thread");
    useComposerDraftStore.getState().setProjectDraftThreadId(project, newDraftId, { threadId });
    return { draftId: newDraftId, threadId };
  });
  prepareThread.mockReset().mockResolvedValue({
    _tag: "Success",
    value: { branch: "feature", worktreePath: "/workspace/pr" },
  });
});
afterEach(() => {
  act(() => renderer?.unmount());
  vi.unstubAllGlobals();
});

async function click(label: string) {
  const button = renderer.root
    .findAllByType("button")
    .find(
      (node) =>
        node.props["aria-label"] === label ||
        node.findAll((child) => child.children.includes(label)).length > 0,
    );
  expect(button, label).toBeDefined();
  await act(async () =>
    button!.props.onClick({
      nativeEvent: new Event("click"),
      currentTarget: button,
      preventDefault() {},
      stopPropagation() {},
    }),
  );
}

const actions = [
  "Resolve conflicts",
  "Ask a question",
  "Explain this PR",
  "Fix findings in this chat",
  "Fix check",
  "Add to agent",
];

// The surface ChatView opens for `detail`, and the thread states it can be opened beside. The
// context prop is derived here the way ChatView derives it, so a wrong answer from the thread's
// link list fails these cases rather than only a hand-picked prop.
const surface = { projectId: detail.projectId, repository: detail.repository, number: 1 };
const link = (number: number, source: ThreadPullRequestLink["source"]): ThreadPullRequestLink => ({
  host: "github.com",
  repository: detail.repository,
  number,
  url: `https://github.com/${detail.repository}/pull/${number}`,
  source,
  linkedAt: "2026-09-01T00:00:00Z",
  snapshot: null,
  stack: null,
});
const stackThread = {
  projectId: detail.projectId,
  pullRequests: [link(3, "manual"), link(2, "stack"), link(1, "stack")],
  // The server's one-slot field names the top layer; the panel shows the bottom one.
  linkedPullRequest: { ...surface, number: 3, url: link(3, "manual").url },
};
const unrelatedThread = {
  projectId: detail.projectId,
  pullRequests: [link(9, "created")],
  linkedPullRequest: { ...surface, number: 9, url: link(9, "created").url },
};

describe.each([
  ["own PR, a lower layer of the thread's stack", stackThread, threadRef],
  ["another PR beside the current thread", unrelatedThread, threadRef],
  ["PR beside an unsent draft", null, draftId],
  ["standalone PR page", null, undefined],
] as const)("%s", (_name, thread, target) => {
  const context = thread ? pullRequestPanelContext(thread, surface) : "page";

  function render() {
    renderer = create(
      <PullRequestDetailPanel
        environmentId={threadRef.environmentId}
        reference={detail}
        context={context}
        {...(target ? { composerDraftTarget: target, threadRef } : {})}
        shortcutsEnabled={false}
        getShortcutContext={() => ({
          terminalFocus: false,
          terminalOpen: false,
          previewFocus: false,
          previewOpen: false,
          isWeb: true,
          isDesktop: false,
        })}
      />,
    );
  }

  it(`${thread === stackThread ? "hides" : "offers"} the checkout`, async () => {
    await act(async () => render());
    const checkout = renderer.root
      .findAllByType("button")
      .filter((node) => node.props["aria-label"] === "Check out");
    expect(checkout).toHaveLength(thread === stackThread ? 0 : 1);
  });

  it("keeps the repository, subject and branches out of the header while recording", async () => {
    live.hidden = true;
    await act(async () => render());
    const words = renderer.root
      .findAll((node) => typeof node.type === "string")
      .flatMap((node) => node.children.filter((child) => typeof child === "string"))
      .join(" ");
    expect(words).not.toContain(detail.title);
    expect(words).not.toContain(detail.repository);
    expect(words).not.toContain(detail.headBranch);
    expect(words).toMatch(/PR [a-z0-9]{7}/);
    expect(words).toMatch(/Branch [a-z0-9]{7}/);
  });

  if (!target) {
    it("puts the checkout and its task in the same draft even after typing", async () => {
      const store = useComposerDraftStore.getState();
      prepareThread.mockImplementationOnce(async () => {
        store.setPrompt(newDraftId, "Keep my note");
        // Another New chat would now get an empty draft.
        newThread.mockResolvedValueOnce({
          draftId: DraftId.make("another"),
          threadId: ThreadId.make("other"),
        });
        return AsyncResult.success({
          branch: "feature",
          worktreePath: "/workspace/pr",
          isOnPullRequestHead: true,
        });
      });
      await act(async () => render());
      await click("Resolve conflicts");
      expect(store.getDraftSession(newDraftId)).toMatchObject({
        branch: "feature",
        worktreePath: "/workspace/pr",
        envMode: "worktree",
      });
      const message = store.getComposerDraft(newDraftId)?.prompt;
      expect(message).toContain("Keep my note");
      expect(message).toContain("resolve every conflict");
      expect(toastManager.update).toHaveBeenLastCalledWith(
        undefined,
        expect.objectContaining({ title: "Checkout ready" }),
      );
    });

    it("does not put a late task in a draft that has moved to another branch", async () => {
      const store = useComposerDraftStore.getState();
      prepareThread.mockImplementationOnce(async () => {
        store.setDraftThreadContext(newDraftId, { branch: "other" });
        return AsyncResult.success({
          branch: "feature",
          worktreePath: "/workspace/pr",
          isOnPullRequestHead: true,
        });
      });
      await act(async () => render());
      await click("Resolve conflicts");
      expect(store.getDraftSession(newDraftId)?.branch).toBe("other");
      expect(store.getComposerDraft(newDraftId)?.prompt ?? "").toBe("");
      expect(toastManager.update).toHaveBeenLastCalledWith(
        undefined,
        expect.objectContaining({ type: "error" }),
      );
    });
  }

  it.each(actions)("%s writes to the correct composer", async (action) => {
    if (target) useComposerDraftStore.getState().setPrompt(target, "Keep my draft");
    await act(async () => render());
    if (action === "Add to agent") await click("Code");
    await click(target ? action : action.replace("in this chat", "in a chat"));
    const draft = useComposerDraftStore.getState().getComposerDraft(target ?? newDraftId);
    if (action === "Resolve conflicts") expect(draft?.prompt).toContain("resolve every conflict");
    else if (action === "Fix check") expect(draft?.prompt).toContain("Fix the failing check");
    else if (action.startsWith("Fix findings"))
      expect(draft?.prompt).toContain("Fix the actionable findings");
    else expect(draft?.reviewComments?.length).toBeGreaterThan(0);
    if (action === "Ask a question" || action === "Explain this PR") {
      expect(toastManager.add).toHaveBeenLastCalledWith(
        expect.objectContaining({
          title: "Added to the composer",
          description: expect.stringContaining("then send"),
        }),
      );
    }
    if (action === "Add to agent") {
      expect(draft?.prompt).toContain("Fix this line");
      expect(draft?.reviewComments).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: "note-1", diff: "+broken()" })]),
      );
    }
    if (target) {
      expect(draft?.prompt).toContain("Keep my draft");
      expect(newThread).not.toHaveBeenCalled();
      expect(prepareThread).not.toHaveBeenCalled();
    } else {
      expect(newThread).toHaveBeenCalled();
    }
  });
});

it("says that a refresh failed while it goes on showing the pull request from before", async () => {
  const panel = () => (
    <PullRequestDetailPanel
      environmentId={threadRef.environmentId}
      reference={detail}
      context="page"
      shortcutsEnabled={false}
      getShortcutContext={() => ({
        terminalFocus: false,
        terminalOpen: false,
        previewFocus: false,
        previewOpen: false,
        isWeb: true,
        isDesktop: false,
      })}
    />
  );
  const notice = () =>
    renderer.root.findAll(
      (node) => node.props.role === "status" && node.children.join("").includes("out of date"),
    );
  await act(async () => {
    renderer = create(panel());
  });
  expect(notice()).toHaveLength(0);
  refreshError = "GitHub did not answer.";
  await act(async () => renderer.update(panel()));
  expect(notice()[0]!.children.join("")).toBe(
    "GitHub did not answer. What you see here may be out of date.",
  );
  expect(renderer.root.findByProps({ "aria-label": "Edit title" })).toBeDefined();
});

it("saves the title once Enter no longer only picks a word in an input method", async () => {
  runCommand.mockReset().mockResolvedValue({ _tag: "Success", value: detail });
  await act(async () => {
    renderer = create(
      <PullRequestDetailPanel
        environmentId={threadRef.environmentId}
        reference={detail}
        context="page"
        shortcutsEnabled={false}
        getShortcutContext={() => ({
          terminalFocus: false,
          terminalOpen: false,
          previewFocus: false,
          previewOpen: false,
          isWeb: true,
          isDesktop: false,
        })}
      />,
    );
  });
  await click("Edit title");
  const field = () => renderer.root.findByProps({ "aria-label": "Pull request title" });
  await act(async () => field().props.onChange({ target: { value: "新しい" } }));
  const enter = (isComposing: boolean) =>
    act(async () =>
      field().props.onKeyDown({ key: "Enter", nativeEvent: { isComposing }, preventDefault() {} }),
    );

  await enter(true);
  expect(runCommand).not.toHaveBeenCalled();

  await enter(false);
  expect(runCommand).toHaveBeenCalledWith(
    expect.objectContaining({ input: expect.objectContaining({ title: "新しい" }) }),
  );
});

const openTitlePanel = () =>
  act(async () => {
    renderer = create(
      <PullRequestDetailPanel
        environmentId={threadRef.environmentId}
        reference={detail}
        context="page"
        shortcutsEnabled={false}
        getShortcutContext={() => ({
          terminalFocus: false,
          terminalOpen: false,
          previewFocus: false,
          previewOpen: false,
          isWeb: true,
          isDesktop: false,
        })}
      />,
    );
  });

it("retires a title edit once the host confirms it after a lost reply", async () => {
  runCommand
    .mockReset()
    .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("Offline"))));
  const fields = () => renderer.root.findAllByProps({ "aria-label": "Pull request title" });
  await openTitlePanel();
  await click("Edit title");
  await act(async () => fields()[0]!.props.onChange({ target: { value: " Saved remotely " } }));
  await click("Save");
  expect(fields()[0]!.props.value).toBe(" Saved remotely ");
  for (const title of ["Saved remotely", "Another author's title"]) {
    await act(async () => renderer.unmount());
    currentDetail = { ...detail, title };
    await openTitlePanel();
    expect(fields()).toHaveLength(0);
  }
});

it("keeps a rewritten title when an older save finishes after reopening", async () => {
  let posted!: () => void;
  runCommand.mockReset().mockReturnValueOnce(
    new Promise((resolve) => {
      posted = () => resolve(AsyncResult.success(undefined));
    }),
  );
  const field = () => renderer.root.findByProps({ "aria-label": "Pull request title" });
  await openTitlePanel();
  await click("Edit title");
  await act(async () => field().props.onChange({ target: { value: "First rewrite" } }));
  await click("Save");
  expect(runCommand).toHaveBeenCalledOnce();
  await act(async () => renderer.unmount());
  await openTitlePanel();
  await act(async () => field().props.onChange({ target: { value: "Next rewrite" } }));
  await act(async () => posted());
  await act(async () => renderer.unmount());
  currentDetail = { ...detail, title: "First rewrite" };
  await openTitlePanel();
  expect(field().props.value).toBe("Next rewrite");
  await click("Cancel");
});

it("preserves the original title across a remote change until the reader chooses to replace it", async () => {
  runCommand
    .mockReset()
    .mockResolvedValueOnce(
      AsyncResult.failure(
        Cause.fail(
          new PullRequestOperationError({
            operation: "update",
            reason: "changed",
            detail: "The title changed. Save again to replace it.",
          }),
        ),
      ),
    )
    .mockResolvedValueOnce(AsyncResult.success(undefined));
  const field = () => renderer.root.findByProps({ "aria-label": "Pull request title" });
  await openTitlePanel();
  await click("Edit title");
  await act(async () => field().props.onChange({ target: { value: "Half written" } }));
  await act(async () => renderer.unmount());
  currentDetail = { ...detail, title: "Changed elsewhere" };
  await openTitlePanel();
  expect(field().props.value).toBe("Half written");
  await act(async () => field().props.onChange({ target: { value: "Finished" } }));
  await click("Save");
  expect(runCommand.mock.lastCall?.[0].input.expectedTitle).toBe(detail.title);
  expect(field().props.value).toBe("Finished");
  expect(toastManager.add).toHaveBeenCalledWith(
    expect.objectContaining({ description: expect.stringContaining("Save again") }),
  );
  await click("Save");
  expect(runCommand.mock.lastCall?.[0].input.expectedTitle).toBeUndefined();
  expect(runCommand.mock.lastCall?.[0].input.title).toBe("Finished");
});

it("keeps a half-written title while another tab or chat is open", async () => {
  runCommand.mockReset().mockResolvedValue({ _tag: "Success", value: detail });
  const fields = () => renderer.root.findAllByProps({ "aria-label": "Pull request title" });
  await openTitlePanel();
  await click("Edit title");
  expect(fields()[0]!.props.autoFocus).toBe(true);
  await act(async () => fields()[0]!.props.onChange({ target: { value: "A better ti" } }));

  await act(async () => renderer.unmount());
  await openTitlePanel();
  expect(fields()[0]!.props.value).toBe("A better ti");
  // The reader may be typing a message by now.
  expect(fields()[0]!.props.autoFocus).toBe(false);

  await act(async () =>
    fields()[0]!.props.onKeyDown({ key: "Escape", nativeEvent: {}, preventDefault() {} }),
  );
  await act(async () => renderer.unmount());
  await openTitlePanel();
  expect(fields()).toHaveLength(0);
});

it("is on the same tab when it is opened again beside its chat, and on the summary elsewhere", async () => {
  const open = (beside: ScopedThreadRef | undefined) =>
    act(async () => {
      renderer = create(
        <PullRequestDetailPanel
          environmentId={threadRef.environmentId}
          reference={detail}
          context="page"
          {...(beside ? { composerDraftTarget: beside, threadRef: beside } : {})}
          shortcutsEnabled={false}
          getShortcutContext={() => ({
            terminalFocus: false,
            terminalOpen: false,
            previewFocus: false,
            previewOpen: false,
            isWeb: true,
            isDesktop: false,
          })}
        />,
      );
    });
  const showsCode = () =>
    renderer.root.findAllByProps({ "data-test-scroll": "code" }).some((code) => {
      let node = code.parent;
      while (node && !String(node.props.className).includes("absolute inset-0")) node = node.parent;
      return node !== null && !node.props.className.includes("invisible");
    });
  const chat = { ...threadRef, threadId: ThreadId.make("reading") };
  await open(chat);
  expect(showsCode()).toBe(false);
  await click("Code");
  expect(showsCode()).toBe(true);
  // The terminal's tab, and back.
  await act(async () => renderer.unmount());
  await open(chat);
  expect(showsCode()).toBe(true);
  await act(async () => renderer.unmount());
  await open({ ...threadRef, threadId: ThreadId.make("another") });
  expect(showsCode()).toBe(false);
});

it("changes the title only for the active tab's main scroller", async () => {
  const scrollers = new Map<string, { scrollTop: number; scrollHeight: number }>();
  await act(async () => {
    renderer = create(
      <PullRequestDetailPanel
        environmentId={threadRef.environmentId}
        reference={detail}
        context="page"
        shortcutsEnabled={false}
        getShortcutContext={() => ({
          terminalFocus: false,
          terminalOpen: false,
          previewFocus: false,
          previewOpen: false,
          isWeb: true,
          isDesktop: false,
        })}
      />,
      {
        createNodeMock: (element) => {
          const props = element.props as Record<string, unknown>;
          const name = props["data-test-scroll"] as string | undefined;
          if (name) {
            const scroller = { scrollTop: 0, scrollHeight: 300 };
            scrollers.set(name, scroller);
            return scroller;
          }
          return { scrollHeight: props.inert === false ? 100 : 20 };
        },
      },
    );
  });

  const mainScroll = renderer.root.findByProps({
    className: "relative flex min-h-0 flex-1 flex-col overflow-hidden",
  });
  const titleFold = () => {
    let node = renderer.root.findByType("h1");
    while (typeof node.props.inert !== "boolean") node = node.parent!;
    return node;
  };
  const summary = scrollers.get("summary")!;
  const nested = { scrollTop: 200 };
  await act(async () => mainScroll.props.onScrollCapture({ target: nested }));
  expect(titleFold().props.inert).toBe(false);
  summary.scrollTop = 180;
  nested.scrollTop = 0;
  await act(async () => {
    mainScroll.props.onScrollCapture({ target: summary });
    mainScroll.props.onScrollCapture({ target: nested });
  });
  expect(titleFold().props.inert).toBe(true);
  expect(summary.scrollTop).toBe(100);
  expect(nested.scrollTop).toBe(0);

  await act(async () => mainScroll.props.onScrollCapture({ target: { scrollTop: 0 } }));
  expect(titleFold().props.inert).toBe(true);
  summary.scrollTop = 0;
  await act(async () => mainScroll.props.onScrollCapture({ target: summary }));
  expect(titleFold().props.inert).toBe(false);

  await click("Code");
  const code = scrollers.get("code")!;
  summary.scrollTop = 180;
  await act(async () => mainScroll.props.onScrollCapture({ target: summary }));
  expect(titleFold().props.inert).toBe(false);
  code.scrollTop = 180;
  await act(async () => mainScroll.props.onScrollCapture({ target: code }));
  expect(titleFold().props.inert).toBe(true);
  expect(code.scrollTop).toBe(100);
  await click("Summary");
  expect(titleFold().props.inert).toBe(false);
  await click("Code");
  expect(titleFold().props.inert).toBe(true);
  code.scrollTop = 0;
  await act(async () => mainScroll.props.onScrollCapture({ target: code }));
  expect(titleFold().props.inert).toBe(false);

  // Scrolled back to where it was left, the code stays there though the title folds.
  await click("Back to the place");
  code.scrollTop = 900;
  await act(async () => mainScroll.props.onScrollCapture({ target: code }));
  expect(titleFold().props.inert).toBe(true);
  expect(code.scrollTop).toBe(900);
});

it("asks again if a push lands between Merge and confirmation", async () => {
  currentDetail = {
    ...detail,
    headSha: "seen",
    mergeability: "mergeable",
    mergeCapabilities: { merge: true, squash: false, rebase: false },
    capabilities: { ...detail.capabilities, actions: ["merge"], mergeMethods: ["merge"] },
    viewerPermissions: { ...detail.viewerPermissions, actions: ["merge"] },
  };
  const panel = () => (
    <PullRequestDetailPanel
      environmentId={threadRef.environmentId}
      reference={detail}
      context="page"
      shortcutsEnabled={false}
      getShortcutContext={() => ({
        terminalFocus: false,
        terminalOpen: false,
        previewFocus: false,
        previewOpen: false,
        isWeb: true,
        isDesktop: false,
      })}
    />
  );
  runCommand.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  await act(async () => {
    renderer = create(panel());
  });
  await click("Merge");
  currentDetail = { ...currentDetail, headSha: "pushed" };
  await act(async () => renderer.update(panel()));
  await click("Merge");
  expect(runCommand).not.toHaveBeenCalled();
  await click("Confirm merge?");
  expect(runCommand.mock.lastCall?.[0].input.expectedHeadSha).toBe("pushed");
});

it("merges the commits it shows, and reads the pull request again when that is refused", async () => {
  currentDetail = {
    ...detail,
    headSha: "abc123",
    mergeability: "mergeable",
    mergeCapabilities: { merge: true, squash: false, rebase: false },
    capabilities: { ...detail.capabilities, actions: ["merge"], mergeMethods: ["merge"] },
    viewerPermissions: { ...detail.viewerPermissions, actions: ["merge"] },
  };
  runCommand
    .mockReset()
    .mockResolvedValue(AsyncResult.failure(Cause.fail(new Error("Head branch was modified."))));
  await act(async () => {
    renderer = create(
      <PullRequestDetailPanel
        environmentId={threadRef.environmentId}
        reference={currentDetail}
        context="page"
        shortcutsEnabled={false}
        getShortcutContext={() => ({
          terminalFocus: false,
          terminalOpen: false,
          previewFocus: false,
          previewOpen: false,
          isWeb: true,
          isDesktop: false,
        })}
      />,
    );
  });
  refresh.mockClear();
  refreshStack.mockClear();
  await click("Merge");
  await click("Confirm merge?");

  expect(runCommand).toHaveBeenCalledWith({
    environmentId: threadRef.environmentId,
    input: expect.objectContaining({ action: "merge", expectedHeadSha: "abc123" }),
  });
  expect(refresh).toHaveBeenCalled();
  // With the host out of reach a failed stack lookup would take the "Merge" button away.
  expect(refreshStack).not.toHaveBeenCalled();
});

it.each([
  // GitHub dates every change, so the conversation is read again once the date has moved.
  ["github", 1],
  // Azure DevOps dates nothing, so an open page would never show a new comment or commit.
  ["azure-devops", 2],
])("reads again what it cannot tell has changed on %s", async (provider, reads) => {
  currentDetail = { ...detail, provider: SourceControlProviderKind.make(provider) };
  await act(async () => {
    renderer = create(
      <PullRequestDetailPanel
        environmentId={threadRef.environmentId}
        reference={currentDetail}
        context="page"
        shortcutsEnabled={false}
        getShortcutContext={() => ({
          terminalFocus: false,
          terminalOpen: false,
          previewFocus: false,
          previewOpen: false,
          isWeb: true,
          isDesktop: false,
        })}
      />,
    );
  });
  refresh.mockClear();
  await act(async () => live.refresh());
  expect(refresh).toHaveBeenCalledTimes(reads);
});

it("approves the workflows of the commit it shows, and reads again once refused", async () => {
  currentDetail = {
    ...detail,
    headSha: "abc123",
    workflowApprovalsRequired: 1,
    capabilities: { ...detail.capabilities, actions: ["approve-workflows"] },
    viewerPermissions: { ...detail.viewerPermissions, actions: ["approve-workflows"] },
  };
  runCommand
    .mockReset()
    .mockResolvedValue(AsyncResult.failure(Cause.fail(new Error("The head revision changed."))));
  await act(async () => {
    renderer = create(
      <PullRequestDetailPanel
        environmentId={threadRef.environmentId}
        reference={currentDetail}
        context="page"
        shortcutsEnabled={false}
        getShortcutContext={() => ({
          terminalFocus: false,
          terminalOpen: false,
          previewFocus: false,
          previewOpen: false,
          isWeb: true,
          isDesktop: false,
        })}
      />,
    );
  });
  refresh.mockClear();
  await click("Approve workflows to run");
  await click("Confirm approve?");

  expect(runCommand).toHaveBeenCalledWith({
    environmentId: threadRef.environmentId,
    input: expect.objectContaining({ action: "approve-workflows", expectedHeadSha: "abc123" }),
  });
  expect(refresh).toHaveBeenCalled();
});

it.each([true, false])("tells the list a merge is done, queue %s", async (mergeQueueEnabled) => {
  currentDetail = {
    ...detail,
    mergeQueueEnabled,
    mergeability: "mergeable",
    mergeCapabilities: { merge: true, squash: false, rebase: false },
    capabilities: { ...detail.capabilities, actions: ["merge"], mergeMethods: ["merge"] },
    viewerPermissions: { ...detail.viewerPermissions, actions: ["merge"] },
  };
  runCommand.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  const onActed = vi.fn();
  await act(async () => {
    renderer = create(
      <PullRequestDetailPanel
        environmentId={threadRef.environmentId}
        reference={currentDetail}
        context="page"
        onActed={onActed}
        shortcutsEnabled={false}
        getShortcutContext={() => ({
          terminalFocus: false,
          terminalOpen: false,
          previewFocus: false,
          previewOpen: false,
          isWeb: true,
          isDesktop: false,
        })}
      />,
    );
  });
  await click("Merge");
  await click("Confirm merge?");

  // A queue leaves it open, so naming the merge would draw its row as merged.
  expect(onActed.mock.lastCall).toEqual(mergeQueueEnabled ? [] : ["merge", "done"]);
});

it("sends a revert again under the same id when its answer was lost", async () => {
  currentDetail = {
    ...detail,
    state: "merged",
    capabilities: { ...detail.capabilities, actions: ["revert"] },
    viewerPermissions: { ...detail.viewerPermissions, actions: ["revert"] },
  };
  runCommand
    .mockReset()
    .mockResolvedValueOnce(
      AsyncResult.failure(
        Cause.fail(
          new EnvironmentRpcUnavailableError({
            environmentId: threadRef.environmentId,
            message: "The connection was lost.",
          }),
        ),
      ),
    )
    .mockResolvedValue(AsyncResult.success(undefined));
  await act(async () => {
    renderer = create(
      <PullRequestDetailPanel
        environmentId={threadRef.environmentId}
        reference={currentDetail}
        context="page"
        shortcutsEnabled={false}
        getShortcutContext={() => ({
          terminalFocus: false,
          terminalOpen: false,
          previewFocus: false,
          previewOpen: false,
          isWeb: true,
          isDesktop: false,
        })}
      />,
    );
  });
  await click("Revert changes");
  await click("Confirm revert?");
  expect(toastManager.add).toHaveBeenLastCalledWith(
    expect.objectContaining({
      type: "warning",
      description: expect.stringContaining("before trying again"),
    }),
  );
  await click("Revert changes");
  await click("Confirm revert?");
  await click("Revert changes");
  await click("Confirm revert?");

  const ids = runCommand.mock.calls.map(([call]) => call.input.clientRequestId);
  expect(ids).toHaveLength(3);
  expect(ids[0]).toEqual(expect.any(String));
  // The lost one is tried again as itself; after an answer the next press is a new revert.
  expect(ids[1]).toBe(ids[0]);
  expect(ids[2]).not.toBe(ids[0]);
});

it("says why the checkout behind a fix could not be prepared", async () => {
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
  await act(async () => {
    renderer = create(
      <PullRequestDetailPanel
        environmentId={threadRef.environmentId}
        reference={detail}
        context="page"
        shortcutsEnabled={false}
        getShortcutContext={() => ({
          terminalFocus: false,
          terminalOpen: false,
          previewFocus: false,
          previewOpen: false,
          isWeb: true,
          isDesktop: false,
        })}
      />,
    );
  });
  await click("Fix check");

  expect(toastManager.update).toHaveBeenLastCalledWith(undefined, {
    type: "error",
    title: "Could not prepare the pull request checkout",
    description: "This pull request's branch is already checked out in the main repo.",
  });
});

it("hides worktree handoff actions when the pull request has no local checkout root", async () => {
  currentDetail = { ...detail, workspaceRoot: undefined };
  await act(async () => {
    renderer = create(
      <PullRequestDetailPanel
        environmentId={threadRef.environmentId}
        reference={currentDetail}
        context="page"
        shortcutsEnabled={false}
        getShortcutContext={() => ({
          terminalFocus: false,
          terminalOpen: false,
          previewFocus: false,
          previewOpen: false,
          isWeb: true,
          isDesktop: false,
        })}
      />,
    );
  });

  const buttonText = (node: ReturnType<typeof renderer.root.findAllByType>[number]): string =>
    node.children.map((child) => (typeof child === "string" ? child : buttonText(child))).join("");
  const buttons = renderer.root.findAllByType("button");
  expect(buttons.filter((node) => node.props["aria-label"] === "Check out")).toHaveLength(0);
  expect(
    buttons.filter((node) => buttonText(node).includes("Fix findings in a chat")),
  ).toHaveLength(0);
});

it.each(["merged", "closed"] as const)(
  "hides Fix actions when the pull request is %s",
  async (state) => {
    currentDetail = { ...detail, state };
    await act(async () => {
      renderer = create(
        <PullRequestDetailPanel
          environmentId={threadRef.environmentId}
          reference={currentDetail}
          context="thread"
          composerDraftTarget={threadRef}
          shortcutsEnabled={false}
          getShortcutContext={() => ({
            terminalFocus: false,
            terminalOpen: false,
            previewFocus: false,
            previewOpen: false,
            isWeb: true,
            isDesktop: false,
          })}
        />,
      );
    });

    const buttonText = (node: ReturnType<typeof renderer.root.findAllByType>[number]): string =>
      node.children
        .map((child) => (typeof child === "string" ? child : buttonText(child)))
        .join("");
    const buttons = renderer.root.findAllByType("button");
    expect(
      buttons.filter((node) => buttonText(node).includes("Fix findings in this chat")),
    ).toHaveLength(0);
    expect(buttons.filter((node) => buttonText(node).includes("Fix check"))).toHaveLength(0);
  },
);

it.each(["close", "reopen"] as const)(
  "never offers a posted comment again while waiting for %s",
  async (action) => {
    vi.mocked(toastManager.add).mockClear();
    const later = deferred<unknown>();
    const sent: string[] = [];
    runCommand.mockReset().mockImplementation(async ({ input }) => {
      if (input.action) return later.promise;
      sent.push(input.body);
      return AsyncResult.success(undefined);
    });
    currentDetail = {
      ...detail,
      state: action === "close" ? "open" : "closed",
      capabilities: { ...detail.capabilities, actions: [action], comment: true },
      viewerPermissions: { ...detail.viewerPermissions, actions: [action], comment: true },
    };
    const field = () => renderer.root.findByProps({ "aria-label": "Comment on this pull request" });
    await openTitlePanel();
    await act(async () => field().props.onChange({ target: { value: "Looks good." } }));
    await click(action === "close" ? "Close with comment" : "Reopen with comment");
    expect(sent).toEqual(["Looks good."]);
    expect(runCommand.mock.lastCall?.[0].input.action).toBe(action);
    await act(async () => renderer.unmount());
    await openTitlePanel();
    const reopened = field().props.value;
    await act(async () => later.resolve(AsyncResult.fail(new Error("Action refused."))));
    expect(reopened).toBe("");
    expect(toastManager.add).toHaveBeenCalledWith(
      expect.objectContaining({
        // The reader can be on another pull request by now.
        title: expect.stringContaining(`Comment posted on #${currentDetail.number}.`),
        description: expect.stringContaining("Action refused."),
        data: { whenNamesHidden: { description: "Error details hidden." } },
      }),
    );
  },
);
