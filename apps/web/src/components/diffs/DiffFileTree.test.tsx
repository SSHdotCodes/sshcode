import type { CodeViewScrollTarget } from "@pierre/diffs";
import type { FileTree as FileTreeModel } from "@pierre/trees";
import { FileTree } from "@pierre/trees/react";
import { act, type MouseEvent, type ReactNode } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { FileDiffMetadata } from "@pierre/diffs";

import { receiveWindowMessage } from "../../chatWindow/windowMessages";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { forgetChatPanels } from "../../lib/forgetChatPanels";
import { FileSearchField } from "../files/FileSearchField";
import { Menu, MenuItem } from "../ui/menu";
import { DiffFileTree, type DiffFileTreeEntry } from "./DiffFileTree";
import { diffFileTreeEntries } from "./diffFileTree.logic";
import { useCodeViewFileReveal } from "./useCodeViewFileReveal";

vi.mock("../../hooks/useTheme", () => ({ useResolvedTheme: () => "dark" }));
const copy = vi.fn();

vi.mock("../../hooks/useCopyToClipboard", () => ({
  useCopyToClipboard: () => ({ copyToClipboard: copy, isCopied: false }),
}));
vi.mock("../ui/menu", () => {
  const slot = ({ children }: { children: ReactNode }) => children;
  return {
    Menu: slot,
    MenuPopup: ({ children }: { children: ReactNode }) => children,
    MenuTrigger: () => null,
    MenuItem: ({ children }: { children: ReactNode }) => children,
  };
});
// Tooltip positioning is unrelated to the tree's actual model and activation path.
vi.mock("../ui/tooltip", () => ({
  Tooltip: ({ children }: { children: ReactNode }) => children,
  TooltipTrigger: ({ render }: { render: ReactNode }) => render,
  TooltipPopup: () => null,
}));

const entries: DiffFileTreeEntry[] = [
  { path: "01-tall.ts", status: "modified" },
  { path: "02-short.ts", status: "modified" },
  { path: "03-medium.ts", status: "modified" },
];

class TreeRow {
  constructor(readonly path: string) {}

  getAttribute(name: string) {
    return name === "data-item-path" ? this.path : null;
  }
}

describe("diff tree file activation", () => {
  let renderer: ReactTestRenderer | undefined;
  const targets: CodeViewScrollTarget[] = [];
  const viewer = {
    getInstance: () => viewer,
    scrollTo: (target: CodeViewScrollTarget) => targets.push(target),
  };

  function Panel({
    files = entries,
    selectedPath = null,
    revealRequest,
    foldersKey = "chat",
  }: {
    files?: DiffFileTreeEntry[];
    selectedPath?: string | null;
    revealRequest?: object;
    foldersKey?: string;
  }) {
    const reveal = useCodeViewFileReveal(viewer, "working-tree");
    return (
      <DiffFileTree
        searchable
        entries={files}
        ariaLabel="Working tree files"
        foldersKey={foldersKey}
        selectedPath={selectedPath}
        {...(revealRequest ? { revealRequest } : {})}
        onSelectFile={(path) => reveal(`${path}\0${path}`)}
      />
    );
  }

  const model = (): FileTreeModel => renderer!.root.findByType(FileTree).props.model;

  async function mount(props: Parameters<typeof Panel>[0] = {}) {
    await act(async () => {
      renderer = create(<Panel {...props} />);
    });
  }

  async function update(props: Parameters<typeof Panel>[0]) {
    await act(async () => {
      renderer!.update(<Panel {...props} />);
    });
  }

  async function unmount() {
    await act(async () => renderer!.unmount());
    renderer = undefined;
    vi.runOnlyPendingTimers();
  }

  function folder(path: string) {
    const item = model().getItem(path);
    if (item === null || !("isExpanded" in item)) throw new Error(`No folder ${path}`);
    return item;
  }

  // Exercise T3's capture handler before the real Pierre model's selection transition.
  // Only DOM hit testing is represented here; native pointer/keyboard dispatch and diff
  // geometry are verified separately in the integrated client.
  async function activate(path: string, modifiers: Partial<MouseEvent<HTMLElement>> = {}) {
    const event = {
      button: 0,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      altKey: false,
      defaultPrevented: false,
      nativeEvent: { composedPath: () => [{}, new TreeRow(path), {}] },
      ...modifiers,
    } as MouseEvent<HTMLElement>;
    await act(async () => {
      renderer!.root
        .find((node) => String(node.type) === "file-tree-container")
        .props.onClickCapture?.(event);
      const tree = model();
      const item = tree.getItem(path)!;
      if (event.ctrlKey || event.metaKey) {
        item.toggleSelect();
      } else {
        for (const selected of tree.getSelectedPaths()) {
          if (selected !== path) tree.getItem(selected)?.deselect();
        }
        item.select();
      }
      item.focus();
      if ("toggle" in item && !event.ctrlKey && !event.metaKey && !event.shiftKey) item.toggle();
      // Pierre's row click plan closes the built-in search after moving focus.
      if (tree.isSearchOpen()) tree.closeSearch();
    });
  }

  beforeEach(() => {
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    targets.length = 0;
    vi.useFakeTimers();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("HTMLElement", TreeRow);
  });

  afterEach(async () => {
    await act(async () => renderer?.unmount());
    renderer = undefined;
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("copies repository paths in diff order, including selected folders only once", async () => {
    const files = [
      ...diffFileTreeEntries([
        { type: "deleted", name: "old file.ts" } as FileDiffMetadata,
        { type: "rename-pure", prevName: "old.ts", name: "src/new.ts" } as FileDiffMetadata,
        { type: "change", name: "src/lib/main.ts" } as FileDiffMetadata,
        { type: "new", name: "src2/main.ts" } as FileDiffMetadata,
      ]),
    ];
    await mount({ files });
    const choose = async (action: string) => {
      const menu = renderer!.root.findByType(Menu);
      await act(async () => menu.props.onOpenChange(true));
      const item = menu
        .findAllByType(MenuItem)
        .find((entry) => entry.children.join("").includes(action));
      await act(async () => item!.props.onClick());
      await act(async () => menu.props.onOpenChange(false));
    };
    await activate("src/lib/main.ts");
    await activate("src/", { metaKey: true });
    await choose("selected");
    expect(copy).toHaveBeenLastCalledWith("src/new.ts\nsrc/lib/main.ts", undefined);
    await activate("old file.ts", { metaKey: true });
    const preventDefault = vi.fn();
    renderer!.root.findByType(FileTree).props.onKeyDownCapture({
      key: "c",
      metaKey: true,
      preventDefault,
      stopPropagation: vi.fn(),
    });
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(copy).toHaveBeenLastCalledWith("old file.ts\nsrc/new.ts\nsrc/lib/main.ts", undefined);
    await choose("all");
    expect(copy).toHaveBeenLastCalledWith(
      "old file.ts\nsrc/new.ts\nsrc/lib/main.ts\nsrc2/main.ts",
      undefined,
    );
    await update({ files: files.slice(0, 2) });
    await choose("all");
    expect(copy).toHaveBeenLastCalledWith("old file.ts\nsrc/new.ts", undefined);
    await act(async () =>
      receiveWindowMessage({ type: "settings", patch: { screenRecordingPrivacy: true } }),
    );
    copy.mockClear();
    await choose("all");
    // The screen shows stand-ins, a copy stays usable.
    expect(copy).toHaveBeenLastCalledWith("old file.ts\nsrc/new.ts", undefined);
  });

  it("copies only the files a search shows, and still all of them on request", async () => {
    const files: DiffFileTreeEntry[] = [
      { path: "test/checkout.ts", status: "added" },
      { path: "docs/overview.md", status: "modified" },
      { path: "app/checkout.ts", status: "modified" },
    ];
    await mount({ files });
    const items = () => renderer!.root.findByType(Menu).findAllByType(MenuItem);
    const labels = () => items().map((item) => item.children.join(""));
    const search = (value: string) =>
      act(async () => renderer!.root.findByType(FileSearchField).props.onValueChange(value));
    expect(labels()).toEqual(["Copy all paths (3)", "Copy selected paths (0)"]);
    await search("checkout");
    expect(labels()).toEqual([
      "Copy matching paths (2)",
      "Copy all paths (3)",
      "Copy selected paths (0)",
    ]);
    await act(async () => items()[0]!.props.onClick());
    expect(copy).toHaveBeenLastCalledWith("test/checkout.ts\napp/checkout.ts", undefined);
    await search("missing");
    expect(labels()[0]).toBe("Copy matching paths (0)");
    expect(items()[0]!.props.disabled).toBe(true);
  });

  it("mounts a file-to-symlink type change as one tree row", async () => {
    // Git carries a type change as a deletion and an addition of the same path.
    const typeChange = diffFileTreeEntries([
      { type: "deleted", name: "AGENTS.md", prevName: "AGENTS.md" } as FileDiffMetadata,
      { type: "new", name: "AGENTS.md", prevName: "AGENTS.md" } as FileDiffMetadata,
      { type: "change", name: "CLAUDE.md", prevName: "CLAUDE.md" } as FileDiffMetadata,
    ]);
    await mount({ files: [...typeChange] });

    const tree = model();
    expect(tree.getItem("AGENTS.md")?.isDirectory()).toBe(false);
    expect(tree.getItem("CLAUDE.md")?.isDirectory()).toBe(false);
    await activate("AGENTS.md");
    expect(targets).toEqual([{ type: "item", id: "AGENTS.md\u0000AGENTS.md", align: "start" }]);
  });

  it("finds a changed file inside a closed folder and jumps to it without opening other files", async () => {
    const files: DiffFileTreeEntry[] = [
      { path: "app/checkout.ts", status: "modified" },
      { path: "test/checkout.ts", status: "added" },
      { path: "docs/overview.md", status: "modified" },
    ];
    await mount({ files });
    await act(async () => folder("test/").collapse());
    const field = () => renderer!.root.findByType(FileSearchField).props;
    await act(async () => field().onValueChange("CHECKOUT"));
    expect(model().getSearchMatchingPaths()).toEqual(["app/checkout.ts", "test/checkout.ts"]);
    await act(async () => field().onStep(1));
    expect(targets).toHaveLength(0);
    await act(async () => field().onOpen());
    expect(targets).toEqual([
      { type: "item", id: "test/checkout.ts\0test/checkout.ts", align: "start" },
    ]);
    await act(async () => field().onValueChange("missing"));
    await act(async () => field().onOpen());
    expect(targets).toHaveLength(1);
    await update({ files, selectedPath: "docs/overview.md" });
    expect(model().isSearchOpen()).toBe(false);
    expect(model().getSelectedPaths()).toEqual(["docs/overview.md"]);
  });

  it.each(["close", "unmount"])(
    "retains closed folders after a refresh during search and %s",
    async (action) => {
      const files: DiffFileTreeEntry[] = [
        { path: "src/lib/checkout.ts", status: "added" },
        { path: "docs/help.md", status: "modified" },
      ];
      const foldersKey = "filtered";
      await mount({ files, foldersKey });
      await act(async () => folder("src/").collapse());
      await act(async () =>
        renderer!.root.findByType(FileSearchField).props.onValueChange("checkout"),
      );
      await update({
        files: [{ path: "src/lib/checkout.test.ts", status: "added" }, ...files],
        foldersKey,
      });
      expect(model().getSearchMatchingPaths()).toHaveLength(2);
      if (action === "close") {
        await act(async () => renderer!.root.findByType(FileSearchField).props.onClose());
        expect(folder("src/").isExpanded()).toBe(false);
        expect(folder("docs/").isExpanded()).toBe(true);
      }
      await unmount();
      await mount({ files, foldersKey });
      expect(folder("src/").isExpanded()).toBe(false);
      expect(folder("docs/").isExpanded()).toBe(true);
    },
  );

  it.each(["refreshed", "extended"])(
    "opens a folder that arrives during a search once the search ends (%s diff)",
    async (kind) => {
      const files: DiffFileTreeEntry[] = [
        { path: "docs/help.md", status: "modified" },
        { path: "src/checkout.ts", status: "modified" },
      ];
      const added: DiffFileTreeEntry = { path: "tools/new/run.ts", status: "added" };
      const foldersKey = `arrives-${kind}`;
      const next = kind === "refreshed" ? [added, ...files] : [...files, added];
      await mount({ files, foldersKey });
      await act(async () => folder("docs/").collapse());
      const field = () => renderer!.root.findByType(FileSearchField).props;
      await act(async () => field().onValueChange("checkout"));
      await update({ files: next, foldersKey });
      expect(model().getSearchMatchingPaths()).toEqual(["src/checkout.ts"]);
      await act(async () => field().onClose());
      expect(folder("docs/").isExpanded()).toBe(false);
      expect(folder("src/").isExpanded()).toBe(true);
      expect(folder("tools/").isExpanded()).toBe(true);
      expect(folder("tools/new/").isExpanded()).toBe(true);
      await unmount();
      await mount({ files: next, foldersKey });
      expect(folder("tools/").isExpanded()).toBe(true);
      expect(folder("docs/").isExpanded()).toBe(false);
    },
  );

  it("finds a rename by either name, opening and copying only the current paths", async () => {
    const files = [
      ...diffFileTreeEntries([
        {
          type: "rename-changed",
          prevName: "old/tag.ts",
          name: "src/badge.ts",
        } as FileDiffMetadata,
        { type: "rename-pure", prevName: "old/help.md", name: "new/help.md" } as FileDiffMetadata,
        { type: "change", name: "test/tag.ts" } as FileDiffMetadata,
      ]),
    ];
    await mount({ files, foldersKey: "renamed" });
    await act(async () => folder("src/").collapse());
    const field = () => renderer!.root.findByType(FileSearchField).props;
    const visible = () =>
      model()
        .getVisibleRows(0, model().getVisibleCount())
        .filter((row) => row.kind === "file")
        .map((row) => row.path);
    await act(async () => field().onValueChange("TAG"));
    expect(visible()).toEqual(["src/badge.ts", "test/tag.ts"]);
    await act(async () => field().onOpen());
    expect(targets.at(-1)).toMatchObject({ id: "src/badge.ts\0src/badge.ts" });
    await act(async () => renderer!.root.findAllByType(MenuItem)[0]!.props.onClick());
    expect(copy).toHaveBeenLastCalledWith("src/badge.ts\ntest/tag.ts", undefined);
    await act(async () => field().onValueChange("old/"));
    expect(visible()).toEqual(["src/badge.ts", "new/help.md"]);
    await act(async () => field().onStep(1));
    await update({ files: [...files], foldersKey: "renamed" });
    await act(async () => field().onOpen());
    expect(targets.at(-1)).toMatchObject({ id: "new/help.md\0new/help.md" });
    await act(async () => field().onValueChange("badge"));
    expect(visible()).toEqual(["src/badge.ts"]);
    await act(async () => field().onClose());
    expect(visible()).toEqual(["new/help.md", "test/tag.ts"]);
  });

  it("keeps the filter and focused match through row clicks until explicitly cleared", async () => {
    await mount();
    const field = () => renderer!.root.findByType(FileSearchField).props;
    await act(async () => field().onValueChange("T."));
    await activate("02-short.ts");
    expect(field().value).toBe("T.");
    expect(model().getSearchMatchingPaths()).toEqual(["02-short.ts"]);
    await act(async () => field().onValueChange(".ts"));
    await activate("03-medium.ts");
    expect(model().getFocusedPath()).toBe("03-medium.ts");
    await act(async () => field().onOpen());
    expect(targets.at(-1)).toMatchObject({ id: "03-medium.ts\u000003-medium.ts" });
    expect(targets).toHaveLength(3);
    await act(async () => field().onClose());
    expect(field().value).toBe("");
    expect(model().isSearchOpen()).toBe(false);
  });

  it("keeps the match the reader stepped to when the diff refreshes", async () => {
    const files: DiffFileTreeEntry[] = [
      { path: "app/checkout.ts", status: "modified" },
      { path: "lib/checkout.ts", status: "modified" },
    ];
    await mount({ files });
    const field = () => renderer!.root.findByType(FileSearchField).props;
    await act(async () => field().onValueChange("CHECKOUT"));
    await act(async () => field().onStep(1));
    expect(model().getFocusedPath()).toBe("lib/checkout.ts");
    await update({ files: [{ path: "aaa/new.ts", status: "added" }, ...files] });
    expect(field().value).toBe("CHECKOUT");
    await act(async () => field().onOpen());
    expect(targets).toEqual([
      { type: "item", id: "lib/checkout.ts\0lib/checkout.ts", align: "start" },
    ]);
  });

  it("steps between files when their folders also match", async () => {
    await mount({
      files: [
        { path: "app/one/start.ts", status: "modified" },
        { path: "app/two/end.ts", status: "added" },
      ],
    });
    const field = () => renderer!.root.findByType(FileSearchField).props;
    await act(async () => field().onValueChange("app/"));
    await act(async () => field().onStep(1));
    expect(model().getFocusedPath()).toBe("app/two/end.ts");
    await act(async () => field().onStep(-1));
    expect(model().getFocusedPath()).toBe("app/one/start.ts");
  });

  it("does not rebuild the tree or drop selection when a refresh keeps the same paths", async () => {
    const files: DiffFileTreeEntry[] = [
      ...diffFileTreeEntries([
        {
          type: "rename-changed",
          prevName: "old/tag.ts",
          name: "src/badge.ts",
        } as FileDiffMetadata,
        { type: "change", name: "test/tag.ts" } as FileDiffMetadata,
      ]),
    ];
    await mount({ files, foldersKey: "same-paths" });
    const field = () => renderer!.root.findByType(FileSearchField).props;
    await act(async () => field().onValueChange("old/"));
    await activate("src/badge.ts");
    const resetSpy = vi.spyOn(model(), "resetPaths");
    const closeSpy = vi.spyOn(model(), "closeSearch");
    await update({ files: files.map((entry) => ({ ...entry })), foldersKey: "same-paths" });
    expect(resetSpy).not.toHaveBeenCalled();
    expect(closeSpy).not.toHaveBeenCalled();
    expect(model().getSelectedPaths()).toEqual(["src/badge.ts"]);

    await act(async () => field().onValueChange("tag"));
    await act(async () => field().onValueChange("badge"));
    resetSpy.mockClear();
    closeSpy.mockClear();
    await update({ files: files.map((entry) => ({ ...entry })), foldersKey: "same-paths" });
    expect(resetSpy).not.toHaveBeenCalled();
    expect(closeSpy).not.toHaveBeenCalled();
  });

  it("reissues the reveal when the sole selected file is activated again", async () => {
    await mount();
    await activate("02-short.ts");
    expect(model().getSelectedPaths()).toEqual(["02-short.ts"]);
    await activate("02-short.ts");
    expect(targets).toEqual([
      { type: "item", id: "02-short.ts\u000002-short.ts", align: "start" },
      { type: "item", id: "02-short.ts\u000002-short.ts", align: "start" },
    ]);
  });

  it("reveals newly selected files once in either direction", async () => {
    await mount();
    await activate("02-short.ts");
    await activate("01-tall.ts");
    await activate("03-medium.ts");
    expect(targets.map((target) => ("id" in target ? target.id : null))).toEqual(
      ["02-short.ts", "01-tall.ts", "03-medium.ts"].map((path) => `${path}\0${path}`),
    );
  });

  it("keeps focus-only navigation separate from button activation", async () => {
    await mount();
    await activate("02-short.ts");
    await act(async () => model().getItem("01-tall.ts")!.focus());
    expect(model().getSelectedPaths()).toEqual(["02-short.ts"]);
    expect(targets).toHaveLength(1);
    await activate("01-tall.ts", { detail: 0 });
    await activate("01-tall.ts", { detail: 0 });
    expect(targets).toHaveLength(3);
  });

  it.each(["ctrlKey", "metaKey"] as const)(
    "does not reveal a selected file that a %s click deselects",
    async (modifier) => {
      await mount();
      await activate("02-short.ts");
      await activate("02-short.ts", { [modifier]: true });
      expect(model().getSelectedPaths()).toEqual([]);
      expect(targets).toHaveLength(1);
    },
  );

  it("lets a click narrow multiple selected files without a second reveal", async () => {
    await mount();
    await activate("02-short.ts");
    await act(async () => model().getItem("01-tall.ts")!.select());
    expect(model().getSelectedPaths()).toHaveLength(2);
    targets.length = 0;
    await activate("02-short.ts");
    expect(model().getSelectedPaths()).toEqual(["02-short.ts"]);
    expect(targets).toHaveLength(1);
  });

  it("leaves directory selection and expansion to the tree", async () => {
    await mount({ files: [{ path: "src/app.ts", status: "modified" }] });
    const directory = model().getItem("src/")!;
    if (!("isExpanded" in directory)) throw new Error("Expected the directory handle");
    expect(directory.isExpanded()).toBe(true);
    await activate("src/");
    expect(directory.isExpanded()).toBe(false);
    await activate("src/");
    expect(directory.isExpanded()).toBe(true);
    expect(targets).toEqual([]);
  });

  it("reorders refreshed files without reopening a collapsed folder", async () => {
    const files: DiffFileTreeEntry[] = [
      { path: "src/state/shell.ts", status: "modified" },
      { path: "src/features/route.ts", status: "added" },
    ];
    await mount({ files });
    const initialFolder = model().getItem("src/features/")!;
    if (!("collapse" in initialFolder)) throw new Error("Expected the directory handle");
    await act(async () => initialFolder.collapse());
    await act(async () => {
      renderer!.update(<Panel files={[files[1]!, files[0]!]} />);
    });
    const folder = model().getItem("src/features/")!;
    if (!("isExpanded" in folder)) throw new Error("Expected the directory handle");
    expect(folder.isExpanded()).toBe(false);
  });

  describe("closed folders", () => {
    const files: DiffFileTreeEntry[] = [
      { path: "docs/guide.md", status: "modified" },
      { path: "src/state/shell.ts", status: "modified" },
      { path: "src/views/route.ts", status: "added" },
    ];

    it.each(["before", "after"])("forgets a deleted chat %s the tree closes", async (when) => {
      const foldersKey = `diff:local:gone-${when}`;
      const forget = () => forgetChatPanels((chat) => chat === `local:gone-${when}`);
      await mount({ files, foldersKey });
      await act(async () => folder("src/").collapse());
      if (when === "before") forget();
      await unmount();
      if (when === "after") forget();
      await mount({ files, foldersKey });
      expect(folder("src/").isExpanded()).toBe(true);
    });

    it("stay closed when the tree is shown again, and opened ones open", async () => {
      await mount({ files, foldersKey: "again" });
      await act(async () => {
        folder("src/state/").collapse();
        folder("src/").collapse();
        folder("docs/").collapse();
      });
      await unmount();

      await mount({ files, foldersKey: "again" });
      expect(folder("src/").isExpanded()).toBe(false);
      expect(folder("docs/").isExpanded()).toBe(false);
      await act(async () => folder("docs/").expand());
      await unmount();

      await mount({ files, foldersKey: "again" });
      expect(folder("docs/").isExpanded()).toBe(true);
      expect(folder("src/").isExpanded()).toBe(false);
      await act(async () => folder("src/").expand());
      expect(folder("src/state/").isExpanded()).toBe(false);
      expect(folder("src/views/").isExpanded()).toBe(true);
    });

    it("belong to one chat or pull request", async () => {
      await mount({ files, foldersKey: "one" });
      await act(async () => folder("src/").collapse());
      // The pull request page stays mounted while another one is opened in it.
      await update({ files: [...files, { path: "z.ts", status: "added" }], foldersKey: "two" });
      expect(folder("src/").isExpanded()).toBe(true);
      await update({ files, foldersKey: "one" });
      expect(folder("src/").isExpanded()).toBe(false);
    });

    it("stay closed when their files arrive later or grow", async () => {
      const firstSlice = files.slice(0, 1);
      await mount({ files, foldersKey: "slices" });
      await act(async () => folder("src/").collapse());
      await unmount();

      await mount({ files: [], foldersKey: "slices" });
      await update({ files: firstSlice, foldersKey: "slices" });
      await update({ files, foldersKey: "slices" });
      expect(folder("src/").isExpanded()).toBe(false);
      expect(folder("docs/").isExpanded()).toBe(true);
      await update({
        files: [...files, { path: "src/zoo/new.ts", status: "added" }],
        foldersKey: "slices",
      });
      expect(folder("src/").isExpanded()).toBe(false);
    });

    it("open for a file that is asked for, but not again on every return", async () => {
      const revealRequest = {};
      const shown = {
        files,
        foldersKey: "asked",
        selectedPath: "src/state/shell.ts",
        revealRequest,
      };
      await mount(shown);
      await act(async () => folder("src/").collapse());
      await unmount();

      await mount({ ...shown, files: [] });
      await update(shown);
      expect(folder("src/").isExpanded()).toBe(false);
      expect(model().getSelectedPaths()).toEqual(["src/state/shell.ts"]);
      await update({ ...shown, revealRequest: {} });
      expect(folder("src/").isExpanded()).toBe(true);
    });
  });

  it("does not echo controlled selection, but lets the reader activate it", async () => {
    await mount({ selectedPath: "02-short.ts" });
    expect(model().getSelectedPaths()).toEqual(["02-short.ts"]);
    expect(targets).toEqual([]);
    await activate("02-short.ts");
    expect(targets).toHaveLength(1);
    await act(async () => {
      renderer!.update(<Panel selectedPath="03-medium.ts" />);
    });
    expect(model().getSelectedPaths()).toEqual(["03-medium.ts"]);
    expect(targets).toHaveLength(1);
  });
});
