// @vitest-environment jsdom

import type { CodeViewItem, SelectedLineRange } from "@pierre/diffs";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { Activity, act, useImperativeHandle, type ReactNode, type Ref } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { useComposerDraftStore } from "../composerDraftStore";
import { useDiffPanelStore, selectThreadDiffPanelSelection } from "../diffPanelStore";
import type { TurnDiffSummary } from "../types";

const environmentId = EnvironmentId.make("environment");
const threadId = ThreadId.make("thread");
const threadRef = { environmentId, threadId };

const page = vi.hoisted(() => ({
  turns: [] as unknown[],
  refs: "ready" as "loading" | "failed" | "ready",
  changes: "",
  status: null as { refName: string; branchChanges: { insertions: number } } | null,
  outside: "",
  turnDiffs: {} as Record<number, string>,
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
  useThreadProjection: () => null,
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
  useCheckpointDiff: ({ toTurnCount }: { toTurnCount: number | null }) => ({
    data: toTurnCount === null ? null : { diff: page.turnDiffs[toTurnCount] ?? "" },
    error: null,
    isPending: false,
  }),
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
        }));
        preview = { diff, data: { cwd: "/w", generatedAt: DateTime.makeUnsafe(0), sources } };
      }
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
    useImperativeHandle(viewerRef, () => {
      const instance = { getHeight: () => 100, getScrollHeight: () => 1_000 };
      return { getInstance: () => instance, scrollTo: (to: unknown) => page.scrolledTo.push(to) };
    }, []);
    return items.map((item) =>
      item.type !== "diff" ? null : (
        <section key={item.id} aria-label={item.fileDiff.name} aria-expanded={!item.collapsed}>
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
  page.turns = [];
  page.refs = "ready";
  page.changes = "";
  page.status = null;
  page.outside = "";
  page.turnDiffs = {};
  page.scrolledTo = [];
  page.failed = null;
  useDiffPanelStore.setState({ byThreadKey: {}, branchBaseRefByThreadKey: {} });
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
