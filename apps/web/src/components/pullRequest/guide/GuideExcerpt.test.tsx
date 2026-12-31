// @vitest-environment jsdom
import type { SelectedLineRange } from "@pierre/diffs";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { getRenderablePatch } from "~/lib/diffRendering";
import { receiveWindowMessage } from "~/chatWindow/windowMessages";

interface ViewerProps {
  readonly options: { readonly onLineSelectionEnd: (range: SelectedLineRange | null) => void };
  readonly lineAnnotations: ReadonlyArray<unknown>;
  readonly selectedLines: SelectedLineRange | null;
  readonly renderAnnotation: (annotation: unknown) => ReactNode;
}
const viewer = vi.hoisted(() => ({ props: null as unknown }));

vi.mock("../../DiffWorkerPoolProvider", () => ({
  DiffWorkerPoolProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@pierre/diffs/react", () => ({
  FileDiff: (props: ViewerProps) => {
    viewer.props = props;
    return props.lineAnnotations.map((annotation, index) => (
      <div key={index}>{props.renderAnnotation(annotation)}</div>
    ));
  },
}));
vi.mock("~/hooks/useTheme", () => ({ useResolvedTheme: () => "dark" }));
vi.mock("../../diffs/DiffCommentAnnotation", () => ({
  DiffCommentAnnotation: (props: {
    secondaryAction?: { readonly onAction: (text: string) => void };
  }) => (
    <button type="button" onClick={() => props.secondaryAction?.onAction("Why is this here?")}>
      Ask agent
    </button>
  ),
}));

import { GuideExcerpt } from "./GuideExcerpt";
import { GuideStop } from "./GuideStop";

// Lines 10 to 14 of the new file; the bar above can load lines 1 to 9.
const patch = getRenderablePatch(
  [
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -10,3 +10,5 @@",
    " ten",
    "+eleven",
    "+twelve",
    " thirteen",
    " fourteen",
  ].join("\n"),
);
const file = patch?.kind === "files" ? patch.files[0]! : null;

beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
afterEach(() => vi.unstubAllGlobals());

it("masks a stop's files, notes and loading or missing excerpt while keeping its Code target", async () => {
  const container = document.createElement("div");
  const view = createRoot(container);
  const path = "src/zuqexcerpt.ts";
  const open = vi.fn();
  const show = (loading: boolean) =>
    act(async () =>
      view.render(
        <GuideStop
          stop={{
            title: "First stop",
            summary: "",
            attention: null,
            questions: [],
            excerpts: [{ path, start: 1, end: 2, side: "new", caption: "" }],
            files: [{ path: "src/zuqother.ts" }],
            notes: [{ path, line: 2, title: "Note", body: "" }],
          }}
          files={new Map()}
          index={0}
          stopCount={1}
          nextTitle={null}
          loadDiffFiles={vi.fn()}
          diffLoading={loading}
          commenting={null}
          railOpen={false}
          onRailOpenChange={vi.fn()}
          stopList={null}
          onStep={vi.fn()}
          onAsk={null}
          onFinish={null}
          onOpenFile={open}
        />,
      ),
    );
  try {
    await show(true);
    expect(container.textContent).toContain("Loading " + path);
    expect(container.textContent).toContain("zuqexcerpt.ts:2");
    expect(container.textContent).toContain("src/zuqother.ts");
    await act(async () =>
      receiveWindowMessage({ type: "settings", patch: { screenRecordingPrivacy: true } }),
    );
    expect(container.textContent).not.toContain("zuq");
    await show(false);
    expect(container.textContent).not.toContain("zuq");
    await act(async () =>
      [...container.querySelectorAll("button")]
        .find((b) => b.textContent === "Open in Code")!
        .click(),
    );
    expect(open).toHaveBeenCalledWith(path);
  } finally {
    act(() => view.unmount());
    await act(async () =>
      receiveWindowMessage({ type: "settings", patch: { screenRecordingPrivacy: false } }),
    );
  }
});

it.each([
  ["down from lines the diff does not hold", { start: 7, end: 12 }, { start: 10, end: 12 }],
  ["inside the diff", { start: 11, end: 12 }, { start: 11, end: 12 }],
  [
    "from the old side to the new one",
    { start: 10, side: "deletions", end: 10, endSide: "additions" },
    { start: 10, side: "deletions", end: 10, endSide: "additions" },
  ],
  [
    "from an old line the diff does not hold",
    { start: 2, side: "deletions", end: 12, endSide: "additions" },
    { start: 12, end: 12 },
  ],
] satisfies ReadonlyArray<[string, SelectedLineRange, SelectedLineRange]>)(
  "asks the agent about lines chosen %s",
  async (_how, chosen, sent) => {
    const onAskAgent = vi.fn();
    const container = document.createElement("div");
    const view = createRoot(container);
    try {
      await act(async () =>
        view.render(
          <GuideExcerpt
            excerpt={{ path: "src/a.ts", side: "new", start: 10, end: 14, caption: "" }}
            file={file}
            loading={false}
            notes={[]}
            commenting={{
              canComment: true,
              pending: [],
              onComment: vi.fn(),
              onRemove: vi.fn(),
              onAskAgent,
            }}
            loadDiffFiles={vi.fn()}
            onOpenFile={vi.fn()}
          />,
        ),
      );
      await act(async () =>
        (viewer.props as ViewerProps).options.onLineSelectionEnd({
          side: "additions",
          ...chosen,
        }),
      );
      const ask = [...container.querySelectorAll("button")].find(
        (button) => button.textContent === "Ask agent",
      );
      await act(async () => ask!.click());
      expect(onAskAgent).toHaveBeenCalledOnce();
      expect(onAskAgent.mock.lastCall![0]).toMatchObject({
        text: "Why is this here?",
        selection: { side: "additions", endSide: "additions", ...sent },
      });
    } finally {
      act(() => view.unmount());
    }
  },
);
