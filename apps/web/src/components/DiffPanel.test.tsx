// @vitest-environment jsdom

import type { CodeViewItem, SelectedLineRange } from "@pierre/diffs";
import { CheckpointScopeId, EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { Activity, act, useImperativeHandle, type ReactNode, type Ref } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { useComposerDraftStore } from "../composerDraftStore";
import { useDiffPanelStore, selectThreadDiffPanelSelection } from "../diffPanelStore";
import { useRightPanelStore } from "../rightPanelStore";
import type { TurnDiffSummary } from "../types";
import { Dialog, DialogPopup, DialogTrigger } from "./ui/dialog";

const environmentId = EnvironmentId.make("environment");
const threadId = ThreadId.make("thread");
const threadRef = { environmentId, threadId };

const page = vi.hoisted(() => ({
  opening: [] as string[],
  requests: vi.fn(),
  turns: [] as unknown[],
  projection: null as object | null,
  refs: "ready" as "loading" | "failed" | "ready",
  changes: "",
  status: null as object | null,
  /** The complete list a newer server sends beside the patch. */
  files: undefined as unknown[] | undefined,
  outside: "",
  turnDiffs: {} as Record<number, string>,
  ranges: {} as Record<string, string>,
  ends: {} as Record<string, number>,
  scrolledTo: [] as unknown[],
  failed: null as string | null,
}));

vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  useParams: () => threadRef,
}));
vi.mock("../state/entities", async (original) => ({
  ...(await original<typeof import("../state/entities")>()),
  useThreadShell: () => ({
    environmentId,
    projectId: ProjectId.make("project"),
    worktreePath: "/w",
  }),
  useThreadProjection: () => page.projection,
  useProject: () => null,
}));
vi.mock("../hooks/useTurnDiffSummaries", () => ({
  useTurnDiffSummaries: () => ({
    turnDiffSummaries: page.turns,
    inferredCheckpointTurnCountByRunId: {},
  }),
}));
vi.mock("~/state/filesystem", async (original) => ({
  ...(await original<typeof import("~/state/filesystem")>()),
  useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
}));
vi.mock("~/lib/checkpointDiffState", () => ({
  useCheckpointDiff: ({
    fromTurnCount,
    toTurnCount,
  }: {
    fromTurnCount: number | null;
    toTurnCount: number | null;
  }) => {
    page.requests(fromTurnCount, toTurnCount);
    return {
      data:
        toTurnCount === null
          ? null
          : {
              fromTurnCount,
              toTurnCount: page.ends[`${fromTurnCount}-${toTurnCount}`] ?? toTurnCount,
              diff:
                page.ranges[`${fromTurnCount}-${toTurnCount}`] ?? page.turnDiffs[toTurnCount] ?? "",
            },
      error: null,
      isPending: false,
    };
  },
}));
vi.mock("../state/review", () => ({
  reviewEnvironment: {
    diffPreview: ({ input }: { input: { baseRef?: string } }) =>
      input.baseRef === "deleted" ? "failure" : "preview",
    diffFileContents: {},
    diffFilePatch: () => {},
  },
}));
vi.mock("../state/vcs", async (original) => {
  const actual = await original<typeof import("../state/vcs")>();
  return {
    ...actual,
    vcsEnvironment: {
      ...actual.vcsEnvironment,
      status: () => "status",
      listRefs: ({ input }: { input: { query?: string; refKind: string } }) =>
        input.query === "fix-login" ? input.refKind : "unmatched",
    },
  };
});
vi.mock("../state/query", () => {
  let preview = { diff: "none" as string, data: {} };
  return {
    useEnvironmentQuery: (query: unknown) => {
      if (query === "local" || query === "remote" || query === "unmatched") {
        return {
          data:
            page.refs === "ready"
              ? {
                  refs:
                    query === "remote" ? [{ name: "origin/fix-login", remoteName: "origin" }] : [],
                }
              : null,
          error: page.refs === "failed" ? "Could not load branches." : null,
          isPending: page.refs === "loading",
        };
      }
      if (query === "status" && page.status)
        return {
          data: page.status,
          error: null,
          isPending: false,
          refresh: () => {},
        };
      const diff = page.changes;
      if (preview.diff !== diff) {
        const sources = ["working-tree", "branch-range"].map((kind) => ({
          kind,
          diff,
          diffHash: diff,
          baseRef: "main",
          headRef: "work",
          truncated: false,
          ...(page.files ? { files: page.files } : {}),
        }));
        preview = { diff, data: { cwd: "/w", generatedAt: DateTime.makeUnsafe(0), sources } };
      }
      if (query === "preview") page.opening.push("read");
      const data = query === "preview" ? preview.data : null;
      const error =
        query === "failure" ? "There is no such branch." : query === "preview" ? page.failed : null;
      return {
        data,
        error,
        isPending: false,
        refresh: () => {
          if (query === "preview" && page.outside) page.changes = page.outside;
        },
      };
    },
  };
});
vi.mock("./GitActionsControl", () => ({
  default: ({ gitCwd }: { gitCwd: string }) => (
    <Dialog>
      <DialogTrigger>Commit in {gitCwd}</DialogTrigger>
      <DialogPopup aria-label="Commit">
        <textarea aria-label="Commit message" />
      </DialogPopup>
    </Dialog>
  ),
}));
vi.mock("../state/use-atom-command", () => ({ useAtomCommand: () => async () => ({}) }));

interface ViewerProps {
  items: ReadonlyArray<CodeViewItem<{ entries: unknown[] }>>;
  options: {
    enableGutterUtility: boolean;
    onGutterUtilityClick: (range: SelectedLineRange, context: { item: unknown }) => void;
  };
  renderAnnotation: (annotation: unknown, item: unknown) => ReactNode;
  renderHeaderMetadata?: (item: unknown) => ReactNode;
  renderHeaderPrefix: (item: unknown) => ReactNode;
  viewerRef?: Ref<unknown>;
}
/** Draws each file's name, its comments unless it is folded, and a button that comments on its second line. */
vi.mock("./diffs/StyledDiffCodeView", () => ({
  StyledDiffCodeView: ({
    items,
    options,
    renderAnnotation,
    renderHeaderMetadata,
    renderHeaderPrefix,
    viewerRef,
  }: ViewerProps) => {
    page.opening.push("viewer");
    useImperativeHandle(viewerRef, () => {
      const instance = { getHeight: () => 100, getScrollHeight: () => 1_000 };
      return { getInstance: () => instance, scrollTo: (to: unknown) => page.scrolledTo.push(to) };
    }, []);
    return items.map((item) =>
      item.type !== "diff" ? null : (
        <section key={item.id} aria-label={item.fileDiff.name} aria-expanded={!item.collapsed}>
          <header data-diffs-header>
            <span data-title>{item.fileDiff.name}</span>
          </header>
          {renderHeaderPrefix(item)}
          {renderHeaderMetadata?.(item)}
          {options.enableGutterUtility && (
            <button
              type="button"
              onClick={() => options.onGutterUtilityClick({ start: 2, end: 2 }, { item })}
            >
              Comment on {item.fileDiff.name}
            </button>
          )}
          {(item.collapsed ? [] : item.annotations)?.map((annotation) => (
            <div key={annotation.lineNumber}>{renderAnnotation(annotation, item)}</div>
          ))}
        </section>
      ),
    );
  },
}));

const { default: DiffPanel } = await import("./DiffPanel");
const { useDiffCommentDrafts } = await import("./diffs/diffCommentDrafts");

const patch = (file: string, ...lines: string[]) =>
  [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    `@@ -1,1 +1,${lines.length + 1} @@`,
    " first",
    ...lines.map((line) => `+${line}`),
    "",
  ].join("\n");
const turn = (count: number): TurnDiffSummary =>
  ({
    runId: RunId.make(`run-${count}`),
    checkpointTurnCount: count,
    status: "ready",
    completedAt: `2026-12-24T0${count}:00:00.000Z`,
    files: [],
  }) as unknown as TurnDiffSummary;

let root: Root;
let container: HTMLElement;
const show = (shown = true) =>
  act(async () =>
    root.render(
      <Activity mode={shown ? "visible" : "hidden"}>
        <DiffPanel composerDraftTarget={threadRef} workspaceMutationId={null} visible={shown} />
      </Activity>,
    ),
  );
const button = (name: string) =>
  [...container.querySelectorAll("button")].find((entry) => entry.textContent === name);
const click = (name: string) => act(async () => button(name)!.click());
const field = () => container.querySelector("textarea");
const type = (text: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      field(),
      text,
    );
    field()!.dispatchEvent(new Event("input", { bubbles: true }));
  });
const comments = () =>
  useComposerDraftStore
    .getState()
    .getComposerDraft(threadRef)
    ?.reviewComments.map(({ filePath, text, diff }) => ({ filePath, text, diff }));

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  page.opening = [];
  page.turns = [];
  page.projection = null;
  page.refs = "ready";
  page.changes = "";
  page.status = null;
  page.files = undefined;
  page.outside = "";
  page.turnDiffs = {};
  page.ranges = {};
  page.ends = {};
  page.scrolledTo = [];
  page.failed = null;
  useDiffPanelStore.setState(useDiffPanelStore.getInitialState());
  localStorage.clear();
  useDiffCommentDrafts.setState({ byScope: {} });
  useComposerDraftStore.getState().clearComposerContent(threadRef);
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("reopens a cached diff in one render before checking for outside edits", async () => {
  page.changes = patch("visible.ts", "one");
  page.status = { refName: "work", branchChanges: { insertions: 1 } };
  await show();
  await act(() => root.unmount());
  root = createRoot(container);
  page.opening = [];
  page.outside = patch("updated.ts", "two");
  await show();
  expect(page.opening.slice(0, 2)).toEqual(["read", "viewer"]);
  await show();
  expect(button("Comment on updated.ts")).toBeDefined();
});

it("follows the Changes count and branch when another program edits the checkout", async () => {
  page.changes = patch("first.ts", "one");
  page.status = { refName: "work", branchChanges: { insertions: 1 } };
  await show();
  expect(button("Comment on first.ts")).toBeDefined();
  page.outside = patch("second.ts", "one", "two");
  page.status = { refName: "work", branchChanges: { insertions: 2 } };
  await show();
  await show();
  expect(button("Comment on second.ts")).toBeDefined();

  page.outside = patch("other.ts", "one", "two");
  page.status = { refName: "other", branchChanges: { insertions: 2 } };
  await show();
  await show();
  expect(button("Comment on other.ts")).toBeDefined();
});

const showWithGitActions = (showGitActions: boolean) =>
  act(async () =>
    root.render(
      <DiffPanel
        composerDraftTarget={threadRef}
        workspaceMutationId={null}
        visible
        showGitActions={showGitActions}
      />,
    ),
  );

it("keeps an open commit dialog when a wider chat takes back the Git controls", async () => {
  page.changes = patch("a.ts", "one");
  page.files = [{ path: "a.ts", previousPath: null, additions: 1, deletions: 0 }];
  await showWithGitActions(true);
  await click("Commit in /w");
  const message = document.querySelector<HTMLTextAreaElement>('[aria-label="Commit message"]')!;
  message.value = "Save this";
  await act(async () => message.focus());
  await showWithGitActions(false);
  expect(document.activeElement === message).toBe(true);
  await act(async () =>
    document.querySelector<HTMLButtonElement>('[data-slot="dialog-close"]')!.click(),
  );
  expect(button("Commit in /w")).toBeUndefined();
  expect(message.isConnected).toBe(false);
});

it("can commit what it shows, but not the changes of one turn", async () => {
  page.changes = patch("a.ts", "one");
  page.files = [{ path: "a.ts", previousPath: null, additions: 1, deletions: 0 }];
  page.turns = [turn(1)];
  page.turnDiffs = { 1: patch("a.ts", "one") };
  await showWithGitActions(false);
  expect(button("Commit in /w")).toBeUndefined();
  await showWithGitActions(true);
  expect(button("Commit in /w")).toBeDefined();
  const { selectTurn } = useDiffPanelStore.getState();
  await act(async () => selectTurn(threadRef, RunId.make("run-1")));
  expect(button("Commit in /w")).toBeUndefined();
});

it("marks the files a merge left in conflict", async () => {
  page.changes = patch("a.ts", "both") + patch("b.ts", "one");
  page.status = {
    refName: "work",
    workingTree: { files: [{ path: "a.ts", conflicted: true }, { path: "b.ts" }] },
  };
  await show();
  const text = (file: string) => container.querySelector(`[aria-label="${file}"]`)!.textContent;
  expect(text("a.ts")).toContain("Conflict");
  expect(text("b.ts")).not.toContain("Conflict");
});

it("says that a file with only whitespace changes is hidden, and shows it", async () => {
  page.files = [];
  page.status = { refName: "work", branchChanges: { baseRef: "main", files: 1 } };
  await show();
  expect(container.textContent).toContain("In 1 more file only whitespace changed.");
  expect(container.textContent).not.toContain("No net changes");
  await click("Show");
  const hide = container.querySelector<HTMLElement>('[aria-label="Hide whitespace changes"]')!;
  expect(container.textContent).not.toContain("only whitespace changed");
  // The chat remembers the choice, also for the next test.
  await act(async () => hide.click());
});

it("rechecks a cached comparison after a change in a different whitespace view or base", async () => {
  const toggle = () =>
    act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label$="whitespace changes"]')!
        .click();
    });
  page.changes = patch("first.ts", "one");
  page.status = { refName: "work", branchChanges: { insertions: 1 } };
  await show();
  await toggle();
  page.outside = patch("second.ts", "two");
  await toggle();
  await show();
  expect(button("Comment on second.ts")).toBeDefined();

  page.outside = patch("third.ts", "three");
  await act(async () => useDiffPanelStore.getState().selectBranchBaseRef(threadRef, "other"));
  await show();
  expect(button("Comment on third.ts")).toBeDefined();
});

it("keeps a comment on its lines when an agent changes the file under it", async () => {
  page.changes = patch("a.ts", "wrong name");
  await show();
  await click("Comment on a.ts");
  await type("Rename this");

  page.changes = patch("a.ts", "new line", "wrong name");
  await show();
  expect(field()?.value).toBe("Rename this");
  await click("Comment");
  expect(comments()).toEqual([
    { filePath: "a.ts", text: "Rename this", diff: "@@ -0,0 +2,1 @@\n+wrong name" },
  ]);
});

it("says that a refresh failed while it goes on showing the changes from before", async () => {
  page.changes = patch("a.ts", "wrong name");
  await show();
  expect(container.querySelector("[role=status]")).toBeNull();
  page.failed = "Git did not answer in time.";
  await show();
  expect(button("Comment on a.ts")).toBeDefined();
  expect(container.querySelector("[role=status]")!.textContent).toBe(
    "Git did not answer in time. What you see here may be out of date.",
  );
  page.failed = null;
  await show();
  expect(container.querySelector("[role=status]")).toBeNull();
});

it("lets a comment be finished after its changes left the diff", async () => {
  page.changes = patch("a.ts", "wrong name") + patch("b.ts", "other");
  await show();
  await click("Comment on a.ts");
  await type("Rename this");

  page.changes = patch("b.ts", "other");
  await show();
  expect(field()?.value).toBe("Rename this");
  // Such as after a commit.
  page.changes = "";
  await show();
  expect(field()?.value).toBe("Rename this");
  await click("Comment");
  expect(comments()?.[0]).toMatchObject({ filePath: "a.ts", text: "Rename this" });
  expect(container.textContent).toContain("No net changes in this selection.");

  page.changes = patch("b.ts", "other");
  await show();
  expect(button("Comment on b.ts")).toBeDefined();
});

it("reviews the net changes after the marked turn, even once that turn leaves the loaded page", async () => {
  useDiffPanelStore.getState().selectTurn(threadRef, turn(2).runId);
  page.turns = [turn(2), turn(3), turn(4), turn(5)];
  page.turnDiffs = { 2: patch("old.ts", "old"), 5: patch("last.ts", "last") };
  page.ranges = { "2-5": patch("both.ts", "net change"), "2-6": patch("more.ts", "new") };
  await show();
  expect(button("Comment on old.ts")).toBeDefined();
  await click("Mark reviewed up to here");
  expect(button("Comment on both.ts")).toBeDefined();
  expect(button("Comment on last.ts")).toBeUndefined();
  expect(container.textContent).toContain("Turns 3–5");
  await act(() => {
    button("Mark reviewed")!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 2 }));
  });
  expect(button("Comment on both.ts")).toBeDefined();
  await act(() => useDiffPanelStore.getState().selectLatestTurn(threadRef));
  expect(button("Comment on last.ts")).toBeDefined();
  await act(() => useDiffPanelStore.getState().selectReview(threadRef));
  await click("Comment on both.ts");
  await type("Keep this part");
  page.turns = [turn(5), turn(6)];
  await show();
  expect(field()?.value).toBe("Keep this part");
  await act(() => root.unmount());
  root = createRoot(container);
  await show();
  expect(field()?.value).toBe("Keep this part");
  expect(button("Mark reviewed")?.disabled).toBe(true);
  await click("Comment");
  expect(comments()?.[0]).toMatchObject({ filePath: "both.ts", text: "Keep this part" });
  expect(button("Comment on more.ts")).toBeDefined();
  await click("Mark reviewed");
  expect(container.textContent).toContain("Reviewed through turn 6");
  expect(button("Comment on more.ts")).toBeUndefined();
});

it.each([false, true])(
  "leaves the rewound turn out of a review title (shortened by server: %s)",
  async (shortened) => {
    page.projection = {
      projection: {
        runs: [],
        providerThreads: [],
        providerSessions: [],
        checkpointScopes: [],
        checkpoints: [{ runId: null, appRunOrdinal: 2 }],
      },
    };
    page.turns = [turn(1), turn(3), turn(4)];
    page.ranges = { "1-4": patch("revised.ts", "revised") };
    if (shortened) page.ends = { "1-4": 3 };
    useDiffPanelStore.getState().selectReview(threadRef, { runId: turn(1).runId, turnCount: 1 });
    await show();
    expect(button(shortened ? "Turn 3 of 4" : "Turns 3–4")).toBeDefined();
    expect(button("Comment on revised.ts")).toBeDefined();
  },
);

it("asks even an older server for only the first uninterrupted folder", async () => {
  page.turns = ["a", "a", "b", "a"].map((folder, index) => ({
    ...turn(index + 1),
    scopeId: CheckpointScopeId.make(folder),
  }));
  page.ranges = {
    "0-2": patch("first.ts", "old folder"),
    "2-3": patch("next.ts", "new folder"),
    "3-4": patch("back.ts", "old folder again"),
  };
  useDiffPanelStore.getState().selectReview(threadRef);
  await show();
  expect(button("Comment on first.ts")).toBeDefined();
  expect(container.textContent).toContain("Turns 1–2 of 4");
  await click("Mark reviewed");
  expect(button("Comment on next.ts")).toBeDefined();
  expect(container.textContent).toContain("Turn 3 of 4");
  await click("Mark reviewed");
  expect(button("Comment on back.ts")).toBeDefined();
});

it("does not request a draft's obsolete comparison across a folder change", async () => {
  page.turns = ["a", "b"].map((folder, index) => ({
    ...turn(index + 1),
    scopeId: CheckpointScopeId.make(folder),
  }));
  page.ranges = {
    "0-1": patch("first.ts", "current folder"),
    "0-2": patch("stale.ts", "other folder"),
  };
  const scope = "environment:thread:review:0:2";
  useDiffPanelStore.getState().selectReview(threadRef);
  useDiffCommentDrafts.getState().setDraft(scope, {
    id: "before-move",
    range: { start: 1, end: 1, side: "additions" },
    rangeLabel: "+1",
    text: "Keep these words",
    file: { fileDiff: null, filePath: "stale.ts", fileKey: "stale.ts", fileVersion: 1 },
  });
  page.requests.mockClear();
  await show();
  expect(page.requests).not.toHaveBeenCalledWith(0, 2);
  expect(button("Comment on first.ts")).toBeDefined();
  expect(button("Mark reviewed")?.disabled).toBe(false);
  expect(useDiffCommentDrafts.getState().byScope[scope]?.text).toBe("Keep these words");
});

it.each([0, 2])("reviews one folder at a time starting after turn %i", async (start) => {
  page.turns = [turn(2), turn(3), turn(4), turn(5), turn(6)];
  page.ends = { [`${start}-6`]: 4 };
  page.ranges = {
    [`${start}-6`]: patch("first.ts", "old folder"),
    "4-6": patch("next.ts", "new folder"),
  };
  useDiffPanelStore
    .getState()
    .selectReview(threadRef, start ? { runId: turn(start).runId, turnCount: start } : undefined);
  await show();
  expect(button("Comment on first.ts")).toBeDefined();
  expect(container.textContent).toContain(`Turns ${start + 1}–4`);
  await click("Mark reviewed");
  expect(button("Comment on next.ts")).toBeDefined();
  expect(container.textContent).toContain("Turns 5–6");
  await click("Mark reviewed");
  expect(container.textContent).toContain("Reviewed through turn 6");
});

// "Since review" grows by itself while it is being read, and the diff starts again at the
// top. The button still says just "Mark reviewed". A press meant for what was read also covers the
// turn that ended a moment ago, and "Since review" never shows that turn again.
it("marks no turn that ended while the changes before it were being read", async () => {
  page.turns = [turn(2), turn(3), turn(4)];
  page.ranges = { "2-4": patch("read.ts", "read"), "4-5": patch("unread.ts", "not seen yet") };
  page.ranges["2-5"] = `${page.ranges["2-4"]}${page.ranges["4-5"]}`;
  useDiffPanelStore
    .getState()
    .selectReview(threadRef, { runId: turn(2).runId, turnCount: turn(2).checkpointTurnCount! });
  await show();
  expect(button("Comment on read.ts")).toBeDefined();
  const read = button("Comment on read.ts");
  page.turns = [turn(2), turn(3), turn(4), turn(5)];
  await show();
  expect(container.textContent).toContain("Turns 3–4 of 5");
  expect(button("Comment on read.ts")).toBe(read);
  expect(button("Comment on unread.ts")).toBeUndefined();
  await click("Mark reviewed");
  // Turn 5 is still to be reviewed.
  expect(button("Comment on unread.ts")).toBeDefined();
});

it.each(["mark", "clear", "undo"] as const)(
  "keeps a review comment on its original changes when another window uses %s",
  async (action) => {
    page.turns = [turn(1), turn(2), turn(3)];
    page.ranges = {
      "0-3": patch("all.ts", "all"),
      "1-3": patch("previous.ts", "previous"),
      "2-3": patch("read.ts", "read"),
    };
    const store = useDiffPanelStore.getState();
    store.selectReview(threadRef, { runId: turn(1).runId, turnCount: 1 });
    store.selectReview(threadRef, { runId: turn(2).runId, turnCount: 2 });
    await show();
    await click("Comment on read.ts");
    await type("Keep this");
    const editor = field();
    await act(() => {
      if (action === "clear") store.clearReviewMark(threadRef);
      else if (action === "undo") store.undoReviewMark(threadRef);
      else
        useDiffPanelStore.setState({
          reviewedByThreadKey: { "environment:thread": { runId: turn(3).runId, turnCount: 3 } },
        });
    });
    expect(field()).toBe(editor);
    expect(field()?.value).toBe("Keep this");
    await act(() => root.unmount());
    root = createRoot(container);
    await show();
    expect(field()?.value).toBe("Keep this");
    await type("Keep this line");
    await click("Comment");
    expect(comments()?.[0]).toMatchObject({ filePath: "read.ts", text: "Keep this line" });
    if (action === "mark") expect(container.textContent).toContain("Reviewed through turn 3.");
    else
      expect(
        button(action === "clear" ? "Comment on all.ts" : "Comment on previous.ts"),
      ).toBeDefined();
  },
);

it("keeps a comment on the saved comparison when a rewind removes its last turn", async () => {
  page.turns = [turn(1), turn(2), turn(3)];
  page.ranges = { "1-2": patch("kept.ts", "kept"), "1-3": patch("removed.ts", "original") };
  useDiffPanelStore.getState().selectReview(threadRef, { runId: turn(1).runId, turnCount: 1 });
  await show();
  await click("Comment on removed.ts");
  await type("Question about this line");
  page.turns = [turn(1), turn(2), { ...turn(3), status: "stale" }];
  delete page.ranges["1-3"];
  await show();
  expect(field()?.value).toBe("Question about this line");
  await click("Comment");
  expect(comments()?.[0]).toMatchObject({
    filePath: "removed.ts",
    diff: expect.stringContaining("+original"),
  });
  expect(button("Comment on kept.ts")).toBeDefined();
});

it("refreshes All turns on picking it again or reopening the panel", async () => {
  page.turns = [turn(1), turn(2)];
  page.ranges = {
    "0-2": patch("first.ts", "1"),
    "0-3": patch("second.ts", "2"),
    "0-4": patch("third.ts", "3"),
  };
  useDiffPanelStore.getState().selectReview(threadRef);
  await show();
  page.turns = [...page.turns, turn(3)];
  await show();
  expect(button("Comment on first.ts")).toBeDefined();
  await act(() => useDiffPanelStore.getState().selectReview(threadRef));
  expect(button("Comment on second.ts")).toBeDefined();
  page.turns = [...page.turns, turn(4)];
  await show();
  expect(button("Comment on second.ts")).toBeDefined();
  await show(false);
  await show();
  expect(button("Comment on third.ts")).toBeDefined();
});

// A comment on a file over 100,000 characters is saved without its file. When the last
// turn of its range is undone, the range can't be read again after a restart. Then nothing shows
// the comment, and it still holds the review: no Mark reviewed, no Clear review mark.
it("does not hold the review for a comment that can no longer be shown", async () => {
  page.turns = [turn(1), turn(2), { ...turn(3), status: "stale" }];
  page.ranges = { "1-2": patch("two.ts", "turn 2") };
  useDiffPanelStore
    .getState()
    .selectReview(threadRef, { runId: turn(1).runId, turnCount: turn(1).checkpointTurnCount! });
  useDiffCommentDrafts.setState({
    byScope: {
      "environment:thread:review:1:3": {
        id: "comment",
        range: { start: 1, end: 1, side: "additions" },
        rangeLabel: "+1",
        text: "Half written",
        file: { fileDiff: null, filePath: "big.ts", fileKey: "big.ts", fileVersion: 1 },
      },
    },
  });
  await show();
  expect(button("Comment on two.ts")).toBeDefined();
  await click("Mark reviewed");
  expect(container.textContent).toContain("Reviewed through turn 2");
  expect(useDiffCommentDrafts.getState().byScope["environment:thread:review:1:3"]?.text).toBe(
    "Half written",
  );
});

it("releases the range if a saved draft's file is absent from the patch", async () => {
  page.turns = [turn(1), turn(2), turn(3)];
  page.ranges = { "1-2": patch("two.ts", "turn 2"), "1-3": patch("three.ts", "turn 3") };
  useDiffPanelStore.getState().selectReview(threadRef, { runId: turn(1).runId, turnCount: 1 });
  const scope = "environment:thread:review:1:2";
  useDiffCommentDrafts.getState().setDraft(scope, {
    id: "missing",
    range: { start: 1, end: 1, side: "additions" },
    rangeLabel: "+1",
    text: "Still here",
    file: { fileDiff: null, filePath: "missing.ts", fileKey: "missing.ts", fileVersion: 1 },
  });
  await show();
  expect(button("Comment on three.ts")).toBeDefined();
  expect(button("Mark reviewed")?.disabled).toBe(false);
  expect(useDiffCommentDrafts.getState().byScope[scope]?.text).toBe("Still here");
});

it("only warns about earlier turns when one or more are unmarked", async () => {
  page.turns = [turn(1), turn(2), turn(3)];
  useDiffPanelStore.getState().selectReview(threadRef, { runId: turn(1).runId, turnCount: 1 });
  useDiffPanelStore.getState().selectTurn(threadRef, turn(2).runId);
  await show();
  expect(button("Mark reviewed")).toBeDefined();
  await act(() => useDiffPanelStore.getState().selectLatestTurn(threadRef));
  await click("Mark reviewed up to here");
  expect(container.textContent).toContain("Reviewed through turn 3.");
});

it("keeps the previous mark and offers the same comparison if saving fails", async () => {
  page.turns = [turn(1), turn(2), turn(3)];
  page.ranges = { "1-3": patch("new.ts", "turns 2 and 3") };
  useDiffPanelStore.getState().selectReview(threadRef, { runId: turn(1).runId, turnCount: 1 });
  await show();
  const write = Storage.prototype.setItem;
  const quota = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
    this: Storage,
    key,
    value,
  ) {
    if (key.includes("review-marks")) throw new DOMException("full", "QuotaExceededError");
    write.call(this, key, value);
  });
  try {
    await click("Mark reviewed");
    expect(button("Comment on new.ts")).toBeDefined();
    expect(container.textContent).toContain("Could not save the review mark");
  } finally {
    quota.mockRestore();
  }
  await click("Mark reviewed");
  expect(container.textContent).not.toContain("Could not save the review mark");
  expect(container.textContent).toContain("Reviewed through turn 3.");
  await click("Undo");
  expect(button("Comment on new.ts")).toBeDefined();
});

it("undoes just the last mark, keeping earlier reviews", async () => {
  page.turns = [turn(1), turn(2), turn(3)];
  page.ranges = { "1-3": patch("new.ts", "turns 2 and 3"), "0-3": patch("all.ts", "all turns") };
  useDiffPanelStore.getState().selectReview(threadRef, { runId: turn(1).runId, turnCount: 1 });
  await show();
  await click("Mark reviewed");
  expect(button("Clear review mark")).toBeUndefined();
  await click("Undo");
  expect(button("Comment on new.ts")).toBeDefined();
  expect(button("Comment on all.ts")).toBeUndefined();
});

it("does not silently use a replacement for a reviewed turn after Undo", async () => {
  useDiffPanelStore.getState().selectLatestTurn(threadRef);
  page.turns = [turn(2)];
  page.turnDiffs = { 2: patch("old.ts", "old"), 3: patch("later.ts", "later") };
  page.ranges = { "0-3": patch("all.ts", "all") };
  await show();
  await click("Mark reviewed up to here");
  page.turns = [{ ...turn(2), status: "stale" }, turn(3)];
  await show();
  expect(button("Comment on later.ts")).toBeUndefined();
  expect(button("Clear review mark")).toBeUndefined();
  await click("Undo");
  expect(button("Comment on all.ts")).toBeDefined();
});

it("shows the next turn once the comment on the latest one is finished", async () => {
  useDiffPanelStore.getState().selectLatestTurn(threadRef);
  page.turns = [turn(1)];
  page.turnDiffs = { 1: patch("a.ts", "wrong name"), 2: patch("b.ts", "other") };
  await show();
  await click("Comment on a.ts");
  await type("Rename this");

  page.turns = [turn(1), turn(2)];
  await show();
  expect(field()?.value).toBe("Rename this");
  expect(container.querySelector('[aria-label="b.ts"]')).toBeNull();
  await click("Comment");
  expect(comments()?.[0]).toMatchObject({ filePath: "a.ts", text: "Rename this" });
  expect(container.querySelector('[aria-label="b.ts"]')).not.toBeNull();
});

it("leaves out an undone turn, but not under a comment being written on it", async () => {
  const undone = { ...turn(2), status: "stale" as const };
  useDiffPanelStore.getState().selectLatestTurn(threadRef);
  page.turns = [turn(1), turn(2)];
  page.turnDiffs = { 1: patch("a.ts", "kept"), 2: patch("b.ts", "undone") };
  await show();
  await click("Comment on b.ts");
  await type("Rename this");

  page.turns = [turn(1), undone];
  await show();
  expect(field()?.value).toBe("Rename this");
  await click("Comment");
  expect(comments()?.[0]).toMatchObject({ filePath: "b.ts", text: "Rename this" });
  expect(button("Comment on b.ts")).toBeUndefined();
  expect(button("Comment on a.ts")).toBeDefined();
});

it("keeps an unfinished comment while another tab is open, without taking the focus", async () => {
  page.changes = patch("a.ts", "wrong name");
  await show();
  await click("Comment on a.ts");
  await type("Rename");
  await act(async () => root.unmount());
  root = createRoot(container);
  await show();
  await act(() => new Promise((done) => requestAnimationFrame(done)));
  expect(field()?.value).toBe("Rename");
  expect(document.activeElement).toBe(document.body);
});

it.each([
  ["with the lines it was begun on", "wrong name", "@@ -0,0 +2,1 @@\n+wrong name"],
  // Too long to save, so the file is taken as it is now.
  ["on a very long line", "long ".repeat(30_000), "@@ -0,0 +2,1 @@\n+new line"],
])("keeps an unfinished comment through a reload %s", async (_, line, diff) => {
  page.changes = patch("a.ts", line);
  await show();
  await click("Comment on a.ts");
  await type("Rename this");
  await act(async () => root.unmount());
  window.dispatchEvent(new Event("beforeunload"));
  const saved = localStorage.getItem("t3code:diff-comment-drafts:v1")!;
  expect(saved.length).toBeLessThan(10_000);

  // The next window starts with nothing but what was saved.
  useDiffCommentDrafts.setState({ byScope: {} });
  window.dispatchEvent(new Event("beforeunload"));
  localStorage.setItem("t3code:diff-comment-drafts:v1", saved);
  await useDiffCommentDrafts.persist.rehydrate();
  page.changes = patch("a.ts", "new line", line);
  root = createRoot(container);
  await show();
  expect(field()?.value).toBe("Rename this");
  await click("Comment");
  expect(comments()).toEqual([{ filePath: "a.ts", text: "Rename this", diff }]);
});

it("does not fold an unfinished comment away with its file", async () => {
  page.changes = patch("a.ts", "wrong name");
  await show();
  await click("Comment on a.ts");
  await type("Rename");
  await act(async () => root.unmount());
  root = createRoot(container);
  // So many files start folded.
  for (let index = 0; index < 200; index += 1) page.changes += patch(`b${index}.ts`, "other");
  await show();
  expect(field()?.value).toBe("Rename");
  await click("Comment");
  expect(container.querySelectorAll("[data-diff-comment-annotation]")).toHaveLength(1);
});

it("keeps files folded and its switches as they were while another tab is open", async () => {
  page.turns = [turn(1)];
  page.turnDiffs = { 1: patch("a.ts", "one") + patch("b.ts", "two") };
  const { selectTurn } = useDiffPanelStore.getState();
  selectTurn(threadRef, RunId.make("run-1"));
  const press = (label: string) =>
    act(async () => container.querySelector<HTMLElement>(`[aria-label="${label}"]`)!.click());
  const unfolded = () =>
    [...container.querySelectorAll('section[aria-expanded="true"]')].map((file) => file.ariaLabel);
  const openAgain = async () => {
    await act(async () => root.unmount());
    root = createRoot(container);
    await show();
  };
  await show();
  expect(unfolded()).toEqual(["a.ts", "b.ts"]);
  await press("Collapse all files");
  await press("Show whitespace changes");
  await press("Disable diff line wrapping");
  await openAgain();
  expect(unfolded()).toEqual([]);
  expect(container.querySelector('[aria-label="Hide whitespace changes"]')).not.toBeNull();
  expect(container.querySelector('[aria-label="Enable diff line wrapping"]')).not.toBeNull();

  // A file that is asked for by name is not left folded.
  await act(async () => selectTurn(threadRef, RunId.make("run-1"), "b.ts"));
  await openAgain();
  expect(unfolded()).toEqual(["b.ts"]);
  // Until every file is folded again.
  await press("Collapse all files");
  expect(unfolded()).toEqual([]);
});

it("shows a folded file's changes on a click on its name, and opens the file on the next", async () => {
  page.changes = patch("a.ts", "one");
  await show();
  const openFile = vi.spyOn(useRightPanelStore.getState(), "openFile");
  const pressName = () =>
    act(async () => container.querySelector<HTMLElement>("[data-title]")!.click());
  const isOpen = () => container.querySelector("section")!.getAttribute("aria-expanded");
  await act(async () =>
    container.querySelector<HTMLElement>('[aria-label="Collapse all files"]')!.click(),
  );
  expect(isOpen()).toBe("false");
  await pressName();
  expect(isOpen()).toBe("true");
  expect(openFile).not.toHaveBeenCalled();
  await pressName();
  expect(isOpen()).toBe("true");
  expect(openFile).toHaveBeenCalledExactlyOnceWith(threadRef, "a.ts");
  openFile.mockRestore();
});

it("does not fold or unfold what is on screen while an agent changes more files", async () => {
  const names = (count: number) =>
    Array.from({ length: count }, (_, index) => `file${String(index).padStart(2, "0")}.ts`);
  const changed = (files: string[]) => files.map((file) => patch(file, "new")).join("");
  const isUnfolded = (file: string) =>
    container.querySelector(`section[aria-label="${file}"]`)!.ariaExpanded === "true";
  const press = (label: string) =>
    act(async () => container.querySelector<HTMLElement>(`[aria-label="${label}"]`)!.click());

  const { selectTurn } = useDiffPanelStore.getState();

  // Twelve files are few enough to open unfolded, and the thirteenth makes it a big diff.
  page.turns = [turn(7), turn(8)];
  selectTurn(threadRef, RunId.make("run-7"));
  page.turnDiffs = { 7: changed(names(12)), 8: changed(names(20)) };
  await show();
  expect(names(12).every(isUnfolded)).toBe(true);
  page.turnDiffs[7] = changed(names(13));
  await show();
  expect(names(13).filter((file) => !isUnfolded(file))).toEqual(["file12.ts"]);

  // The other way round: a big diff starts folded, and one file of it is opened.
  await act(async () => selectTurn(threadRef, RunId.make("run-8")));
  expect(names(20).some(isUnfolded)).toBe(false);
  await press("Expand file03.ts");
  page.turnDiffs[8] = changed(names(21));
  await show();
  expect(names(21).filter(isUnfolded)).toEqual(["file03.ts"]);
});

it("shows the lines of a file that is asked for in a big diff, not only its name", async () => {
  page.turns = [turn(9)];
  page.turnDiffs = { 9: "" };
  for (let index = 10; index < 40; index += 1) page.turnDiffs[9] += patch(`b${index}.ts`, "new");
  useDiffPanelStore.getState().selectTurn(threadRef, RunId.make("run-9"), "b20.ts");
  await show();
  const unfolded = container.querySelectorAll('section[aria-expanded="true"]');
  expect([...unfolded].map((file) => file.ariaLabel)).toEqual(["b20.ts"]);
});

it("leaves the diff where it is when its chat is opened again", async () => {
  page.turns = [turn(1)];
  page.turnDiffs = { 1: patch("a.ts", "one") + patch("b.ts", "two") };
  useDiffPanelStore.getState().selectTurn(threadRef, RunId.make("run-1"), "b.ts");
  await show();
  expect(page.scrolledTo).toHaveLength(1);
  await show(false);
  await show();
  expect(page.scrolledTo).toHaveLength(1);
  // Asking for the file again shows it again.
  await act(async () =>
    useDiffPanelStore.getState().selectTurn(threadRef, RunId.make("run-1"), "b.ts"),
  );
  expect(page.scrolledTo).toHaveLength(2);
});

it("distinguishes a pending or failed branch search from no matches and finds a spaced query", async () => {
  page.changes = patch("a.ts", "one");
  page.refs = "loading";
  useDiffPanelStore.getState().selectBranchBaseRef(threadRef, "main");
  await show();
  await act(async () =>
    container.querySelector<HTMLElement>('[aria-label^="Change comparison target"]')!.click(),
  );
  const input = document.querySelector<HTMLInputElement>('input[placeholder="Search branches…"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      input,
      "fix login",
    );
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(document.body.textContent).toContain("Loading branches");
  page.refs = "failed";
  await show();
  expect(document.body.textContent).toContain("Could not load branches.");
  expect(document.body.textContent).not.toContain("No matching branches.");
  page.refs = "ready";
  await show();
  const match = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
    (option) => option.textContent === "origin/fix-login",
  );
  await act(async () => match!.click());
  expect(
    selectThreadDiffPanelSelection(useDiffPanelStore.getState().byThreadKey, threadRef),
  ).toEqual({
    kind: "branch",
    baseRef: "origin/fix-login",
  });
});

it("lets another branch be picked after the chosen one was deleted", async () => {
  page.changes = patch("a.ts", "one");
  useDiffPanelStore.getState().selectBranchBaseRef(threadRef, "deleted");
  await show();
  expect(container.textContent).toContain("There is no such branch.");
  const picker = container.querySelector<HTMLElement>('[aria-label^="Change comparison target"]')!;
  expect(picker.textContent).toBe("deleted");
  await act(async () => picker.click());
  const automatic = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
    (option) => option.textContent === "Automatic",
  )!;
  await act(async () => automatic.click());
  expect(container.querySelector('[aria-label="a.ts"]')).not.toBeNull();
});

it("labels changed binary files in the header and disables their empty expand toggle", async () => {
  page.changes = [
    "diff --git a/media/photo.png b/media/photo.png",
    "index 54aab6b..b5a4d15 100644",
    "Binary files a/media/photo.png and b/media/photo.png differ",
    "",
  ].join("\n");
  await show();
  const row = container.querySelector('section[aria-label="media/photo.png"]');
  expect(row).not.toBeNull();
  expect(row!.textContent).toContain("Binary file");
  const toggle = row!.querySelector<HTMLButtonElement>(
    'button[aria-label="Expand media/photo.png"], button[aria-label="Collapse media/photo.png"]',
  );
  expect(toggle?.disabled).toBe(true);
});
