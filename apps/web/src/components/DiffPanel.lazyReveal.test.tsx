// @vitest-environment jsdom

import { RegistryProvider } from "@effect/atom-react";
import type { CodeViewItem } from "@pierre/diffs";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import { act, useImperativeHandle, type ReactNode, type Ref } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { useDiffPanelStore } from "../diffPanelStore";

const environmentId = EnvironmentId.make("environment");
const threadId = ThreadId.make("thread");
const threadRef = { environmentId, threadId };

const state = vi.hoisted(() => ({
  reads: [] as string[],
  scrolledTo: [] as Array<{ type: string; id?: string; align?: string }>,
  intersectionCallbacks: [] as Array<(entries: Array<{ isIntersecting: boolean }>) => void>,
  treeSelect: null as ((path: string) => void) | null,
  /** A file that became a link: Git sends its deletion and its addition. */
  becameLink: null as string | null,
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
    turnDiffSummaries: [],
    inferredCheckpointTurnCountByRunId: {},
  }),
}));
vi.mock("~/state/filesystem", async (original) => ({
  ...(await original<typeof import("~/state/filesystem")>()),
  useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
}));
vi.mock("~/lib/checkpointDiffState", () => ({
  useCheckpointDiff: () => ({ data: null, error: null, isPending: false }),
}));

const fileList = [
  ...Array.from({ length: 19 }, (_, index) => ({
    path: `bulk/file-${String(index + 1).padStart(3, "0")}.ts`,
    previousPath: null,
    additions: 1,
    deletions: 0,
    version: "1",
  })),
  {
    path: "src/deleted-file.ts",
    previousPath: null,
    additions: 0,
    deletions: 2,
    version: "1",
  },
];

vi.mock("../state/review", () => ({
  reviewEnvironment: {
    diffPreview: () => "preview",
    diffFileContents: {},
    diffFilePatch: (() => {
      const family = Atom.family((key: string) => {
        const { path } = JSON.parse(key).input.request.file as { path: string };
        return Atom.make(
          Effect.promise(async () => {
            state.reads.push(path);
            if (path === state.becameLink) {
              return {
                diff: [
                  `diff --git a/${path} b/${path}`,
                  "deleted file mode 100644",
                  "index 1111111..0000000",
                  `--- a/${path}`,
                  "+++ /dev/null",
                  "@@ -1,1 +0,0 @@",
                  "-first",
                  `diff --git a/${path} b/${path}`,
                  "new file mode 120000",
                  "index 0000000..2222222",
                  "--- /dev/null",
                  `+++ b/${path}`,
                  "@@ -0,0 +1,1 @@",
                  "+target",
                  "",
                ].join("\n"),
                truncated: false,
              };
            }
            if (path === "src/deleted-file.ts") {
              return {
                diff: [
                  "diff --git a/src/deleted-file.ts b/src/deleted-file.ts",
                  "deleted file mode 100644",
                  "index 1111111..0000000",
                  "--- a/src/deleted-file.ts",
                  "+++ /dev/null",
                  "@@ -1,2 +0,0 @@",
                  "-export const legacy = true;",
                  "-export const oldValue = 123;",
                  "",
                ].join("\n"),
                truncated: false,
              };
            }
            return {
              diff: [
                `diff --git a/${path} b/${path}`,
                `--- a/${path}`,
                `+++ b/${path}`,
                "@@ -1,1 +1,2 @@",
                " first",
                "+second",
                "",
              ].join("\n"),
              truncated: false,
            };
          }),
        ).pipe(Atom.setIdleTTL(60_000));
      });
      return (target: unknown) => family(JSON.stringify(target));
    })(),
  },
}));

vi.mock("../state/vcs", async (original) => {
  const actual = await original<typeof import("../state/vcs")>();
  return { ...actual, vcsEnvironment: { ...actual.vcsEnvironment, status: () => "status" } };
});

const previewData = {
  cwd: "/w",
  generatedAt: DateTime.makeUnsafe(0),
  sources: ["working-tree", "branch-range"].map((kind) => ({
    id: kind,
    kind,
    title: "Changes",
    diff: "",
    diffHash: "lazy-big-diff",
    baseRef: "main",
    headRef: "work",
    truncated: true,
    files: fileList,
  })),
};

vi.mock("../state/query", () => ({
  useEnvironmentQuery: (query: unknown) => ({
    data: query === "preview" ? previewData : null,
    error: null,
    isPending: false,
    refresh: () => {},
  }),
}));
vi.mock("../state/use-atom-command", () => ({ useAtomCommand: () => async () => ({}) }));

vi.mock("./diffs/DiffFileTree", () => ({
  DiffFileTree: ({ onSelectFile }: { onSelectFile: (path: string) => void }) => {
    state.treeSelect = onSelectFile;
    return <div data-testid="mock-tree" />;
  },
}));

vi.mock("./diffs/StyledDiffCodeView", () => ({
  StyledDiffCodeView: ({
    items,
    renderHeaderPrefix,
    renderCodeViewFooter,
    viewerRef,
  }: {
    items: ReadonlyArray<CodeViewItem<unknown>>;
    renderHeaderPrefix: (item: unknown) => ReactNode;
    renderCodeViewFooter?: () => ReactNode;
    viewerRef?: Ref<unknown>;
  }) => {
    useImperativeHandle(viewerRef, () => {
      const instance = { getHeight: () => 400, getScrollHeight: () => 2000 };
      return {
        getInstance: () => instance,
        scrollTo: (to: { type: string; id?: string; align?: string }) => state.scrolledTo.push(to),
      };
    }, []);
    return (
      <div>
        {items.map((item) =>
          item.type !== "diff" ? null : (
            <section
              key={item.id}
              data-file-id={item.id}
              aria-label={item.fileDiff.name}
              aria-expanded={!item.collapsed}
            >
              {renderHeaderPrefix(item)}
            </section>
          ),
        )}
        {renderCodeViewFooter?.()}
      </div>
    );
  },
}));

const { default: DiffPanel } = await import("./DiffPanel");

let root: Root;
let container: HTMLElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  state.reads = [];
  state.scrolledTo = [];
  state.intersectionCallbacks = [];
  state.treeSelect = null;
  state.becameLink = null;
  vi.stubGlobal(
    "IntersectionObserver",
    class MockIntersectionObserver {
      private cb: (entries: Array<{ isIntersecting: boolean; target?: Element }>) => void;
      private active = false;
      constructor(cb: (entries: Array<{ isIntersecting: boolean; target?: Element }>) => void) {
        this.cb = cb;
      }
      observe(el: Element) {
        if (el.getAttribute("aria-label") === "Loading diff…") {
          this.active = true;
          state.intersectionCallbacks.push(this.cb);
        }
      }
      unobserve() {}
      disconnect() {
        if (!this.active) return;
        this.active = false;
        const idx = state.intersectionCallbacks.indexOf(this.cb);
        if (idx >= 0) state.intersectionCallbacks.splice(idx, 1);
      }
    },
  );
  localStorage.clear();
  localStorage.setItem("t3code.diffFileTreeOpen", "true");
  useDiffPanelStore.setState({ byThreadKey: {}, branchBaseRefByThreadKey: {} });
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("unfolds and scrolls to an unloaded deleted file from the tree without boundary auto-load pushing it away", async () => {
  await act(async () => {
    root.render(
      <RegistryProvider>
        <DiffPanel composerDraftTarget={threadRef} workspaceMutationId={null} visible />
      </RegistryProvider>,
    );
  });

  // Initial batch of 4 files loaded.
  expect(state.reads).toHaveLength(4);
  expect(state.treeSelect).not.toBeNull();

  // Click an unloaded deleted file near the end of the diff.
  await act(async () => {
    state.treeSelect!("src/deleted-file.ts");
  });

  const deletedSection = container.querySelector('section[aria-label="src/deleted-file.ts"]');
  expect(deletedSection).not.toBeNull();
  // Must unfold using the real loaded fileKey (type "deleted", not placeholder "change").
  expect(deletedSection!.getAttribute("aria-expanded")).toBe("true");
  // Must scroll to the real loaded fileKey.
  const expectedId = deletedSection!.getAttribute("data-file-id");
  expect(state.scrolledTo.at(-1)).toEqual({ type: "item", id: expectedId, align: "start" });

  // Scrolling to the jumped-to file brings the footer boundary into view.
  // Intersection must NOT auto-load prefix files above the jumped-to file and push it off screen.
  const readsAfterJump = state.reads.length;
  await act(async () => {
    for (const cb of state.intersectionCallbacks) {
      cb([{ isIntersecting: true }]);
    }
  });
  expect(state.reads.length).toBe(readsAfterJump);

  // Clicking the explicit Load more button resumes loading the remaining prefix files.
  const loadMoreButton = [...container.querySelectorAll("button")].find((b) =>
    /load more files/i.test(b.textContent ?? ""),
  );
  expect(loadMoreButton).not.toBeNull();
  await act(async () => {
    loadMoreButton!.click();
  });
  expect(state.reads.length).toBeGreaterThan(readsAfterJump);
});

it("goes on loading after a return to the loaded files when one of them became a link", async () => {
  state.becameLink = "bulk/file-001.ts";
  await act(async () => {
    root.render(
      <RegistryProvider>
        <DiffPanel composerDraftTarget={threadRef} workspaceMutationId={null} visible />
      </RegistryProvider>,
    );
  });
  expect(container.querySelectorAll('section[aria-label="bulk/file-001.ts"]')).toHaveLength(2);
  expect(state.intersectionCallbacks).toHaveLength(1);
  await act(async () => state.treeSelect!("src/deleted-file.ts"));
  expect(state.intersectionCallbacks).toHaveLength(0);
  // Four files from the start and the one jumped to, of twenty.
  expect(container.textContent).toContain("Load more files (15 remaining)");

  await act(async () => state.treeSelect!("bulk/file-004.ts"));
  expect(state.intersectionCallbacks).toHaveLength(1);
});

it("keeps the jumped-to file through a whitespace toggle, but resumes loading in another comparison", async () => {
  await act(async () => {
    root.render(
      <RegistryProvider>
        <DiffPanel composerDraftTarget={threadRef} workspaceMutationId={null} visible />
      </RegistryProvider>,
    );
  });
  const path = "src/deleted-file.ts";
  await act(async () => state.treeSelect!(path));
  const jumped = state.scrolledTo.at(-1);
  expect(jumped).toMatchObject({ type: "item", id: expect.stringContaining(path) });

  for (let toggle = 0; toggle < 2; toggle++) {
    state.scrolledTo = [];
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label$="whitespace changes"]')!
        .click();
    });
    expect(
      container.querySelector(`section[aria-label="${path}"]`)?.getAttribute("aria-expanded"),
    ).toBe("true");
    expect(state.scrolledTo.at(-1)).toEqual(jumped);
    expect(state.intersectionCallbacks).toHaveLength(0);
  }

  await act(async () => useDiffPanelStore.getState().selectGitScope(threadRef, "unstaged"));
  expect(state.intersectionCallbacks).toHaveLength(1);
  await act(async () => useDiffPanelStore.getState().selectGitScope(threadRef, "branch"));
  expect(state.intersectionCallbacks).toHaveLength(1);
});
