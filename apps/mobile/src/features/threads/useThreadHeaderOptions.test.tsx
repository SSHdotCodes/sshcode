// @vitest-environment jsdom
vi.mock("../../state/use-privacy-mode", () => ({
  usePrivacyMode: () => false,
  usePrivacyLabel: () => (_kind: string, _id: string, label: string) => label,
}));
import { DEFAULT_HARNESS_THEME_SETTINGS } from "@t3tools/shared/harnessThemes";
import { resolveMobileHarnessTheme } from "../../lib/harnessThemes";
import type { VcsStatusResult } from "@t3tools/contracts";
import type { ThreadHeaderItem } from "../../lib/threadHeaderItems";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

// Native header item factories are only read when options are applied, so the fake
// navigation snapshots the right items at each setOptions, as native-stack does.
const harness = vi.hoisted(() => ({
  setOptionsCalls: 0,
  lastOptions: {} as Record<string, unknown>,
  appearance: {
    hasHarnessTheme: false,
    themeVariables: {} as Record<string, string>,
    themeAppearance: "light" as "light" | "dark",
    threadHeaderItems: ["sideChat"] as readonly ThreadHeaderItem[],
  },
  splitView: false,
  isPad: false,
  nativeColumns: false,
  windowWidth: 390,
  safeAreaRight: 0,
  botEntries: [] as Array<{
    environmentId: string;
    bot: { id: string; name: string };
  }>,
  linkedTitleProps: [] as Array<{ maxWidth?: number }>,
  renderedRightItems: [] as Array<ReadonlyArray<Record<string, unknown>>>,
  navigatedRoutes: [] as string[],
  threadShell: null as null | {
    projectId: string;
    pinnedMessages?: ReadonlyArray<{ messageId: string; pinnedAt: string; preview?: string }>;
  },
  jumps: [] as unknown[],
  linkPeer: null as null | { id: string; title: string },
  linkItems: [] as Array<{ id: string; label: string; icon: string }>,
  linkPicks: [] as string[],
  openedPeers: [] as string[],
  chatMenuItems: [] as Array<Record<string, unknown>>,
  chatMenuDelete: null as null | Record<string, unknown>,
  chatMenuPicks: [] as string[],
}));

vi.mock("@react-navigation/native", () => {
  const navigation = {
    canGoBack: () => true,
    dispatch: () => {},
    goBack: () => {},
    navigate: (route: string) => {
      harness.navigatedRoutes.push(route);
    },
    addListener: () => () => {},
    setOptions: (options: { unstable_headerRightItems?: () => Array<Record<string, unknown>> }) => {
      harness.lastOptions = options;
      harness.setOptionsCalls += 1;
      harness.renderedRightItems.push(options.unstable_headerRightItems?.() ?? []);
    },
  };
  return {
    StackActions: { replace: () => ({}) },
    useNavigation: () => navigation,
  };
});
vi.mock("../../native/useOpenPullRequest", () => ({ useOpenPullRequest: () => () => {} }));

vi.mock("../../state/session", () => ({ useEnvironmentScope: () => true }));
vi.mock("../discord/useUiMode", () => ({ useUiMode: () => ["default", () => {}] }));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: harness.safeAreaRight, bottom: 34, left: 0 }),
}));
vi.mock("react-native", () => ({
  Alert: { alert: () => {} },
  Linking: {},
  useWindowDimensions: () => ({ width: harness.windowWidth, height: 844, scale: 3, fontScale: 1 }),
  Platform: {
    OS: "ios",
    get isPad() {
      return harness.isPad;
    },
  },
}));
vi.mock("../../native/NativeWorkspaceColumns", () => ({
  useNativeWorkspaceColumnsSupported: () => harness.nativeColumns,
}));
vi.mock("../layout/AdaptiveWorkspaceLayout", () => ({
  useAdaptiveWorkspaceLayout: () => ({
    layout: { usesSplitView: harness.splitView },
    panes: { primarySidebarVisible: false, auxiliaryPaneVisible: false },
    togglePrimarySidebar: () => {},
    toggleAuxiliaryPane: () => {},
  }),
}));
vi.mock("../layout/native-mail-search-toolbar", () => ({
  NATIVE_MAIL_SEARCH_TOOLBAR_SUPPORTED: true,
  createNativeMailSearchToolbarItem: () => ({}),
}));
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => harness.appearance,
}));
vi.mock("../computer-use/useComputerUseStatus", () => ({
  useComputerUseStatus: () => null,
}));
vi.mock("./useSubagentTakeover", () => ({ useSubagentTakeover: () => null }));
vi.mock("./CustomSnoozeSheet", () => ({ CustomSnoozeSheet: () => null }));
vi.mock("./SubagentTakeoverSheet", () => ({ SubagentTakeoverSheet: () => null }));
vi.mock("./useThreadChatMenu", () => ({
  useThreadChatMenu: (_thread: unknown, enabled: boolean) => ({
    items: enabled ? harness.chatMenuItems : [],
    deleteItem: enabled ? harness.chatMenuDelete : null,
    handle: (id: string) => harness.chatMenuPicks.push(id),
    customSnoozeOpen: false,
    closeCustomSnooze: () => {},
    snoozeUntil: () => {},
  }),
}));
vi.mock("../../state/entities", () => ({
  useThreadShell: () => harness.threadShell,
}));
// Bots are off unless a test populates harness.botEntries.
vi.mock("../bots/state", () => ({
  useBotEntries: () => harness.botEntries,
  useBotForThread: () => null,
  useParkedBotForThread: () => null,
  useBotRuntime: () => undefined,
  useOptionalBotStatus: () => null,
}));
vi.mock("../bots/BotChat", () => ({
  BotHeaderTitle: () => null,
  BotParkedHeaderTitle: () => null,
}));
// The board's state opens native storage; these headers have no team board.
vi.mock("../../state/teamBoard", async () => {
  const { Atom } = await import("effect/reactivity");
  const none = Atom.make(null);
  return { teamBoardEnvironment: { summaryAtom: () => none } };
});
vi.mock("../../state/atom-registry", () => ({
  appAtomRegistry: { set: (_atom: unknown, value: unknown) => harness.jumps.push(value) },
}));

// Link's own menu logic is tested in client-runtime; here only where the header puts it.
vi.mock("./useThreadHeaderLink", () => ({
  useThreadHeaderLink: () => ({
    linkPeer: harness.linkPeer,
    linkMenu: {
      items: harness.linkItems,
      handle: (id: string) => {
        harness.linkPicks.push(id);
        return true;
      },
    },
    openThread: (peer: { id: string }) => harness.openedPeers.push(peer.id),
  }),
}));
vi.mock("./LinkedChatHeaderTitle", () => ({
  LinkedChatHeaderTitle: (props: { maxWidth?: number }) => {
    harness.linkedTitleProps.push(props);
    return null;
  },
}));

import { ThreadHeader } from "./ThreadHeader";

const projectScripts: never[] = [];

function status(
  files: ReadonlyArray<string>,
  overrides: Partial<VcsStatusResult> = {},
): VcsStatusResult {
  return {
    isRepo: true,
    hasPrimaryRemote: false,
    isDefaultRef: true,
    refName: "master",
    hasWorkingTreeChanges: files.length > 0,
    workingTree: {
      files: files.map((path) => ({ path, insertions: 0, deletions: 0 })),
      insertions: 0,
      deletions: 0,
    },
    hasUpstream: false,
    aheadCount: 0,
    behindCount: 0,
    pr: null,
    ...overrides,
  } as unknown as VcsStatusResult;
}

// Mirrors the route screen: every render passes fresh gitControls callbacks.
function Header(props: {
  readonly gitStatus: VcsStatusResult | null;
  readonly title?: string;
  readonly onMergeBack?: () => void;
  readonly usesNativeHeaderGlass?: boolean;
  readonly onArchiveChat?: () => void;
  readonly onOpenMedia?: () => void;
  readonly onFindInChat?: () => void;
}) {
  return (
    <ThreadHeader
      title={props.title ?? "Thread"}
      subtitle=""
      usesNativeHeaderGlass={props.usesNativeHeaderGlass ?? true}
      onArchiveChat={props.onArchiveChat}
      onOpenMedia={props.onOpenMedia}
      onFindInChat={props.onFindInChat}
      sideChat={{ label: "Open side chat", onOpen: () => {} }}
      gitControls={{
        environmentId: "environment-1",
        threadId: "thread-1",
        currentBranch: "master",
        gitStatus: props.gitStatus,
        gitOperationLabel: null,
        onPull: async () => {},
        onRunAction: async () => null,
        canOpenTerminal: true,
        canOperateTerminal: true,
        canOpenFiles: true,
        projectScripts,
        terminalSessions: [],
        onOpenTerminal: () => {},
        onOpenNewTerminal: () => {},
        onRunProjectScript: async () => {},
        onMergeBack: props.onMergeBack,
      }}
      hasThreadCwd
      hasWorkspaceRoot
      fileInspectorSupported={false}
      inspectorMode={null}
      onToggleInspector={() => {}}
      onOpenGitInspector={() => {}}
      onOpenFilesInspector={() => {}}
    />
  );
}

let root: Root | null = null;

function render(element: React.ReactElement) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  root ??= createRoot(document.createElement("div"));
  act(() => root!.render(element));
}

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  harness.lastOptions = {};
  harness.appearance = {
    hasHarnessTheme: false,
    themeVariables: {},
    themeAppearance: "light",
    threadHeaderItems: ["sideChat"],
  };
  harness.splitView = false;
  harness.isPad = false;
  harness.nativeColumns = false;
  harness.windowWidth = 390;
  harness.safeAreaRight = 0;
  harness.botEntries = [];
  harness.linkedTitleProps = [];
  harness.setOptionsCalls = 0;
  harness.renderedRightItems = [];
  harness.navigatedRoutes = [];
  harness.threadShell = null;
  harness.jumps = [];
  harness.linkPeer = null;
  harness.linkItems = [];
  harness.linkPicks = [];
  harness.openedPeers = [];
  harness.chatMenuItems = [];
  harness.chatMenuDelete = null;
  harness.chatMenuPicks = [];
});

describe("ThreadHeader", () => {
  it("puts Archive in the More menu", () => {
    const archive = vi.fn();
    render(<Header gitStatus={null} onArchiveChat={archive} />);
    const menu = harness.renderedRightItems
      .at(-1)
      ?.find((item) => item.identifier === "thread-right-more") as
      | { menu: { items: Array<{ label: string; onPress: () => void }> } }
      | undefined;
    expect(menu?.menu.items.map((item) => item.label)).toEqual(["Archive"]);
    act(() => menu?.menu.items[0]?.onPress());
    expect(archive).toHaveBeenCalledOnce();
  });
  it("adds the chat's own actions as one section above Archive, and Delete after Archive", () => {
    harness.chatMenuItems = [
      { id: "pin", label: "Pin", icon: "pin" },
      {
        id: "auto-settle",
        label: "Auto-settle",
        items: [
          { id: "auto-settle:enabled", label: "Enabled", checked: true },
          { id: "auto-settle:disabled", label: "Disabled", checked: false },
        ],
      },
    ];
    harness.chatMenuDelete = { id: "delete", label: "Delete", destructive: true };
    render(<Header gitStatus={null} onArchiveChat={() => {}} />);
    type Entry = {
      type: string;
      label: string;
      inline?: boolean;
      state?: string;
      destructive?: boolean;
      onPress?: () => void;
      items?: Entry[];
    };
    const menu = harness.renderedRightItems
      .at(-1)
      ?.find((item) => item.identifier === "thread-right-more") as
      | { menu: { items: Entry[] } }
      | undefined;
    const items = menu?.menu.items ?? [];
    expect(items.map((item) => item.label)).toEqual(["", "Archive", "Delete"]);
    const section = items[0]!;
    expect(section.type).toBe("submenu");
    expect(section.inline).toBe(true);
    expect(section.items?.map((item) => item.label)).toEqual(["Pin", "Auto-settle"]);
    // The current Auto-settle choice is checked.
    expect(section.items?.[1]?.items?.map((item) => item.state)).toEqual(["on", "off"]);
    expect(items[2]?.destructive).toBe(true);
    act(() => section.items?.[1]?.items?.[1]?.onPress?.());
    act(() => items[2]?.onPress?.());
    expect(harness.chatMenuPicks).toEqual(["auto-settle:disabled", "delete"]);
  });
  it("offers none of the chat's own actions where Archive is not offered", () => {
    harness.chatMenuItems = [{ id: "pin", label: "Pin" }];
    harness.chatMenuDelete = { id: "delete", label: "Delete", destructive: true };
    render(<Header gitStatus={null} />);
    const menu = harness.renderedRightItems
      .at(-1)
      ?.find((item) => item.identifier === "thread-right-more");
    expect(menu).toBeUndefined();
  });
  it("updates native chrome when switching harnesses and clears overrides when disabled", () => {
    for (const driver of ["grok", "claudeAgent"]) {
      const scope = resolveMobileHarnessTheme(
        DEFAULT_HARNESS_THEME_SETTINGS,
        driver,
        "light",
        "ios",
      )!;
      harness.appearance = {
        ...harness.appearance,
        hasHarnessTheme: true,
        themeVariables: scope.themeVariables,
        themeAppearance: scope.themeAppearance,
      };
      render(<Header gitStatus={status([])} />);
      expect(harness.lastOptions.headerTintColor).toBe(
        scope.themeVariables["--color-header-foreground"],
      );
      expect(harness.lastOptions.headerStyle).toEqual({
        backgroundColor: scope.themeVariables["--color-header"],
      });
      expect(harness.lastOptions.statusBarStyle).toBe(
        scope.themeAppearance === "dark" ? "light" : "dark",
      );
    }
    harness.appearance = {
      ...harness.appearance,
      hasHarnessTheme: false,
      themeVariables: {},
      themeAppearance: "light",
    };
    render(<Header gitStatus={status([])} />);
    expect(harness.lastOptions).toHaveProperty("headerStyle", undefined);
    expect(harness.lastOptions).toHaveProperty("headerTintColor", undefined);
    expect(harness.lastOptions).toHaveProperty("contentStyle", undefined);
  });
  it("shows the pinned messages menu only while the chat has pins, newest first", () => {
    const pinnedItem = () =>
      (harness.renderedRightItems.at(-1) ?? []).find(
        (item) => item.identifier === "thread-right-pinned",
      ) as
        | { menu: { items: Array<{ label: string; onPress: () => void }>; title: string } }
        | undefined;
    harness.threadShell = { projectId: "project-1" };
    render(<Header gitStatus={status([])} />);
    expect(pinnedItem()).toBeUndefined();

    harness.threadShell = {
      projectId: "project-1",
      pinnedMessages: [
        { messageId: "message-old", pinnedAt: "2026-11-24T15:00:00.000Z", preview: "Old" },
        { messageId: "message-new", pinnedAt: "2026-11-24T16:00:00.000Z" },
      ],
    };
    render(<Header gitStatus={status([])} />);
    expect(pinnedItem()?.menu.items.map((item) => item.label)).toEqual(["Agent message", "Old"]);
    act(() => pinnedItem()?.menu.items[1]?.onPress());
    expect(harness.jumps).toEqual([
      expect.objectContaining({ messageId: "message-old", projectId: "project-1" }),
    ]);
  });

  it("puts Link in the More menu and shows the linked chat under the title", () => {
    const moreItem = () =>
      (harness.renderedRightItems.at(-1) ?? []).find(
        (item) => item.identifier === "thread-right-more",
      ) as { menu: { items: Array<{ label: string; onPress: () => void }> } } | undefined;
    render(<Header gitStatus={status([])} />);
    expect(moreItem()).toBeUndefined();
    expect(typeof harness.lastOptions.headerTitle).toBe("string");

    harness.linkPeer = { id: "thread-2", title: "API work" };
    harness.linkItems = [
      { id: "open-linked-chat", label: "Open linked chat", icon: "arrow.up.right.square" },
      { id: "unlink-chat", label: "Unlink", icon: "xmark.circle" },
    ];
    render(<Header gitStatus={status([])} />);
    expect(moreItem()?.menu.items.map((item) => item.label)).toEqual([
      "Open linked chat",
      "Unlink",
    ]);
    act(() => moreItem()?.menu.items[1]?.onPress());
    expect(harness.linkPicks).toEqual(["unlink-chat"]);
    // The linked line replaces the subtitle and is drawn by the title component.
    expect(typeof harness.lastOptions.headerTitle).toBe("function");
    expect(harness.lastOptions.unstable_headerSubtitle).toBeUndefined();
  });

  it("does not re-apply options for re-renders with equivalent header content", () => {
    render(<Header gitStatus={status([])} />);
    const applied = harness.setOptionsCalls;

    // Streaming re-renders the route with fresh callbacks and equal Git content.
    for (let index = 0; index < 20; index += 1) {
      render(<Header gitStatus={status([])} />);
    }
    expect(harness.setOptionsCalls).toBe(applied);
  });

  it.each([
    { name: "iPhone", splitView: false, isPad: false, glass: true, nativeColumns: false },
    { name: "iPhone columns", splitView: false, isPad: false, glass: true, nativeColumns: true },
    { name: "iPad split view", splitView: true, isPad: true, glass: true, nativeColumns: true },
    { name: "older iOS", splitView: false, isPad: false, glass: false, nativeColumns: false },
  ])(
    "updates visible shortcuts without empty slots on $name",
    ({ splitView, isPad, glass, nativeColumns }) => {
      harness.splitView = splitView;
      harness.isPad = isPad;
      harness.nativeColumns = nativeColumns;
      const shortcutIds = () =>
        (harness.renderedRightItems.at(-1) ?? [])
          .filter(
            (item) =>
              String(item.identifier).startsWith("thread-right-") &&
              item.identifier !== "thread-right-new-task",
          )
          .map((item) => item.identifier);

      render(<Header gitStatus={status([])} usesNativeHeaderGlass={glass} />);
      expect(shortcutIds()).toEqual(["thread-right-side-chat"]);

      harness.appearance.threadHeaderItems = ["sideChat", "files", "terminal"];
      render(<Header gitStatus={status([])} usesNativeHeaderGlass={glass} />);
      expect(shortcutIds()).toContain("thread-right-files");
      expect(shortcutIds()).toContain("thread-right-terminal");

      harness.appearance.threadHeaderItems = ["files"];
      render(<Header gitStatus={status([])} usesNativeHeaderGlass={glass} />);
      expect(shortcutIds()).toEqual(["thread-right-files"]);

      harness.appearance.threadHeaderItems = [];
      const mergeBack = vi.fn();
      render(
        <Header gitStatus={status([])} usesNativeHeaderGlass={glass} onMergeBack={mergeBack} />,
      );
      expect(shortcutIds()).toEqual(["thread-right-merge-back"]);
      const mergeItem = harness.renderedRightItems
        .at(-1)
        ?.find((item) => item.identifier === "thread-right-merge-back") as
        | { onPress: () => void }
        | undefined;
      act(() => mergeItem?.onPress());
      expect(mergeBack).toHaveBeenCalledOnce();

      render(<Header gitStatus={status([])} usesNativeHeaderGlass={glass} />);
      expect(shortcutIds()).toEqual([]);
      expect(harness.renderedRightItems.at(-1)?.some((item) => item.type === "spacing")).toBe(
        false,
      );
    },
  );

  it("merges Send to bot into the single More menu instead of emitting two ellipsis buttons", () => {
    harness.botEntries = [{ environmentId: "environment-1", bot: { id: "bot-1", name: "Scout" } }];
    render(<Header gitStatus={status([])} onArchiveChat={() => {}} />);
    const rightItems = harness.renderedRightItems.at(-1) ?? [];
    const ellipsisItems = rightItems.filter(
      (item) => (item.icon as { name?: string } | undefined)?.name === "ellipsis.circle",
    );
    expect(ellipsisItems).toHaveLength(1);
    const moreMenu = ellipsisItems[0] as {
      identifier: string;
      menu: { items: Array<{ label: string; onPress: () => void }> };
    };
    expect(moreMenu.identifier).toBe("thread-right-more");
    expect(moreMenu.menu.items.map((item) => item.label)).toEqual(["Send to Scout…", "Archive"]);
  });

  it("folds Media and Find in chat into More and subtracts right strip from custom title width on folded Duo", () => {
    harness.nativeColumns = true;
    harness.splitView = false;
    harness.windowWidth = 466;
    harness.safeAreaRight = 84;
    harness.linkPeer = { id: "thread-2", title: "API work" };
    const onOpenMedia = vi.fn();
    const onFindInChat = vi.fn();
    render(
      <Header
        gitStatus={status([])}
        onArchiveChat={() => {}}
        onOpenMedia={onOpenMedia}
        onFindInChat={onFindInChat}
      />,
    );
    const rightItems = harness.renderedRightItems.at(-1) ?? [];
    const ids = rightItems.map((item) => item.identifier);
    expect(ids).not.toContain("thread-media");
    expect(ids).not.toContain("thread-find");
    expect(ids).toContain("thread-right-side-chat");
    expect(ids).toContain("thread-right-more");
    const more = rightItems.find((item) => item.identifier === "thread-right-more") as {
      menu: { items: Array<{ label: string; onPress: () => void }> };
    };
    expect(more.menu.items.map((item) => item.label)).toContain("Find in chat");
    expect(more.menu.items.map((item) => item.label)).toContain("Media");
    act(() => more.menu.items.find((item) => item.label === "Find in chat")?.onPress());
    act(() => more.menu.items.find((item) => item.label === "Media")?.onPress());
    expect(onFindInChat).toHaveBeenCalledOnce();
    expect(onOpenMedia).toHaveBeenCalledOnce();

    // Custom header title maxWidth must subtract the 84 pt right strip (382 - 200 = 182, not 266).
    const renderTitle = harness.lastOptions.headerTitle as (() => React.ReactElement) | undefined;
    expect(typeof renderTitle).toBe("function");
    const titleEl = renderTitle!();
    expect((titleEl.props as { maxWidth?: number }).maxWidth).toBe(182);
  });
});
