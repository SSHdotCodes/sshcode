// @vitest-environment jsdom

import {
  EnvironmentId,
  ProjectId,
  SourceControlProviderKind,
  type PullRequestDetailView,
  type PullRequestDiffResult,
  type PullRequestRef,
  type PullRequestReviewThread,
} from "@t3tools/contracts";
import type { CodeViewDiffItem } from "@pierre/diffs/react";
import { act, cloneElement, useEffect, type ReactElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { environmentRpcKey } from "@t3tools/client-runtime/state/runtime";

type Page = { data: unknown; error: string | null; isPending: boolean };
/** The host: its answer per page, and what a page read again gives once the host has answered. */
const host = vi.hoisted(() => ({
  pages: new Map<string | null, Page>(),
  cached: new Map<string, Page>(),
  reuse: false,
  asked: [] as Array<string | null>,
  /** The commit that a file ticked now is ticked at. */
  tickedAt: undefined as string | undefined,
  viewed: null as string[] | null,
  viewedLoaded: true,
  reveal: null as { path: string; nonce: number } | null,
  /** Says that a tick was refused. */
  revert: (_files: Array<{ path: string; viewed: boolean }>) => {},
  redraw: () => {},
}));
vi.mock("~/state/query", () => ({
  useEnvironmentQuery: (target: { environmentId: EnvironmentId; input: { cursor?: string } }) => {
    const cursor = target.input.cursor ?? null;
    const key = environmentRpcKey(target);
    const page = (host.reuse ? host.cached.get(key) : undefined) ??
      host.pages.get(cursor) ?? { data: null, error: null, isPending: true };
    host.cached.set(key, page);
    return { ...page, isSuccess: page.data !== null, refresh: refreshOf(cursor) };
  },
}));
const refreshes = new Map<string | null, () => void>();
function refreshOf(cursor: string | null) {
  let refresh = refreshes.get(cursor);
  if (refresh === undefined) {
    refresh = () => {
      host.asked.push(cursor);
      host.pages.set(cursor, {
        data: host.pages.get(cursor)?.data ?? null,
        error: null,
        isPending: true,
      });
      host.redraw();
    };
    refreshes.set(cursor, refresh);
  }
  return refresh;
}
vi.mock("~/state/pullRequests", () => ({
  pullRequestEnvironment: {
    diff: (target: unknown) => target,
  },
}));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("./usePullRequestFilesViewed", () => {
  const view = {
    enabled: false,
    loaded: false,
    refresh: () => {},
    setViewed: () => {},
    isViewed: () => false,
    isStale: () => false,
  };
  return {
    usePullRequestFilesViewed: (options: { headSha?: string; onReverted: typeof host.revert }) => {
      host.tickedAt = options.headSha;
      host.revert = options.onReverted;
      const viewed = host.viewed;
      return viewed === null
        ? view
        : {
            ...view,
            enabled: true,
            loaded: host.viewedLoaded,
            viewedCount: viewed.length,
            isViewed: (path: string) => host.viewedLoaded && viewed.includes(path),
            error: null,
          };
    },
  };
});
vi.mock("../diffs/DiffFileTree", () => ({
  DiffFileTree: ({ entries }: { entries: { path: string }[] }) => (
    <nav>{entries.map((entry) => entry.path).join(",")}</nav>
  ),
}));
vi.mock("../ui/tooltip", () => ({
  Tooltip: ({ children }: { children: ReactNode }) => children,
  TooltipTrigger: (props: { children?: ReactNode; render?: ReactElement }) =>
    props.render ? cloneElement(props.render, {}, props.children) : (props.children ?? null),
  TooltipPopup: () => null,
}));
interface ViewerInstance {
  readonly getHeight: () => number;
  readonly getScrollHeight: () => number;
}
/** What the viewer on screen was scrolled to; each file in it is 1,000 px high. */
const scrolled: number[] = [];
let instance: ViewerInstance;
interface ViewerProps {
  readonly viewerRef: (handle: object | null) => void;
  readonly onScroll: (scrollTop: number, source: object) => void;
  readonly items: ReadonlyArray<CodeViewDiffItem<unknown>>;
  readonly options: {
    readonly enableGutterUtility: boolean;
    readonly onPostRender: () => void;
    readonly onGutterUtilityClick: (range: object, context: object) => void;
  };
  readonly renderAnnotation: (annotation: object, item: object) => ReactNode;
  readonly renderCodeViewFooter: () => ReactNode;
  readonly renderHeaderPrefix: (item: object) => ReactNode;
}
let viewer: ViewerProps;
vi.mock("../diffs/StyledDiffCodeView", () => ({
  StyledDiffCodeView: (props: ViewerProps) => {
    viewer = props;
    const { viewerRef } = props;
    useEffect(() => {
      instance = { getHeight: () => 500, getScrollHeight: () => viewer.items.length * 1_000 };
      const own = instance;
      viewerRef({
        getInstance: () => own,
        scrollTo: ({ position }: { position: number }) => scrolled.push(position),
      });
      return () => viewerRef(null);
    }, [viewerRef]);
    return (
      <div data-viewer>
        {props.items.map((item) => (
          <section key={item.id} data-file={item.fileDiff.name} data-folded={item.collapsed}>
            {props.renderHeaderPrefix(item)}
            {item.annotations?.map((annotation) => (
              <div
                key={`${annotation.side}:${annotation.lineNumber}`}
                data-line={annotation.lineNumber}
              >
                {props.renderAnnotation(annotation, item)}
              </div>
            ))}
          </section>
        ))}
        {props.renderCodeViewFooter()}
      </div>
    );
  },
}));

import PullRequestCodeTab from "./PullRequestCodeTab";
import { setKeptText } from "~/hooks/useKeptText";
import { receiveWindowMessage } from "~/chatWindow/windowMessages";
import { pullRequestReviewKey, usePullRequestReviewStore } from "./pullRequestReviewStore";

const reference: PullRequestRef = {
  projectId: ProjectId.make("project"),
  repository: "owner/repo",
  number: 1,
};
const detail = {
  ...reference,
  provider: SourceControlProviderKind.make("github"),
  headSha: "first",
  updatedAt: "2026-09-01T00:00:00Z",
  reviewThreads: [],
  commits: [],
  changedFiles: 3,
  viewer: "me",
  capabilities: {
    edit: { changeRequest: true, comment: true },
    review: { inlineComment: true, reply: true, resolve: false, verdicts: [] },
  },
  viewerPermissions: { comment: true, resolve: false },
} as unknown as PullRequestDetailView;

const conversation: PullRequestReviewThread = {
  id: "thread",
  path: "a.ts",
  side: "right",
  line: 2,
  isResolved: false,
  isOutdated: false,
  comments: [
    {
      id: "remark",
      author: { login: "me", name: null, avatarUrl: null },
      body: "Old words",
      createdAt: "2026-09-01T00:00:00Z",
      url: null,
      canEdit: true,
    } as unknown as PullRequestReviewThread["comments"][number],
  ],
};

/** A rebase writes all its commits in the same second. */
const rebased = ["first", "second", "third"].map((oid) => ({
  oid,
  messageHeadline: oid,
  committedDate: "2026-09-01T00:00:00Z",
}));

const patch = (path: string, line: number, text: string, added = 1) =>
  [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -${line},1 +${line},${added + 1} @@`,
    " kept",
    ...Array.from({ length: added }, () => `+${text}`),
    "",
  ].join("\n");
function answer(cursor: string | null, patchText: string, nextCursor: string | null = null) {
  const data: PullRequestDiffResult = { patch: patchText, truncated: false, nextCursor };
  host.pages.set(cursor, { data, error: null, isPending: false });
}

let root: Root;
let container: HTMLDivElement;
let head = "first";
let commit: string | null = null;
let refreshToken = 0;
let sentinels: Array<() => void> = [];
/** Draws the tab over what the host has now. */
host.redraw = () =>
  root.render(
    <PullRequestCodeTab
      scrollerRef={noop}
      environmentId={environmentId}
      reference={reference}
      detail={detailAt(head)}
      selectedCommitOid={commit}
      onSelectedCommitChange={noop}
      onPlaceRestored={restored}
      onRefresh={noop}
      revealRequest={host.reveal}
      refreshToken={refreshToken}
    />,
  );
/** Another one for each test, as the tab remembers what was left open in a diff. */
let environmentId = EnvironmentId.make("computer");
let computers = 0;
const noop = () => {};
const restored = vi.fn();
const details = new Map<string, PullRequestDetailView>();
function detailAt(headSha: string) {
  if (!details.has(headSha)) {
    const reviewThreads = headSha === "with a conversation" ? [conversation] : [];
    const commits = headSha === "rebased" ? rebased : [];
    details.set(headSha, { ...detail, headSha, reviewThreads, commits });
  }
  return details.get(headSha)!;
}
const draw = () => act(async () => host.redraw());
const files = () =>
  [...container.querySelectorAll("[data-file]")].map((file) => file.getAttribute("data-file"));
const box = () => container.querySelector("textarea");
const press = (label: string) =>
  act(async () => {
    [...container.querySelectorAll("button")]
      .find((button) => button.textContent === label)!
      .click();
  });
const type = (text: string) =>
  act(async () => {
    const area = box()!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, text);
    area.dispatchEvent(new Event("input", { bubbles: true }));
  });
const commentOn = (path: string, line: number) =>
  act(async () => {
    const item = viewer.items.find((candidate) => candidate.fileDiff.name === path)!;
    viewer.options.onGutterUtilityClick({ start: line, end: line, side: "additions" }, { item });
  });
/** Brings the next page in, as reaching the end of the files does. */
const readOn = () => act(async () => sentinels.at(-1)!());

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  sentinels = [];
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(seen: (entries: Array<{ isIntersecting: boolean }>) => void) {
        sentinels.push(() => seen([{ isIntersecting: true }]));
      }
      observe() {}
      disconnect() {}
    },
  );
  host.viewed = null;
  host.viewedLoaded = true;
  host.reveal = null;
  host.pages.clear();
  host.cached.clear();
  host.reuse = false;
  host.asked.length = 0;
  scrolled.length = 0;
  restored.mockClear();
  head = "first";
  commit = null;
  environmentId = EnvironmentId.make(`computer ${++computers}`);
  refreshToken = 0;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  answer(null, patch("a.ts", 1, "one"), "2");
  answer("2", patch("b.ts", 1, "two"), "3");
  answer("3", patch("c.ts", 1, "three"));
  await draw();
  await readOn();
  await readOn();
  expect(files()).toEqual(["a.ts", "b.ts", "c.ts"]);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  usePullRequestReviewStore.setState({ drafts: {}, summaries: {} });
  localStorage.clear();
  vi.unstubAllGlobals();
});

it("keeps the diff on screen while it is read again, and when that fails", async () => {
  const viewed = container.querySelector("[data-viewer]");
  refreshToken = 1;
  await draw();
  expect(host.asked).toEqual([null]);
  expect(files()).toEqual(["a.ts", "b.ts", "c.ts"]);

  host.pages.set(null, { ...host.pages.get(null)!, error: "Rate limited", isPending: false });
  await draw();
  expect(files()).toEqual(["a.ts", "b.ts", "c.ts"]);

  refreshToken = 2;
  await draw();
  answer(null, patch("a.ts", 1, "one"), "2");
  await draw();
  expect(files()).toEqual(["a.ts", "b.ts", "c.ts"]);
  expect(container.querySelector("[data-viewer]")).toBe(viewed);
  // Nobody pushed, so the pages after the first are not asked for again.
  expect(host.asked).toEqual([null, null]);
});

it("reopens a cached diff without announcing an empty change or parsing its files again", async () => {
  const previous = viewer.items[0]!.fileDiff;
  await act(async () => root.unmount());
  root = createRoot(container);
  host.reuse = true;
  const removed: string[] = [];
  const observer = new MutationObserver((changes) => {
    for (const { removedNodes } of changes) {
      for (const node of removedNodes) removed.push(node.textContent ?? "");
    }
  });
  observer.observe(container, { subtree: true, childList: true });
  try {
    await draw();
    expect(files()).toEqual(["a.ts"]);
    expect.soft(removed.join("")).not.toContain("This pull request has no file changes.");
    expect(viewer.items[0]!.fileDiff).toBe(previous);
  } finally {
    observer.disconnect();
  }
});

it("does not reuse the last commit's cached pages when reopening after a push", async () => {
  await act(async () => root.unmount());
  root = createRoot(container);
  head = "second";
  host.reuse = true;
  answer(null, patch("new-first.ts", 1, "first"), "2");
  answer("2", patch("new-last.ts", 1, "last"));
  await draw();
  await readOn();
  expect(files()).toEqual(["new-first.ts", "new-last.ts"]);
  expect(host.tickedAt).toBe("second");
});

it("checks the first page before using a new last page after a push", async () => {
  head = "second";
  answer("3", patch("new-last.ts", 1, "third page after push"));
  await draw();
  expect(files()).toEqual(["a.ts", "b.ts", "c.ts"]);
  expect(host.tickedAt).toBe("first");
  expect(host.asked).toEqual([null]);
  answer(null, patch("new-first.ts", 1, "first page after push"));
  await draw();
  expect(files()).toEqual(["new-first.ts"]);
  expect(host.tickedAt).toBe("second");
});

it("starts over if another push lands while checking the second page", async () => {
  head = "second";
  await draw();
  answer(null, patch("a.ts", 1, "one"), "2");
  await draw();
  expect(host.asked).toEqual([null, "2"]);
  head = "third";
  answer("2", patch("second.ts", 1, "second push"), "3");
  await draw();
  expect(host.asked).toEqual([null, "2", null]);
  expect(host.tickedAt).toBe("first");
  answer(null, patch("third.ts", 1, "third push"));
  await draw();
  expect(files()).toEqual(["third.ts"]);
  expect(host.tickedAt).toBe("third");
});

it("finds what a push changed on a later page only", async () => {
  head = "second";
  refreshToken = 1;
  await draw();
  answer(null, patch("a.ts", 1, "one"), "2");
  await draw();
  expect(host.asked).toEqual([null, "2"]);
  expect(files()).toEqual(["a.ts", "b.ts", "c.ts"]);
  answer("2", patch("new.ts", 1, "pushed"), "3");
  await draw();
  expect(files()).toEqual(["a.ts", "new.ts"]);
});

/** Opens another pull request with these files, as the first test's one was opened. */
const openAnother = async (patches: string, changedFiles: number, next: string | null = null) => {
  await act(async () => root.unmount());
  root = createRoot(container);
  environmentId = EnvironmentId.make(`computer ${++computers}`);
  head = `${changedFiles} files`;
  details.set(head, { ...detailAt(head), changedFiles });
  answer(null, patches, next);
  await draw();
};
const foldedFiles = () =>
  [...container.querySelectorAll("[data-folded='true']")].map((file) =>
    file.getAttribute("data-file"),
  );

it("opens a small file unfolded and a big one folded, and many files as a list", async () => {
  expect(foldedFiles()).toEqual([]);
  await openAnother(patch("a.ts", 1, "one") + patch("lock.json", 1, "two", 401), 2);
  expect(foldedFiles()).toEqual(["lock.json"]);
  await openAnother(patch("a.ts", 1, "one"), 13, "2");
  expect(foldedFiles()).toEqual(["a.ts"]);
});

it("opens files that were viewed before folded, also when that is known later", async () => {
  host.viewed = ["b.ts"];
  await openAnother(patch("a.ts", 1, "one") + patch("b.ts", 1, "two"), 2);
  expect(foldedFiles()).toEqual(["b.ts"]);

  host.viewedLoaded = false;
  await openAnother(patch("a.ts", 1, "one") + patch("b.ts", 1, "two"), 2);
  expect(foldedFiles()).toEqual([]);
  host.viewedLoaded = true;
  await draw();
  expect(foldedFiles()).toEqual(["b.ts"]);
  // Another computer ticks a file: nothing folds while it is read.
  host.viewed = ["a.ts", "b.ts"];
  await draw();
  expect(foldedFiles()).toEqual(["b.ts"]);
});

it.each(["unfold", "comment", "scroll", "reveal", "focus"])(
  "does not fold the diff under a reader when viewed marks arrive after %s",
  async (action) => {
    host.viewed = ["a.ts"];
    host.viewedLoaded = false;
    await openAnother(patch("a.ts", 1, "one") + patch("b.ts", 1, "two"), 2);
    if (action === "unfold") {
      for (const label of ["Collapse diff", "Expand diff"]) {
        await act(async () =>
          container
            .querySelector<HTMLElement>(`[data-file='a.ts'] [aria-label='${label}']`)!
            .click(),
        );
      }
    } else if (action === "comment") {
      await commentOn("a.ts", 2);
      await type("Keep this line");
    } else if (action === "scroll") {
      await act(async () => viewer.onScroll(120, instance));
    } else if (action === "focus") {
      await act(async () =>
        container
          .querySelector<HTMLElement>('[data-file="a.ts"] [aria-label="Collapse diff"]')!
          .focus(),
      );
    } else {
      host.reveal = { path: "a.ts", nonce: 1 };
      await draw();
    }
    expect(foldedFiles()).toEqual([]);
    host.viewedLoaded = true;
    await draw();
    expect(foldedFiles()).toEqual([]);
    expect(container.textContent).toContain("1 / 2");
  },
);

it("does not remember a late viewed mark as the reader's own fold", async () => {
  host.viewed = ["a.ts"];
  host.viewedLoaded = false;
  await openAnother(patch("a.ts", 1, "one"), 1);
  host.viewedLoaded = true;
  await draw();
  expect(foldedFiles()).toEqual(["a.ts"]);
  await act(async () => root.unmount());
  root = createRoot(container);
  host.viewed = [];
  await draw();
  expect(foldedFiles()).toEqual([]);
});

it("keeps an unfinished comment open when its page arrives after reopening the diff", async () => {
  await commentOn("b.ts", 2);
  await type("Keep this line");
  await act(async () => root.unmount());
  root = createRoot(container);
  host.viewed = ["b.ts"];
  await draw();
  await readOn();
  expect(box()?.value).toBe("Keep this line");
  expect(foldedFiles()).toEqual([]);
});

it("brings files that are still to come the way all of them were asked to be", async () => {
  await openAnother(patch("a.ts", 1, "one"), 3, "2");
  await act(async () =>
    container.querySelector<HTMLElement>('[aria-label="Collapse all files"]')!.click(),
  );
  await readOn();
  expect(files()).toEqual(["a.ts", "b.ts"]);
  expect(foldedFiles()).toEqual(["a.ts", "b.ts"]);
  await act(async () =>
    container.querySelector<HTMLElement>('[aria-label="Expand all files"]')!.click(),
  );
  await readOn();
  expect(files()).toEqual(["a.ts", "b.ts", "c.ts"]);
  expect(foldedFiles()).toEqual([]);
});

it("collapses even a previously expanded page still loading on a return visit", async () => {
  const toggle = (label: string) =>
    act(async () => container.querySelector<HTMLElement>(`[aria-label="${label}"]`)!.click());
  await toggle("Collapse all files");
  await toggle("Expand all files");
  await act(async () => root.unmount());
  root = createRoot(container);
  await draw();
  expect(files()).toEqual(["a.ts"]);
  await toggle("Collapse all files");
  await readOn();
  await readOn();
  expect(foldedFiles()).toEqual(["a.ts", "b.ts", "c.ts"]);
});

it("keeps a file folded or unfolded when a push changes it", async () => {
  expect(foldedFiles()).toEqual([]);
  refreshToken = 1;
  await draw();
  answer(null, patch("a.ts", 1, "pushed", 401), "2");
  await draw();
  expect(files()).toContain("a.ts");
  expect(foldedFiles()).toEqual([]);
  await act(async () =>
    container
      .querySelector<HTMLElement>("[data-file='a.ts'] [aria-label='Collapse diff']")!
      .click(),
  );
  refreshToken = 2;
  await draw();
  answer(null, patch("a.ts", 1, "pushed again"), "2");
  await draw();
  expect(foldedFiles()).toEqual(["a.ts"]);
});

it("lists an outdated conversation separately even when its old line still exists", async () => {
  head = "outdated";
  details.set(head, { ...detailAt(head), reviewThreads: [{ ...conversation, isOutdated: true }] });
  await draw();
  expect(container.querySelector("[data-viewer]")?.textContent).not.toContain("Old words");
  const offDiff = [...container.querySelectorAll("button")].find((button) =>
    button.textContent?.includes("Conversations not on the current diff"),
  );
  await act(async () => offDiff!.click());
  expect(container.textContent).toContain("Old words");
});

it("keeps a comment being written when a push changes its file", async () => {
  await commentOn("a.ts", 2);
  await type("Why not two?");
  expect(viewer.options.enableGutterUtility).toBe(false);

  head = "second";
  refreshToken = 1;
  await draw();
  answer(null, patch("a.ts", 40, "moved"), "2");
  await draw();
  expect(box()?.value).toBe("Why not two?");

  await press("Add to review");
  expect(box()).toBeNull();
  // It still says which commit its line belongs to, as the line is another one now.
  expect(usePullRequestReviewStore.getState().drafts[pullRequestReviewKey(reference)]).toEqual([
    expect.objectContaining({ body: "Why not two?", path: "a.ts", headSha: "first" }),
  ]);
  await commentOn("a.ts", 41);
  expect(box()?.value).toBe("");
});

it.each(["another tab of the panel", "one of its commits"])(
  "still has the open comment box and the folded file after a look at %s",
  async (place) => {
    const folded = () => container.querySelector('[data-file="b.ts"]')?.getAttribute("data-folded");
    await commentOn("a.ts", 2);
    await type("Why not two?");
    await act(async () =>
      container
        .querySelector<HTMLElement>('[data-file="b.ts"] [aria-label="Collapse diff"]')!
        .click(),
    );
    expect(folded()).toBe("true");

    if (place === "one of its commits") {
      commit = "abc";
      await draw();
      expect(box()).toBeNull();
      await readOn();
      expect(folded()).toBe("false");
      commit = null;
    } else {
      await act(async () => root.unmount());
      root = createRoot(container);
    }
    await draw();
    await readOn();
    expect(box()?.value).toBe("Why not two?");
    expect(folded()).toBe("true");

    // Once it is sent, coming back opens nothing.
    await press("Add to review");
    await act(async () => root.unmount());
    root = createRoot(container);
    await draw();
    expect(box()).toBeNull();
  },
);

it("unfolds a draft only in its own diff when switching commits", async () => {
  const collapseFile = () =>
    act(async () =>
      container
        .querySelector<HTMLElement>('[data-file="a.ts"] [aria-label="Collapse diff"]')!
        .click(),
    );
  commit = "abc";
  await draw();
  await collapseFile();
  expect(foldedFiles()).toEqual(["a.ts"]);
  commit = null;
  await draw();
  await commentOn("a.ts", 2);
  await type("Keep this in my review");
  await collapseFile();
  commit = "abc";
  await draw();
  expect.soft(foldedFiles()).toEqual(["a.ts"]);
  commit = null;
  await draw();
  expect(foldedFiles()).toEqual([]);
  expect(box()?.value).toBe("Keep this in my review");
});

it("names the commit of the diff on screen when the page already knows a newer one", async () => {
  head = "second";
  refreshToken = 1;
  await draw();
  // The host has not answered yet, so these are still the lines of the first commit.
  expect(files()).toEqual(["a.ts", "b.ts", "c.ts"]);
  await commentOn("a.ts", 2);
  await type("Why not two?");
  await press("Add to review");
  expect(usePullRequestReviewStore.getState().drafts[pullRequestReviewKey(reference)]).toEqual([
    expect.objectContaining({ body: "Why not two?", headSha: "first" }),
  ]);
  expect(host.tickedAt).toBe("first");
  // Its card stands on the line it was written on until the new lines are here.
  const moved = "written before the last push";
  expect(container.textContent).not.toContain(moved);
  answer(null, patch("a.ts", 1, "pushed"), "2");
  await draw();
  expect(container.textContent).toContain(moved);
  expect(host.tickedAt).toBe("second");
});

it("names the new commit also when the page learns of it after the diff did", async () => {
  // The list saw the push first, so the diff is read again before the page has the new commit.
  refreshToken = 1;
  await draw();
  answer(null, patch("a.ts", 1, "pushed"));
  await draw();
  expect(files()).toEqual(["a.ts"]);
  head = "second";
  await draw();
  expect(host.asked).toEqual([null, null]);
  answer(null, patch("a.ts", 1, "pushed"));
  await draw();

  await commentOn("a.ts", 2);
  await type("Why not two?");
  await press("Add to review");
  expect(usePullRequestReviewStore.getState().drafts[pullRequestReviewKey(reference)]).toEqual([
    expect.objectContaining({ body: "Why not two?", headSha: "second" }),
  ]);
  expect(host.tickedAt).toBe("second");
  expect(host.asked).toEqual([null, null]);
});

it("keeps a comment being written when whitespace changes are hidden or shown", async () => {
  await commentOn("a.ts", 2);
  await type("Why not two?");
  const hide = () => container.querySelector<HTMLElement>('[aria-label*="whitespace changes"]')!;
  await act(async () => hide().click());
  expect(box()?.value).toBe("Why not two?");
  await act(async () => hide().click());
  expect(box()?.value).toBe("Why not two?");
});

it("unfolds a file again whose tick was refused", async () => {
  const isFolded = () => container.querySelector('[data-file="a.ts"]')!.getAttribute("data-folded");
  const fold = () =>
    act(async () => container.querySelector<HTMLElement>('[data-file="a.ts"] button')!.click());
  expect(isFolded()).toBe("false");
  // As ticking it does.
  await fold();
  expect(isFolded()).toBe("true");
  await act(async () => host.revert([{ path: "a.ts", viewed: true }]));
  expect(isFolded()).toBe("false");
});

it("offers the lines again when the file of a comment left the diff", async () => {
  await commentOn("a.ts", 2);
  refreshToken = 1;
  await draw();
  answer(null, patch("other.ts", 1, "one"));
  await draw();
  expect(files()).toEqual(["other.ts"]);
  expect(viewer.options.enableGutterUtility).toBe(true);
});

it("hides an open draft, its recovery banner and the pending comment without moving its line", async () => {
  await commentOn("a.ts", 2);
  await type("Please keep this");
  expect(box()?.ariaLabel).toContain("a.ts:2");
  await act(async () =>
    receiveWindowMessage({ type: "settings", patch: { screenRecordingPrivacy: true } }),
  );
  expect(box()?.ariaLabel).toMatch(/File \w+:2$/);
  head = "second";
  answer(null, patch("other.ts", 1, "one"));
  await draw();
  expect(container.textContent).toMatch(/Draft from before the last push · File \w+:2/);
  expect(box()?.ariaLabel).toMatch(/File \w+:2$/);
  await press("Add to review");
  expect(container.textContent).not.toContain("a.ts:2");
  expect(usePullRequestReviewStore.getState().drafts[pullRequestReviewKey(reference)]).toEqual([
    expect.objectContaining({ path: "a.ts", body: "Please keep this" }),
  ]);
  await act(async () =>
    receiveWindowMessage({ type: "settings", patch: { screenRecordingPrivacy: false } }),
  );
  expect(container.textContent).toContain("a.ts:2");
});

it("keeps an unfinished line comment reachable after a push removes its file", async () => {
  await commentOn("a.ts", 2);
  await type("Please keep the fallback");
  head = "second";
  answer(null, patch("other.ts", 1, "one"));
  await draw();
  expect(files()).toEqual(["other.ts"]);
  expect(box()?.value).toBe("Please keep the fallback");
  expect(container.textContent).toContain("a.ts:2");
  await press("Add to review");
  expect(box()).toBeNull();
  expect(usePullRequestReviewStore.getState().drafts[pullRequestReviewKey(reference)]).toEqual([
    expect.objectContaining({
      path: "a.ts",
      position: { kind: "added", newLine: 2 },
      headSha: "first",
    }),
  ]);
  expect(container.textContent).toContain("Please keep the fallback");
  await act(async () =>
    container.querySelector<HTMLButtonElement>('[aria-label="Discard this comment"]')!.click(),
  );
  expect(container.textContent).not.toContain("Please keep the fallback");
});

it("can replace the entire text of a restored comment without losing the editor", async () => {
  const address = JSON.stringify({
    path: "old.ts",
    oldPath: null,
    position: { kind: "added", newLine: 2 },
    headSha: "older",
  });
  const key = `pull-request-line:${environmentId}:${pullRequestReviewKey(reference)}:${address}`;
  await act(async () => setKeptText(key, "First thought"));
  expect(box()?.value).toBe("First thought");
  await act(async () => box()!.focus());
  await type("");
  expect(box()).not.toBeNull();
  await type("Better wording");
  await press("Add to review");
  expect(box()).toBeNull();
  expect(container.textContent).toContain("Better wording");
});

/** A frame later, which is when a new box has taken the cursor. */
const frame = () =>
  act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));

it.each(["comment", "reply", "edit"])(
  "leaves the cursor in the message box when the diff draws a half-written %s again",
  async (kind) => {
    if (kind === "comment") await commentOn("a.ts", 2);
    else {
      head = "with a conversation";
      await draw();
      if (kind === "reply") await press("Reply");
      else
        await act(async () =>
          container.querySelector<HTMLElement>('[aria-label="Edit comment"]')!.click(),
        );
    }
    await frame();
    expect(document.activeElement).toBe(box());
    await type("Half a sen");

    const pushed = async (text: string) => {
      refreshToken += 1;
      await draw();
      answer(null, patch("a.ts", 1, text), "2");
      await draw();
      await frame();
    };
    // Its own cursor comes back to it.
    await pushed("pushed");
    expect(box()?.value).toBe("Half a sen");
    expect(document.activeElement).toBe(box());

    const message = document.body.appendChild(document.createElement("textarea"));
    message.focus();
    await pushed("pushed again");
    expect(box()?.value).toBe("Half a sen");
    expect(document.activeElement).toBe(message);
    message.remove();
  },
);

it("lists the last commit of a rebase first", async () => {
  head = "rebased";
  await draw();
  await act(async () =>
    container.querySelector<HTMLElement>('[aria-label="Diff scope: All commits"]')!.click(),
  );
  const names = [...document.querySelectorAll('[role="menuitemradio"]')].map((item) =>
    item.textContent?.replace(/(.+)\1$/u, "$1"),
  );
  expect(names).toEqual(["All commits", "third", "second", "first"]);
});

it("comes back to where its code was left, also when that is on a later page", async () => {
  const reopen = async () => {
    await act(async () => root.unmount());
    root = createRoot(container);
    await draw();
  };
  await act(async () => viewer.onScroll(2_300, instance));
  await reopen();
  // The pages the reader had loaded come in by themselves until the place is there.
  expect(files()).toEqual(["a.ts", "b.ts", "c.ts"]);
  // 32 px of sticky file header are the viewer's own.
  expect(scrolled).toEqual([2_332]);
  // The page is told, as its header folds under the reader otherwise and moves the code.
  expect(restored).toHaveBeenCalledOnce();

  // Folding every file leaves no place to come back to.
  await act(async () => container.querySelector<HTMLElement>("[aria-label$='all files']")!.click());
  scrolled.length = 0;
  await reopen();
  expect(scrolled).toEqual([]);
});

const toggleViewed = () =>
  act(async () => {
    container.querySelector<HTMLButtonElement>('[aria-label="Hide viewed files"]')!.click();
  });

it("filters the tree and diff together and brings a changed file back", async () => {
  expect(container.querySelector('[aria-label="Hide viewed files"]')).toBeNull();
  host.viewed = ["a.ts", "c.ts"];
  await draw();
  await act(async () =>
    container.querySelector<HTMLButtonElement>('[aria-label="Show file tree"]')!.click(),
  );
  await toggleViewed();
  expect(files()).toEqual(["b.ts"]);
  expect(container.querySelector("nav")?.textContent).toBe("b.ts");
  expect(container.textContent).toContain("2 / 3");
  host.viewed = ["a.ts", "b.ts", "c.ts"];
  await draw();
  expect(files()).toEqual([]);
  expect(container.textContent).toContain("All files viewed");
  host.viewed = ["a.ts", "b.ts"];
  await draw();
  expect(files()).toEqual(["c.ts"]);
  await toggleViewed();
  expect(files()).toEqual(["a.ts", "b.ts", "c.ts"]);
});

it("keeps an open comment and reveals a viewed file requested by another tab", async () => {
  await commentOn("a.ts", 2);
  await type("Still writing");
  host.viewed = ["a.ts", "b.ts"];
  await draw();
  await toggleViewed();
  expect(files()).toEqual(["a.ts", "c.ts"]);
  expect(box()?.value).toBe("Still writing");
  host.reveal = { path: "b.ts", nonce: 1 };
  await draw();
  expect(files()).toContain("b.ts");
  expect(box()?.value).toBe("Still writing");
});

it("keeps loading when the first page was all viewed", async () => {
  await act(async () => root.unmount());
  root = createRoot(container);
  host.viewed = ["a.ts"];
  await draw();
  await toggleViewed();
  expect(files()).toEqual([]);
  expect(container.textContent).not.toContain("All files viewed");
  await readOn();
  expect(files()).toEqual(["b.ts"]);
  await toggleViewed();
});

it("distinguishes a failed refresh from a failed next page on a partial diff", async () => {
  await act(async () => root.unmount());
  root = createRoot(container);
  await draw();
  expect(files()).toEqual(["a.ts"]);
  head = "second";
  host.pages.delete(null);
  await draw();
  host.pages.set(null, { data: null, isPending: false, error: "Rate limited" });
  await draw();
  expect(container.textContent).toContain("Rate limited This diff may be out of date.");
  expect(container.textContent).not.toContain("The rest of this diff could not be loaded.");
  await press("Try again");
  expect(host.asked).toEqual([null]);
  answer(null, patch("new.ts", 1, "pushed"), "2");
  await draw();
  expect(files()).toEqual(["new.ts"]);
  expect(container.textContent).not.toContain("out of date");

  host.pages.set("2", { data: null, isPending: false, error: "Offline" });
  await readOn();
  expect(container.textContent).toContain("The rest of this diff could not be loaded.");
  expect(container.textContent).not.toContain("out of date");
  await press("Try again");
  expect(host.asked).toEqual([null, "2"]);
});

it("warns and retries when a push cannot replace a fully loaded diff", async () => {
  head = "second";
  host.pages.delete(null);
  await draw();
  host.pages.set(null, { data: null, isPending: false, error: "Rate limited" });
  await draw();
  expect(files()).toEqual(["a.ts", "b.ts", "c.ts"]);
  expect(host.tickedAt).toBe("first");
  expect(container.textContent).toContain("Rate limited");
  await press("Try again");
  expect(host.asked).toEqual([null]);
  answer(null, patch("new.ts", 1, "pushed"));
  await draw();
  expect(files()).toEqual(["new.ts"]);
  expect(host.tickedAt).toBe("second");
  expect(container.textContent).not.toContain("Try again");
});

it("uses a new head's first page already fetched by the guide", async () => {
  head = "second";
  answer(null, patch("cached.ts", 1, "already here"));
  await draw();
  expect(files()).toEqual(["cached.ts"]);
  expect(host.tickedAt).toBe("second");
  expect(host.asked).toEqual([]);
});
