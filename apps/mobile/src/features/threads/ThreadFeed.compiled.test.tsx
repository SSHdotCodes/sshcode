// @vitest-environment jsdom
import {
  EnvironmentId,
  MessageId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { buildThreadFeed } from "../../lib/threadActivity";
import type { ThreadWorkLog } from "./thread-work-log";
import { ThreadFeed, type ThreadFeedProps } from "./ThreadFeed";

/**
 * The thread feed as the phone runs it: vitest.config.ts compiles ThreadFeed.tsx with the React
 * Compiler, so these fail when memoization freezes a row. Native packages are stubbed; the
 * work log is captured to see what the feed hands it.
 */

type ThreadWorkLogProps = Parameters<typeof ThreadWorkLog>[0];
interface PressableProps {
  readonly accessibilityLabel?: string;
  readonly disabled?: boolean;
  readonly accessibilityState?: { readonly expanded?: boolean };
  readonly onLongPress?: () => void;
  readonly onPress?: () => void;
  readonly children?: unknown;
}

const harness = vi.hoisted(() => {
  // Whatever a stubbed native API returns: callable, chainable, and 0 in arithmetic.
  // No `prototype` or `$$typeof`, so React never takes it for a class or a special element.
  const anything: unknown = new Proxy(function anything() {}, {
    get: (_target, key) =>
      key === Symbol.toPrimitive
        ? () => 0
        : key === "then" || key === "prototype" || key === "$$typeof"
          ? undefined
          : anything,
    apply: () => anything,
  });
  // Keys React reads off a component type; everything else is a namespace member.
  const reactKeys = new Set([
    "$$typeof",
    "_context",
    "_init",
    "_payload",
    "childContextTypes",
    "compare",
    "contextType",
    "contextTypes",
    "defaultProps",
    "displayName",
    "getDefaultProps",
    "getDerivedStateFromProps",
    "length",
    "name",
    "propTypes",
    "prototype",
    "render",
    "then",
    "toJSON",
    "type",
  ]);
  // Renders its children; `Animated.View`-style members are components too, the same one on
  // every read so React keeps their state across renders.
  const component = (): unknown => {
    const members = new Map<string, unknown>();
    return new Proxy(({ children }: { readonly children?: unknown }) => children ?? null, {
      get: (target, key) => {
        if (typeof key === "symbol" || reactKeys.has(key)) return Reflect.get(target, key);
        if (!/^[A-Z]/.test(key)) return anything;
        if (!members.has(key)) members.set(key, component());
        return members.get(key);
      },
    });
  };
  const stubModule = (overrides: Record<string, unknown> = {}) =>
    new Proxy(
      { ...overrides },
      {
        get(target: Record<string, unknown>, key) {
          if (typeof key === "symbol" || key === "then") return undefined;
          if (key === "__esModule") return true;
          target[key] ??= key === "default" || /^[A-Z]/.test(key) ? component() : anything;
          return target[key];
        },
        has: () => true,
      },
    );
  const listState = { isAtEnd: true, contentLength: 800, scrollLength: 800 };
  const list = {
    getState: () => ({ ...listState, scroll: 0, indexByKey: () => undefined }),
    scrollToEnd: vi.fn(async () => undefined),
    scrollToOffset: () => undefined,
    scrollToIndex: async () => undefined,
    clearCaches: () => undefined,
    reportContentInset: () => undefined,
  };
  const navigation = {
    addListener: () => () => undefined,
    getState: () => ({ routes: [{ key: "thread-route" }] }),
    isFocused: () => true,
    navigate: () => undefined,
  };
  return {
    stubModule,
    listState,
    list,
    navigation,
    frames: new Map<number, FrameRequestCallback>(),
    listProps: null as { readonly onScrollBeginDrag: (event: unknown) => void } | null,
    pressables: new Map<string, PressableProps>(),
    /** The last "Worked for" row drawn: the only one that opens and has no label of its own. */
    turnFold: null as PressableProps | null,
    connection: {
      httpBaseUrl: "https://first.example",
      listeners: new Set<() => void>(),
      set(httpBaseUrl: string) {
        this.httpBaseUrl = httpBaseUrl;
        for (const listener of this.listeners) listener();
      },
    },
    workLogs: [] as ThreadWorkLogProps[],
    groupToggles: [] as Array<{ readonly onToggle: () => void }>,
  };
});

vi.mock("react-native", () =>
  harness.stubModule({
    // Not "ios": skips the phone's wait for a measured viewport and its opening preview.
    Platform: {
      OS: "android",
      isPad: false,
      Version: 36,
      select: (options: Record<string, unknown>) => options.android ?? options.default,
    },
    StyleSheet: {
      create: <T,>(styles: T) => styles,
      flatten: <T,>(style: T) => style,
      absoluteFill: {},
      absoluteFillObject: {},
      hairlineWidth: 1,
    },
    useWindowDimensions: () => ({ width: 390, height: 844, scale: 3, fontScale: 1 }),
    Dimensions: {
      get: () => ({ width: 390, height: 844, scale: 3, fontScale: 1 }),
      addEventListener: () => ({ remove: () => undefined }),
    },
    AppState: {
      currentState: "active",
      addEventListener: () => ({ remove: () => undefined }),
    },
    Pressable: (props: PressableProps) => {
      if (props.accessibilityLabel) harness.pressables.set(props.accessibilityLabel, props);
      else if (props.accessibilityState?.expanded !== undefined) harness.turnFold = props;
      return typeof props.children === "function"
        ? props.children({ pressed: false })
        : (props.children ?? null);
    },
  }),
);
vi.mock("@react-navigation/native", async () => {
  const { useEffect } = await import("react");
  return harness.stubModule({
    useNavigation: () => harness.navigation,
    useRoute: () => ({ key: "thread-route" }),
    useIsFocused: () => true,
    // A focused screen: the effect runs on mount and again whenever its callback changes.
    useFocusEffect: (effect: () => undefined | (() => void)) => useEffect(effect, [effect]),
  });
});
vi.mock("@legendapp/list/keyboard", async () => {
  const { Fragment, createElement, useImperativeHandle } = await import("react");
  return harness.stubModule({
    // Renders every row, like a list tall enough to show the whole feed.
    KeyboardAwareLegendList: (props: {
      readonly ref?: unknown;
      readonly data: ReadonlyArray<{ readonly id: string }>;
      readonly renderItem: (info: { item: unknown; index: number }) => unknown;
      readonly onScrollBeginDrag: (event: unknown) => void;
    }) => {
      useImperativeHandle(props.ref as never, () => harness.list);
      harness.listProps = props;
      return props.data.map((item, index) =>
        createElement(Fragment, { key: item.id }, props.renderItem({ item, index }) as never),
      );
    },
  });
});
vi.mock("./thread-work-log", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ThreadWorkLog: (props: ThreadWorkLogProps) => {
    harness.workLogs.push(props);
    return null;
  },
  ThreadWorkGroupToggle: (props: { readonly onToggle: () => void }) => {
    harness.groupToggles.push(props);
    return null;
  },
}));
vi.mock("../settings/appearance/AppearancePreferencesProvider", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useAppearancePreferences: () => ({
    appearance: {
      baseFontSize: 16,
      terminalFontSize: 13,
      codeFontSize: 13,
      codeWordBreak: false,
      isTerminalFontSizeCustom: false,
      isCodeFontSizeCustom: false,
    },
    harnessThemePreset: null,
    themeAppearance: "light",
  }),
}));
vi.mock("../../lib/useUniwindTheme", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useUniwindTheme: () => new Proxy({}, { get: () => "#808080" }),
}));
vi.mock("../../components/AppSymbol", () => ({ SymbolView: () => null }));
// The computer's address, which a reconnect can change while the chat is open.
vi.mock("../../state/session", async (importOriginal) => {
  const { useSyncExternalStore } = await import("react");
  const Option = await import("effect/Option");
  return {
    ...(await importOriginal<object>()),
    usePreparedConnection: () =>
      Option.some({
        httpBaseUrl: useSyncExternalStore(
          (listener) => {
            harness.connection.listeners.add(listener);
            return () => harness.connection.listeners.delete(listener);
          },
          () => harness.connection.httpBaseUrl,
        ),
      }),
  };
});
// An attachment link the server has not answered yet.
vi.mock("../../state/use-atom-query-runner", () => ({
  useAtomQueryRunner: () => () => new Promise(() => undefined),
}));
vi.mock("react-native-reanimated", () => harness.stubModule());
vi.mock("react-native-gesture-handler", () => harness.stubModule());
vi.mock("react-native-safe-area-context", () => harness.stubModule());
vi.mock("react-native-screens", () => harness.stubModule());
vi.mock("react-native-svg", () => harness.stubModule());
vi.mock("react-native-webview", () => harness.stubModule());
vi.mock("react-native-keyboard-controller", () => harness.stubModule());
vi.mock("react-native-enriched-markdown", () => harness.stubModule());
vi.mock("react-native-image-viewing", () => harness.stubModule());
vi.mock("react-native-shiki-engine", () => harness.stubModule());
vi.mock("@react-navigation/elements", () => harness.stubModule());
vi.mock("@react-native-menu/menu", () => harness.stubModule());
vi.mock("@legendapp/list/react-native", () => harness.stubModule());
vi.mock("@legendapp/list/reanimated", () => harness.stubModule());
vi.mock("@expo/ui/community/masked-view", () => harness.stubModule());
vi.mock("@expo/ui/community/datetime-picker", () => harness.stubModule());
vi.mock("@tabler/icons-react-native", () => harness.stubModule());
vi.mock("@tabler/icons-react-native/IconGitBranch", () => harness.stubModule());
vi.mock("@tabler/icons-react-native/IconGitMerge", () => harness.stubModule());
vi.mock("@tabler/icons-react-native/IconGitCommit", () => harness.stubModule());
vi.mock("@tabler/icons-react-native/IconGitPullRequestClosed", () => harness.stubModule());
vi.mock("@tabler/icons-react-native/IconGitPullRequestDraft", () => harness.stubModule());
vi.mock("@tabler/icons-react-native/IconGitPullRequest", () => harness.stubModule());
vi.mock("@tabler/icons-react-native/IconFileDiff", () => harness.stubModule());
vi.mock("expo", () => harness.stubModule());
vi.mock("expo/fetch", () => harness.stubModule());
vi.mock("expo-clipboard", () => harness.stubModule());
vi.mock("expo-constants", () => harness.stubModule());
vi.mock("expo-crypto", () => harness.stubModule());
vi.mock("expo-device", () => harness.stubModule());
vi.mock("expo-document-picker", () => harness.stubModule());
vi.mock("expo-file-system", () => harness.stubModule());
vi.mock("expo-haptics", () => harness.stubModule());
vi.mock("expo-image", () => harness.stubModule());
vi.mock("expo-image-manipulator", () => harness.stubModule());
vi.mock("expo-image-picker", () => harness.stubModule());
vi.mock("expo-network", () => harness.stubModule());
vi.mock("expo-secure-store", () => harness.stubModule());
vi.mock("expo-sharing", () => harness.stubModule());
vi.mock("expo-sqlite", () => harness.stubModule());
vi.mock("expo-sqlite/kv-store", () => harness.stubModule());
vi.mock("expo-symbols", () => harness.stubModule());
vi.mock("expo-video", () => harness.stubModule());
vi.mock("pele", () => harness.stubModule());
vi.mock("uniwind", () => harness.stubModule());

let root: Root;
let nextFrame = 0;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    harness.frames.set(++nextFrame, callback);
    return nextFrame;
  });
  vi.stubGlobal("cancelAnimationFrame", (frame: number) => harness.frames.delete(frame));
  Object.assign(harness.listState, { isAtEnd: true, contentLength: 800, scrollLength: 800 });
  harness.list.scrollToEnd.mockClear();
  harness.frames.clear();
  harness.workLogs.length = 0;
  harness.groupToggles.length = 0;
  harness.pressables.clear();
  harness.connection.httpBaseUrl = "https://first.example";
  root = createRoot(document.createElement("div"));
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

function flushFrames() {
  act(() => {
    for (const [frame, callback] of harness.frames) {
      harness.frames.delete(frame);
      callback(0);
    }
  });
}

const environmentId = EnvironmentId.make("env-compiled-feed");
const threadId = ThreadId.make("thread-compiled-feed");
const runId = RunId.make("run-compiled-feed");

/** A prompt and the command the agent is still running for it. */
function feedWithCommand(thread: ThreadId, attachments: ReadonlyArray<unknown> = []) {
  const at = (second: number) => DateTime.makeUnsafe(Date.UTC(2026, 11, 19, 10, 0, second));
  const base = (id: string, ordinal: number) => ({
    id: TurnItemId.make(id),
    threadId: thread,
    runId,
    nodeId: null,
    parentItemId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    ordinal,
    status: "completed",
    title: null,
    startedAt: at(ordinal),
    updatedAt: at(ordinal),
    completedAt: at(ordinal),
  });
  const items = [
    {
      ...base("u-1", 1),
      type: "user_message",
      messageId: MessageId.make("m-u-1"),
      text: "Run the tests",
      attachments,
      inputIntent: "turn_start",
      createdBy: "user",
      creationSource: "mobile",
    },
    {
      ...base("t-1", 2),
      type: "command_execution",
      input: "pnpm test",
      output: "ok",
      exitCode: 0,
    },
  ] as OrchestrationV2TurnItem[];
  return buildThreadFeed(
    items.map((item, position) => ({
      position,
      visibility: "local" as const,
      sourceThreadId: thread,
      sourceItemId: item.id,
      item,
    })),
  );
}

const listRef: ThreadFeedProps["listRef"] = { current: null };
const freeze = { value: false } as ThreadFeedProps["freeze"];
const contentInsetEndAdjustment = { value: 0 } as ThreadFeedProps["contentInsetEndAdjustment"];

function feedProps(overrides: Partial<ThreadFeedProps> = {}): ThreadFeedProps {
  return {
    queuedMessages: [],
    dispatchingMessageId: null,
    editingMessageId: null,
    onEditPendingMessage: null,
    environmentId,
    threadId,
    threadTitle: "Compiled feed",
    draftKey: null,
    canOperateMessage: true,
    supportsRollback: false,
    messageRunActive: false,
    rewindInProgress: false,
    onRewindingChange: () => undefined,
    feed: feedWithCommand(overrides.threadId ?? threadId),
    contentPresentation: { kind: "ready" },
    showLoadingPlaceholder: false,
    agentLabel: "Agent",
    // A running turn keeps its work out of the folded run summary.
    latestRun: {
      runId,
      status: "running",
      startedAt: "2026-12-19T10:00:01.000Z",
      completedAt: null,
    },
    activeWorkStartedAt: null,
    // The screen's own ref and shared values: the same objects on every render.
    listRef,
    freeze,
    anchorMessageId: null,
    submittedMessageId: null,
    contentInsetEndAdjustment,
    initialViewportWidth: 390,
    ...overrides,
  };
}

const latestWorkLog = () => harness.workLogs.at(-1)!;
const openWorkGroup = () => act(() => harness.groupToggles.at(-1)!.onToggle());

it("a tapped work row opens", () => {
  act(() => root.render(<ThreadFeed {...feedProps()} />));
  openWorkGroup();
  const row = latestWorkLog().activities[0]!;
  expect(latestWorkLog().expandedRows[row.id]).toBeFalsy();

  act(() => latestWorkLog().onToggleRow(row.id, latestWorkLog().anchorKey));

  expect(latestWorkLog().expandedRows[row.id]).toBe(true);
});

it("a turn opened by hand stays open when the agent wakes for its next one", () => {
  const finished = {
    runId,
    status: "completed" as const,
    startedAt: "2026-12-19T10:00:01.000Z",
    completedAt: "2026-12-19T10:00:05.000Z",
  };
  act(() => root.render(<ThreadFeed {...feedProps({ latestRun: finished })} />));
  act(() => harness.turnFold!.onPress!());
  expect(harness.turnFold?.accessibilityState?.expanded).toBe(true);

  act(() =>
    root.render(
      <ThreadFeed
        {...feedProps({
          latestRun: {
            ...finished,
            runId: RunId.make("wake"),
            status: "running",
            completedAt: null,
          },
        })}
      />,
    ),
  );
  expect(harness.turnFold?.accessibilityState?.expanded).toBe(true);
});

it("a work group's scroll position stays with its chat", () => {
  act(() => root.render(<ThreadFeed {...feedProps()} />));
  openWorkGroup();
  const group = latestWorkLog().anchorKey;
  latestWorkLog().scrollPositions.set(group, {
    rowId: group,
    offsetWithinRow: 12,
    scrollOffset: 240,
    contentHeight: 900,
  });

  // The same chat id on another computer has the same work group ids.
  const otherEnvironment = EnvironmentId.make("env-compiled-feed-other");
  act(() => root.render(<ThreadFeed {...feedProps({ environmentId: otherEnvironment })} />));

  expect(latestWorkLog().scrollPositions.has(group)).toBe(false);
});

it("switching chats on a shown screen opens the new chat at its latest message", () => {
  Object.assign(harness.listState, { isAtEnd: false, contentLength: 2400, scrollLength: 800 });
  act(() => root.render(<ThreadFeed {...feedProps()} />));
  flushFrames();
  // The reader drags, which ends this chat's opening pin to the end.
  act(() =>
    harness.listProps!.onScrollBeginDrag({
      nativeEvent: { contentOffset: { y: 0 }, layoutMeasurement: { height: 800 } },
    }),
  );
  harness.list.scrollToEnd.mockClear();

  const otherThread = ThreadId.make("thread-compiled-feed-other");
  act(() => root.render(<ThreadFeed {...feedProps({ threadId: otherThread })} />));
  flushFrames();

  expect(harness.list.scrollToEnd).toHaveBeenCalledWith({ animated: false });
});

it("a file being opened is let go when the computer's address changes", () => {
  const notes = {
    type: "file",
    id: "att-notes",
    name: "notes.txt",
    mimeType: "text/plain",
    sizeBytes: 12,
  };
  act(() =>
    root.render(<ThreadFeed {...feedProps({ feed: feedWithCommand(threadId, [notes]) })} />),
  );
  const tile = () => harness.pressables.get("Open notes.txt")!;
  act(() => tile().onLongPress!());
  expect(tile().disabled).toBe(true);

  act(() => harness.connection.set("https://second.example"));

  expect(tile().disabled).toBe(false);
});
