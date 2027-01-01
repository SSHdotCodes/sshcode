import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  AuthFilesystemReadScope,
  EnvironmentId,
  type ProjectContentMatch,
  ThreadId,
} from "@t3tools/contracts";
import type { ReactNode } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  canReadFiles: true,
  isCheckingAccess: false,
  error: null as string | null,
  readScope: vi.fn(),
  openFile: vi.fn(),
  matchLines: [3],
}));

const target = {
  environmentId: EnvironmentId.make("content-search-secondary"),
  cwd: "/project",
  projectName: "Project",
  threadRef: scopeThreadRef(
    EnvironmentId.make("content-search-secondary"),
    ThreadId.make("content-search-thread"),
  ),
};

// One list per answer, as the query keeps it: a new list starts the choice at the top.
const NO_MATCHES: ReadonlyArray<ProjectContentMatch> = [];
const matchesFor: Record<string, ReadonlyArray<ProjectContentMatch>> = {};

vi.mock("~/hooks/useActiveProjectTarget", () => ({ useActiveProjectTarget: () => target }));
vi.mock("~/hooks/useTheme", () => ({ useResolvedTheme: () => "light" }));
vi.mock("~/rightPanelStore", () => ({
  useRightPanelStore: { getState: () => ({ openFile: state.openFile }) },
}));
vi.mock("~/state/session", async (original) => ({
  ...(await original<typeof import("~/state/session")>()),
  readEnvironmentScope: state.readScope,
}));
vi.mock("~/state/queries", () => ({
  useProjectContentSearch: ({ query }: { query: string }) => ({
    canReadFiles: state.canReadFiles,
    isCheckingAccess: state.isCheckingAccess,
    error: state.error,
    isPending: state.isCheckingAccess,
    hasQuery: query.length > 0,
    truncated: false,
    invalidRegex: false,
    matches:
      state.canReadFiles && query.length > 0
        ? (matchesFor[state.matchLines.join()] ??= state.matchLines.map((lineNumber) => ({
            path: "src/index.ts",
            lineNumber,
            lineContent: "match",
            matchRanges: [],
          })))
        : NO_MATCHES,
  }),
}));
vi.mock("../CommandPaletteContent", () => ({
  CommandPaletteContent: ({
    children,
    inputAccessory,
    ...props
  }: {
    children: ReactNode;
    inputAccessory?: ReactNode;
  }) => (
    <section {...props}>
      {inputAccessory}
      {children}
    </section>
  ),
}));
vi.mock("../ui/input", () => ({ Input: "input" }));
vi.mock("../chat/PierreEntryIcon", () => ({ PierreEntryIcon: () => null }));
vi.mock("./HighlightedSearchLine", () => ({ HighlightedSearchLine: () => null }));
vi.mock("../ui/scroll-area", () => ({ ScrollArea: "div" }));
vi.mock("../ui/toggle", () => ({ Toggle: "button" }));
vi.mock("../ui/tooltip", () => ({
  Tooltip: "div",
  TooltipPopup: "span",
  TooltipTrigger: ({ render }: { render: ReactNode }) => render,
}));

import { ProjectContentSearchDialog } from "./ProjectContentSearchDialog";

let renderer: ReactTestRenderer | undefined;
const onOpenChange = vi.fn();

beforeEach(() => {
  state.canReadFiles = true;
  state.isCheckingAccess = false;
  state.error = null;
  state.matchLines = [3];
  state.readScope.mockReset().mockReturnValue(true);
  state.openFile.mockClear();
  onOpenChange.mockClear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("document", { querySelector: () => null });
});

afterEach(async () => {
  await act(() => renderer?.unmount());
  vi.unstubAllGlobals();
});

async function openSearch() {
  await act(() => {
    renderer = create(<ProjectContentSearchDialog onOpenChange={onOpenChange} />);
  });
  return renderer!.root;
}

it("enables search after access resolves and opens a result in its own environment", async () => {
  state.canReadFiles = false;
  state.isCheckingAccess = true;
  const root = await openSearch();
  expect(root.findByType("section").props.inputProps.disabled).toBe(true);
  expect(
    root.findAllByType("div").some((node) => node.children.includes("Checking file access…")),
  ).toBe(true);

  state.canReadFiles = true;
  state.isCheckingAccess = false;
  await act(() => renderer!.update(<ProjectContentSearchDialog onOpenChange={onOpenChange} />));
  expect(root.findByType("section").props.inputProps.disabled).toBe(false);
  await act(() => root.findByType("section").props.onValueChange("match"));
  await act(() => root.findByProps({ "data-content-search-result": 0 }).props.onClick());

  expect(state.readScope).toHaveBeenCalledWith(target.environmentId, AuthFilesystemReadScope);
  expect(state.openFile).toHaveBeenCalledWith(target.threadRef, "src/index.ts", 3);
  expect(onOpenChange).toHaveBeenCalledWith(false);
});

it.each(["pointer", "keyboard"])(
  "rechecks access before a retained %s action opens a result",
  async (action) => {
    const root = await openSearch();
    await act(() => root.findByType("section").props.onValueChange("match"));
    const openResult = root.findByProps({ "data-content-search-result": 0 }).props.onClick;
    const onKeyDown = root.findByType("section").props.inputProps.onKeyDown;

    state.readScope.mockReturnValue(false);
    await act(() => {
      if (action === "pointer") openResult();
      else onKeyDown({ key: "Enter", nativeEvent: {}, preventDefault() {} });
    });

    expect(state.openFile).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();
  },
);

it("stays open when Enter only picks a word in an input method", async () => {
  const root = await openSearch();
  await act(() => root.findByType("section").props.onValueChange("match"));
  const press = (isComposing: boolean) =>
    act(() =>
      root.findByType("section").props.inputProps.onKeyDown({
        key: "Enter",
        nativeEvent: { isComposing },
        preventDefault() {},
      }),
    );

  await press(true);
  expect(state.openFile).not.toHaveBeenCalled();

  await press(false);
  expect(state.openFile).toHaveBeenCalledWith(target.threadRef, "src/index.ts", 3);
});

it("navigates from a file filter but never opens a line from a pending search", async () => {
  state.matchLines = [3, 9];
  const root = await openSearch();
  await act(() => root.findByType("section").props.onValueChange("match"));
  const toggle = () =>
    act(() => root.findByProps({ "aria-label": "Filter files" }).props.onClick());
  await toggle();
  const field = () => root.findByProps({ "aria-label": "Files to exclude" });
  const press = (key: string) =>
    act(() => field().props.onKeyDown({ key, nativeEvent: {}, preventDefault() {} }));
  state.isCheckingAccess = true;
  await act(() => field().props.onChange({ currentTarget: { value: "*.md" } }));
  await press("Enter");
  expect(state.openFile).not.toHaveBeenCalled();
  await toggle();
  expect(root.findAllByType("input")).toHaveLength(0);
  state.isCheckingAccess = false;
  await toggle();
  expect(field().props.value).toBe("*.md");
  await press("ArrowDown");
  await press("Enter");
  expect(state.openFile).toHaveBeenCalledWith(target.threadRef, "src/index.ts", 9);
});

it("uses singular nouns when a search finds one result in one file", async () => {
  const root = await openSearch();
  await act(() => root.findByType("section").props.onValueChange("match"));
  const statusTexts = root
    .findAllByType("div")
    .flatMap((node) => node.children)
    .filter((child): child is string => typeof child === "string");
  expect(statusTexts).toContain("1 result in 1 file");
});

it("keeps the scroll position when more results load and follows a keyboard jump past them", async () => {
  const scroll = vi.fn();
  vi.stubGlobal("document", { querySelector: () => ({ scrollIntoView: scroll }) });
  let reachEnd!: () => void;
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
        reachEnd = () => callback([{ isIntersecting: true }]);
      }
      observe() {}
      disconnect() {}
    },
  );
  state.matchLines = Array.from({ length: 250 }, (_, index) => index + 1);
  await act(() => {
    renderer = create(<ProjectContentSearchDialog onOpenChange={onOpenChange} />, {
      createNodeMock: () => ({}),
    });
  });
  const root = renderer!.root;
  await act(() => root.findByType("section").props.onValueChange("match"));
  const rows = () => root.findAllByType("button").filter((row) => row.props.type === "button");
  const firstPage = rows().length;
  scroll.mockClear();
  await act(() => reachEnd());
  expect(rows().length).toBeGreaterThan(firstPage);
  expect(scroll).not.toHaveBeenCalled();

  const press = (key: string) =>
    act(() =>
      root.findByType("section").props.inputProps.onKeyDown({
        key,
        nativeEvent: {},
        preventDefault() {},
      }),
    );
  await press("ArrowUp");
  expect(rows()).toHaveLength(250);
  expect(scroll).toHaveBeenCalledOnce();
  await press("Enter");
  expect(state.openFile).toHaveBeenCalledWith(target.threadRef, "src/index.ts", 250);
});

it("brings the first result of a new search back into view even when the selection stayed at zero", async () => {
  const scroll = vi.fn();
  vi.stubGlobal("document", { querySelector: () => ({ scrollIntoView: scroll }) });
  state.matchLines = [3, 7, 9];
  const root = await openSearch();
  await act(() => root.findByType("section").props.onValueChange("match"));
  scroll.mockClear();
  state.matchLines = [7, 9];
  await act(() => root.findByType("section").props.onValueChange("matches"));
  expect(scroll).toHaveBeenCalledOnce();
});

it("keeps the arrow keys' choice while the list scrolls under a resting pointer", async () => {
  state.matchLines = [3, 7, 9];
  const root = await openSearch();
  await act(() => root.findByType("section").props.onValueChange("match"));
  const press = (key: string) =>
    act(() => {
      root.findByType("section").props.inputProps.onKeyDown({
        key,
        nativeEvent: {},
        preventDefault() {},
      });
    });
  const row = (index: number) => root.findByProps({ "data-content-search-result": index }).props;

  await press("ArrowDown");
  await press("ArrowDown");
  // The browser reports a row that scrolled under the pointer as entered, not as moved over.
  await act(() => row(0).onMouseEnter?.());
  await press("Enter");
  expect(state.openFile).toHaveBeenLastCalledWith(target.threadRef, "src/index.ts", 9);

  await act(() => row(0).onMouseMove());
  await press("Enter");
  expect(state.openFile).toHaveBeenLastCalledWith(target.threadRef, "src/index.ts", 3);
});

it("opens the original match while keeping its file and directory out of the heading", async () => {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, screenRecordingPrivacy: true });
  try {
    const root = await openSearch();
    await act(() => root.findByType("section").props.onValueChange("match"));
    const words = root
      .findAllByType("span")
      .flatMap((n) => n.children.filter((c) => typeof c === "string"))
      .join(" ");
    expect(words).not.toMatch(/index\.ts|src/);
    expect(words).toMatch(/File \w+/);
    await act(() => root.findByProps({ "data-content-search-result": 0 }).props.onClick());
    expect(state.openFile).toHaveBeenCalledWith(target.threadRef, "src/index.ts", 3);
  } finally {
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  }
});
