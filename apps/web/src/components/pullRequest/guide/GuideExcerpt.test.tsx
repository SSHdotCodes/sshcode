// @vitest-environment jsdom
import type { SelectedLineRange } from "@pierre/diffs";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { getRenderablePatch } from "~/lib/diffRendering";

interface ViewerProps {
  readonly options: { readonly onLineSelectionEnd: (range: SelectedLineRange | null) => void };
  readonly lineAnnotations: ReadonlyArray<unknown>;
  readonly selectedLines: SelectedLineRange | null;
  readonly renderAnnotation: (annotation: unknown) => ReactNode;
}
const viewer = vi.hoisted(() => ({ props: null as unknown }));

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
