import {
  BUILT_IN_BROWSER_PROFILES,
  DEFAULT_BROWSER_PROFILE_ID,
  DEFAULT_PREVIEW_APPEARANCE,
  DEFAULT_PREVIEW_ZOOM_FACTOR,
  EnvironmentId,
  FILL_PREVIEW_VIEWPORT,
  ThreadId,
} from "@t3tools/contracts";
import { act, Activity, createElement, Profiler } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import * as Cause from "effect/Cause";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(async (_tabId: string, _url: string): Promise<void> => undefined),
  rememberPreviewUrl: vi.fn(),
  readPreparedConnection: vi.fn(() => ({ httpBaseUrl: "http://172.25.85.75:3773" })),
  readEnvironmentScope: vi.fn(() => true),
  setAnnotationSendEnabled: vi.fn(async (): Promise<void> => undefined),
  cancelPickElement: vi.fn(async () => undefined),
  submittedUrl: null as ((url: string) => boolean | Promise<boolean>) | null,
  openExternal: vi.fn(async (_url: string): Promise<void> => undefined),
  openInBrowser: null as (() => void) | null,
  openDownload: null as (() => void) | null,
  zoomIn: null as (() => void) | null,
  adjust: vi.fn((_request: { input: { zoomFactor?: number } }) => new Promise<never>(() => {})),
  deviceToolbar: null as {
    readonly aspectRatio: number | null;
    readonly onAspectRatioChange: (ratio: number | null) => void;
  } | null,
  /** The tab runs in the computer's own browser and streams here. */
  serverPage: null as { readonly url: string; readonly download?: object } | null,
  emptyStateUrl: null as ((url: string) => void) | null,
  togglePictureInPicture: null as (() => void) | null,
  toggleNativePictureInPicture: null as (() => void) | null,
  pictureInPicturePressed: false,
  miniPlayerTabId: null as string | null,
  openMiniPlayer: vi.fn(),
  closeMiniPlayer: vi.fn(),
  closeRightPanel: vi.fn(),
  openPictureInPicture: vi.fn(async (_tabId: string): Promise<void> => undefined),
  closePictureInPicture: vi.fn(async (_tabId: string): Promise<void> => undefined),
  pickElement: vi.fn(),
  addPreviewAnnotation: vi.fn(),
  addImage: vi.fn(),
  toggleAnnotation: null as (() => void) | null,
  pickPressed: false,
  pictureInPicture: false,
  showEmptyState: false,
  noTab: false,
  loading: false,
  serverEpoch: null as string | null,
  recordingTabIds: new Set<string>(),
  recordingRuntimeTabId: null as string | null,
  recordVisitForThread: vi.fn(),
  unreachable: false,
  moveTab: null as (() => void) | null,
  openSession: vi.fn(),
  openBrowser: vi.fn(),
}));

const EMPTY_HISTORY: never[] = [];

const STUB_BROWSER_DEFAULTS = {
  viewport: FILL_PREVIEW_VIEWPORT,
  zoomFactor: DEFAULT_PREVIEW_ZOOM_FACTOR,
  appearance: DEFAULT_PREVIEW_APPEARANCE,
  autoShowFloatingPreview: true,
  profiles: BUILT_IN_BROWSER_PROFILES,
  profileId: DEFAULT_BROWSER_PROFILE_ID,
};

vi.mock("~/browserHistoryStore", () => ({
  recordVisitForThread: mocks.recordVisitForThread,
  setTitleForThreadUrl: vi.fn(),
  removeUrlForThread: vi.fn(),
  BROWSER_HISTORY_MAX_ENTRIES_PER_PROJECT: 50,
  useThreadRecentHistory: () => EMPTY_HISTORY,
}));

vi.mock("~/state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/session")>()),
  readPreparedConnection: mocks.readPreparedConnection,
  readEnvironmentScope: mocks.readEnvironmentScope,
  useEnvironmentScope: mocks.readEnvironmentScope,
}));

// File-preview errors share a module with asset hooks. Keep the pure URL resolver
// without importing those hooks and their environment runtime into chrome tests.
vi.mock("~/assets/assetUrls", async () => {
  const { resolveAssetUrl } = await import("@t3tools/client-runtime/state/assets");
  return { resolveAssetUrl };
});

// Stubbed at the direct dependency rather than letting the real module pull in
// `useSettings` -> `state/server`, which would drag the whole settings and
// connection graph into a test that only cares about the browser chrome.
vi.mock("~/browser/browserDefaults", () => ({
  useBrowserDefaults: () => STUB_BROWSER_DEFAULTS,
  getBrowserDefaults: () => STUB_BROWSER_DEFAULTS,
  browserDefaultOpenViewport: () => FILL_PREVIEW_VIEWPORT,
  browserDefaultOpenProfileId: () => DEFAULT_BROWSER_PROFILE_ID,
  browserDefaultTabState: () => ({
    zoomFactor: DEFAULT_PREVIEW_ZOOM_FACTOR,
    colorScheme: DEFAULT_PREVIEW_APPEARANCE,
  }),
  browserResponsiveViewportForToggle: () => ({
    _tag: "freeform" as const,
    width: 1024,
    height: 768,
  }),
}));

vi.mock("~/composerDraftStore", () => ({
  useComposerDraftStore: (
    select: (store: { addPreviewAnnotation: () => void; addImage: () => void }) => unknown,
  ) =>
    select({
      addPreviewAnnotation: mocks.addPreviewAnnotation,
      addImage: mocks.addImage,
    }),
}));

vi.mock("~/localApi", () => ({
  readLocalApi: () => ({ shell: { openExternal: mocks.openExternal } }),
}));

vi.mock("~/previewStateStore", () => ({
  rememberPreviewUrl: mocks.rememberPreviewUrl,
  updatePreviewServerSnapshot: vi.fn(),
  useThreadPreviewState: () => ({
    activeTabId: mocks.noTab ? null : "tab-1",
    serverEpoch: mocks.serverEpoch,
    desktopByTabId: {
      "tab-1": {
        hasWebContents: true,
        canGoBack: false,
        canGoForward: false,
        loading: mocks.loading,
        zoomFactor: 1,
        pictureInPicture: mocks.pictureInPicture,
        colorScheme: "system",
        audioMuted: false,
        audible: false,
        controller: "none",
      },
    },
    recentlySeenUrls: [],
    sessions: mocks.showEmptyState
      ? {}
      : {
          "tab-1": {
            threadId: "thread-1",
            tabId: "tab-1",
            ...(mocks.serverPage
              ? {
                  runtime: "server",
                  viewport: { _tag: "freeform", width: 800, height: 400 },
                }
              : {}),
            navStatus: mocks.serverPage
              ? {
                  _tag: mocks.serverPage.download ? "LoadFailed" : "Success",
                  title: "",
                  ...mocks.serverPage,
                }
              : mocks.unreachable
                ? {
                    _tag: "LoadFailed",
                    url: "http://example.com/",
                    title: "",
                    code: -105,
                    description: "ERR_NAME_NOT_RESOLVED",
                  }
                : {
                    _tag: "Success",
                    url: "http://example.com/",
                    title: "Example",
                  },
            canGoBack: false,
            canGoForward: false,
            updatedAt: "2026-07-13T00:00:00.000Z",
          },
          ...(mocks.serverPage
            ? {
                "tab-2": {
                  threadId: "thread-1",
                  tabId: "tab-2",
                  runtime: "server",
                  viewport: { _tag: "freeform", width: 500, height: 500 },
                  navStatus: { _tag: "Success", title: "", ...mocks.serverPage },
                },
              }
            : {}),
        },
  }),
}));

vi.mock("~/state/environments", () => ({
  useEnvironment: () => ({ label: "WSL" }),
  useEnvironmentHttpBaseUrl: () => "http://172.25.85.75:3773",
  usePrimaryEnvironmentId: () => null,
}));

vi.mock("~/state/preview", () => ({
  previewEnvironment: { open: {}, close: {}, resize: {}, adjust: "adjust" },
}));

vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) => (command === "adjust" ? mocks.adjust : vi.fn()),
}));

vi.mock("~/browser/browserRecording", () => ({
  findActiveBrowserRecordingRuntimeTabId: () => mocks.recordingRuntimeTabId,
  isBrowserRecordingStartCancelledError: vi.fn(() => false),
  startBrowserRecording: vi.fn(),
  stopBrowserRecording: vi.fn(),
  useActiveBrowserRecordingTabIds: () => mocks.recordingTabIds,
}));

vi.mock("~/browser/browserSurfaceStore", () => ({
  useBrowserSurfaceStore: (
    select: (state: { byTabId: Record<string, { rect?: unknown }> }) => unknown,
  ) => select({ byTabId: {} }),
}));

vi.mock("~/previewMiniPlayerStore", () => {
  const usePreviewMiniPlayerStore = Object.assign(
    (select: (state: unknown) => unknown) =>
      select({
        byThreadKey: mocks.miniPlayerTabId
          ? {
              "environment-1:thread-1": {
                source: { kind: "browser", tabId: mocks.miniPlayerTabId },
                position: null,
              },
            }
          : {},
      }),
    {
      getState: () => ({
        open: mocks.openMiniPlayer,
        close: mocks.closeMiniPlayer,
      }),
    },
  );
  return {
    browserMiniPlayerSource: (tabId: string) => ({ kind: "browser", tabId }),
    selectThreadPreviewMiniPlayerTabId: (
      byThreadKey: Record<string, { source: { tabId: string }; position: null }>,
    ) => byThreadKey["environment-1:thread-1"]?.source.tabId ?? null,
    usePreviewMiniPlayerStore,
  };
});

vi.mock("~/rightPanelStore", () => ({
  useRightPanelStore: {
    getState: () => ({ close: mocks.closeRightPanel, openBrowser: mocks.openBrowser }),
  },
}));

vi.mock("~/browser/previewRuntime", () => ({
  alternatePreviewRuntime: () => (mocks.unreachable ? "server" : null),
  useRendersServerTabNatively: () => false,
}));
vi.mock("./openPreviewSession", () => ({ openPreviewSession: mocks.openSession }));
vi.mock("./closePreviewSession", () => ({ closePreviewSession: vi.fn(async () => undefined) }));

vi.mock("~/components/ui/toast", () => ({
  stackedThreadToast: vi.fn(),
  toastManager: { add: vi.fn() },
}));

vi.mock("./previewBridge", () => ({
  previewBridge: {
    navigate: mocks.navigate,
    pickElement: mocks.pickElement,
    setAnnotationSendEnabled: mocks.setAnnotationSendEnabled,
    cancelPickElement: mocks.cancelPickElement,
    pictureInPicture: {
      open: mocks.openPictureInPicture,
      close: mocks.closePictureInPicture,
    },
  },
}));

vi.mock("./PreviewChromeRow", () => ({
  PreviewChromeRow: (props: {
    onSubmit: (url: string) => boolean | Promise<boolean>;
    onOpenInBrowser?: () => void;
    onPickElement?: () => void;
    pickActive?: boolean;
    onPictureInPicture?: () => void;
    pictureInPicture?: boolean;
    trailingActions?: {
      props: { actions?: { toggleNativePictureInPicture?: () => void; zoomIn?: () => void } };
    };
  }) => {
    mocks.submittedUrl = props.onSubmit;
    mocks.openInBrowser = props.onOpenInBrowser ?? null;
    mocks.toggleAnnotation = props.onPickElement ?? null;
    mocks.pickPressed = props.pickActive ?? false;
    mocks.togglePictureInPicture = props.onPictureInPicture ?? null;
    mocks.toggleNativePictureInPicture =
      props.trailingActions?.props.actions?.toggleNativePictureInPicture ?? null;
    mocks.pictureInPicturePressed = props.pictureInPicture ?? false;
    mocks.zoomIn = props.trailingActions?.props.actions?.zoomIn ?? null;
    return null;
  },
}));

vi.mock("./PreviewEmptyState", () => ({
  PreviewEmptyState: (props: { onOpenUrl: (url: string) => void }) => {
    mocks.emptyStateUrl = props.onOpenUrl;
    return null;
  },
}));
vi.mock("./PreviewMoreMenu", () => ({
  PreviewMoreMenu: (props: { actions: { toggleNativePictureInPicture?: () => void } }) => {
    mocks.toggleNativePictureInPicture = props.actions.toggleNativePictureInPicture ?? null;
    return null;
  },
}));
vi.mock("~/state/previewStream", () => ({ usePreviewStreamAccess: () => null }));
vi.mock("~/browser/BrowserDeviceToolbar", () => ({
  BrowserDeviceToolbar: (props: NonNullable<typeof mocks.deviceToolbar>) => {
    mocks.deviceToolbar = props;
    return null;
  },
}));
vi.mock("~/browser/ServerBrowserSurface", () => ({ ServerBrowserSurface: () => null }));
vi.mock("./PreviewUnreachable", () => ({
  PreviewFileNotShown: (props: { onOpen: () => void }) => {
    mocks.openDownload = props.onOpen;
    return null;
  },
  PreviewUnreachable: (props: { move?: { onMove: () => void } }) => {
    mocks.moveTab = props.move?.onMove ?? null;
    return null;
  },
}));
vi.mock("./ZoomIndicator", () => ({ ZoomIndicator: () => null }));
vi.mock("./AgentBrowserCursor", () => ({
  AgentBrowserCursor: () => createElement("agent-cursor"),
}));
vi.mock("~/browser/BrowserSurfaceSlot", () => ({ BrowserSurfaceSlot: () => null }));
vi.mock("./usePreviewSession", () => ({ usePreviewSession: vi.fn() }));

import { PreviewView } from "./PreviewView";
import { toastManager } from "~/components/ui/toast";
import { previewRuntimeTabId } from "~/browser/previewRuntimeTabId";

const TEST_THREAD_REF = {
  environmentId: EnvironmentId.make("environment-1"),
  threadId: ThreadId.make("thread-1"),
} as const;
const TEST_RUNTIME_TAB_ID = previewRuntimeTabId(TEST_THREAD_REF, null, "tab-1");

// ReactDOM needs a host, but this unit suite intentionally has no DOM dependency.
class TestNode {
  parentNode: TestNode | null = null;
  childNodes: TestNode[] = [];
  readonly nodeName: string;
  readonly tagName: string;
  readonly namespaceURI = "http://www.w3.org/1999/xhtml";
  readonly style = {};

  constructor(
    name: string,
    readonly ownerDocument: TestNode | null = null,
    readonly nodeType = 1,
  ) {
    this.nodeName = name.toUpperCase();
    this.tagName = this.nodeName;
  }

  set textContent(_value: string) {
    this.childNodes = [];
  }

  appendChild(child: TestNode) {
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  removeChild(child: TestNode) {
    this.childNodes.splice(this.childNodes.indexOf(child), 1);
    child.parentNode = null;
    return child;
  }

  readonly attributes = new Map<string, string>();

  insertBefore(child: TestNode, before: TestNode | null) {
    child.parentNode = this;
    const index = before ? this.childNodes.indexOf(before) : -1;
    if (index >= 0) this.childNodes.splice(index, 0, child);
    else this.childNodes.push(child);
    return child;
  }

  createElement(name: string) {
    return new TestNode(name, this);
  }
  createElementNS(_namespace: string, name: string) {
    return new TestNode(name, this);
  }

  addEventListener() {}
  removeEventListener() {}
  focus() {}
  select() {}
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  querySelector() {
    return null;
  }
}

function installTestDom() {
  const document = new TestNode("#document", null, 9);
  const events = new EventTarget();
  const window = {
    document,
    HTMLIFrameElement: TestNode,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
    dispatchEvent: events.dispatchEvent.bind(events),
  };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", window);
  vi.stubGlobal("HTMLIFrameElement", window.HTMLIFrameElement);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  return document;
}

describe("PreviewView navigation", () => {
  beforeEach(() => {
    mocks.navigate.mockClear();
    mocks.rememberPreviewUrl.mockClear();
    mocks.readPreparedConnection.mockClear();
    mocks.readEnvironmentScope.mockReset().mockReturnValue(true);
    mocks.setAnnotationSendEnabled.mockClear();
    mocks.cancelPickElement.mockClear();
    mocks.submittedUrl = null;
    mocks.emptyStateUrl = null;
    mocks.togglePictureInPicture = null;
    mocks.toggleNativePictureInPicture = null;
    mocks.pictureInPicturePressed = false;
    mocks.miniPlayerTabId = null;
    mocks.openMiniPlayer.mockClear();
    mocks.closeMiniPlayer.mockClear();
    mocks.closeRightPanel.mockClear();
    mocks.openPictureInPicture.mockClear();
    mocks.closePictureInPicture.mockClear();
    mocks.pickElement.mockReset();
    mocks.addPreviewAnnotation.mockClear();
    vi.mocked(toastManager.add).mockClear();
    mocks.addImage.mockClear();
    mocks.toggleAnnotation = null;
    mocks.pickPressed = false;
    mocks.unreachable = false;
    mocks.openExternal.mockClear();
    mocks.openInBrowser = null;
    mocks.openDownload = null;
    mocks.serverPage = null;
    mocks.moveTab = null;
    mocks.openSession.mockReset();
    mocks.openBrowser.mockClear();
    mocks.pictureInPicture = false;
    mocks.showEmptyState = false;
    mocks.noTab = false;
    mocks.loading = false;
    mocks.serverEpoch = null;
    mocks.recordingTabIds = new Set();
    mocks.recordingRuntimeTabId = null;
    mocks.recordVisitForThread.mockClear();
  });

  it("shows the cursor in a replacement browser while the old instance still records", async () => {
    const document = installTestDom();
    const { createRoot } = await import("react-dom/client");
    const container = document.createElement("div");
    const root = createRoot(container as unknown as Element);
    const hasCursor = (node: TestNode): boolean =>
      node.nodeName === "AGENT-CURSOR" || node.childNodes.some(hasCursor);
    mocks.recordingTabIds.add(TEST_RUNTIME_TAB_ID);
    mocks.recordingRuntimeTabId = TEST_RUNTIME_TAB_ID;
    try {
      await act(() => {
        root.render(<PreviewView threadRef={TEST_THREAD_REF} tabId="tab-1" visible />);
      });
      expect(hasCursor(container)).toBe(false);
      mocks.serverEpoch = "replacement-server";
      await act(() => {
        root.render(<PreviewView threadRef={TEST_THREAD_REF} tabId="tab-1" visible />);
      });
      expect(hasCursor(container)).toBe(true);
      expect(mocks.recordingTabIds.has(TEST_RUNTIME_TAB_ID)).toBe(true);
    } finally {
      await act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("does not rerender while loading time passes", async () => {
    vi.useFakeTimers();
    mocks.loading = true;
    const document = installTestDom();
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(document.createElement("div") as unknown as Element);
    const onRender = vi.fn();

    try {
      await act(() => {
        root.render(
          <Profiler id="preview" onRender={onRender}>
            <PreviewView threadRef={TEST_THREAD_REF} tabId="tab-1" visible />
          </Profiler>,
        );
      });
      const initialRenderCount = onRender.mock.calls.length;

      await act(() => vi.advanceTimersByTimeAsync(1_000));

      expect(onRender).toHaveBeenCalledTimes(initialRenderCount);
    } finally {
      await act(() => root.unmount());
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it.each([
    [
      "https://localhost:8000/dashboard?mode=test#top",
      "https://localhost:8000/dashboard?mode=test#top",
    ],
    ["localhost:5173/app", "http://localhost:5173/app"],
  ])("preserves a direct localhost URL in a WSL environment", async (submitted, expected) => {
    renderToStaticMarkup(
      <PreviewView
        threadRef={{
          environmentId: EnvironmentId.make("environment-1"),
          threadId: ThreadId.make("thread-1"),
        }}
        tabId="tab-1"
        visible
      />,
    );

    expect(mocks.submittedUrl).not.toBeNull();
    mocks.submittedUrl?.(submitted);

    await vi.waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledWith(TEST_RUNTIME_TAB_ID, expected),
    );
    expect(mocks.rememberPreviewUrl).toHaveBeenCalledWith(
      {
        environmentId: "environment-1",
        threadId: "thread-1",
      },
      expected,
    );
  });

  it("hands the page the focus at once while it is still loading", () => {
    renderToStaticMarkup(<PreviewView threadRef={TEST_THREAD_REF} tabId="tab-1" visible />);
    // The desktop app answers only when the page has finished loading.
    mocks.navigate.mockReturnValue(new Promise(() => {}));
    try {
      expect(mocks.submittedUrl?.("https://slow.example/")).toBe(true);
      expect(mocks.submittedUrl?.("https://slow.example/")).toBe(true);
      expect(mocks.navigate).toHaveBeenCalledTimes(2);
    } finally {
      mocks.navigate.mockReset();
      mocks.navigate.mockResolvedValue(undefined);
    }
  });

  it("keeps the address editable if opening the browser goes unanswered", async () => {
    const document = installTestDom();
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(document.createElement("div") as unknown as Element);
    mocks.showEmptyState = true;
    mocks.noTab = true;
    mocks.openSession.mockResolvedValue({ _tag: "Failure", cause: Cause.interrupt() });
    try {
      await act(() => root.render(<PreviewView threadRef={TEST_THREAD_REF} visible />));
      const accepted = await mocks.submittedUrl!("news today");
      expect(mocks.openSession).toHaveBeenCalledOnce();
      expect(accepted).toBe(false);
      expect(mocks.recordVisitForThread).not.toHaveBeenCalled();
      expect(toastManager.add).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ type: "warning" }),
      );
    } finally {
      await act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("reports an invalid address without navigating or closing the edit", () => {
    renderToStaticMarkup(
      <PreviewView
        threadRef={{
          environmentId: EnvironmentId.make("environment-1"),
          threadId: ThreadId.make("thread-1"),
        }}
        tabId="tab-1"
        visible
      />,
    );
    expect(mocks.submittedUrl?.("htps://river.example/data")).toBe(false);
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(toastManager.add).toHaveBeenCalledWith(
      expect.objectContaining({ type: "error", description: expect.stringContaining("htps:") }),
    );
  });

  it("records a history visit with the normalized requested url on submit", async () => {
    renderToStaticMarkup(
      <PreviewView
        threadRef={{
          environmentId: EnvironmentId.make("environment-1"),
          threadId: ThreadId.make("thread-1"),
        }}
        tabId="tab-1"
        visible
      />,
    );

    mocks.submittedUrl?.("localhost:3000/admin");
    await vi.waitFor(() => {
      expect(mocks.recordVisitForThread).toHaveBeenCalledWith(
        expect.objectContaining({ threadId: expect.anything() }),
        "http://localhost:3000/admin",
      );
    });
  });

  it("maps an empty-state localhost server onto the WSL host", async () => {
    mocks.showEmptyState = true;
    renderToStaticMarkup(
      <PreviewView
        threadRef={{
          environmentId: EnvironmentId.make("environment-1"),
          threadId: ThreadId.make("thread-1"),
        }}
        tabId="tab-1"
        visible
      />,
    );

    expect(mocks.emptyStateUrl).not.toBeNull();
    mocks.emptyStateUrl?.("http://localhost:5173/app?mode=test#top");

    await vi.waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledWith(
        TEST_RUNTIME_TAB_ID,
        "http://172.25.85.75:5173/app?mode=test#top",
      ),
    );
    expect(mocks.rememberPreviewUrl).toHaveBeenCalledWith(
      {
        environmentId: "environment-1",
        threadId: "thread-1",
      },
      "http://172.25.85.75:5173/app?mode=test#top",
    );
    await vi.waitFor(() =>
      expect(mocks.recordVisitForThread).toHaveBeenCalledWith(
        expect.objectContaining({ threadId: expect.anything() }),
        "http://localhost:5173/app?mode=test#top",
      ),
    );
  });

  it("opens and closes a thread-scoped floating preview for the active tab", async () => {
    const props = {
      threadRef: {
        environmentId: EnvironmentId.make("environment-1"),
        threadId: ThreadId.make("thread-1"),
      },
      tabId: "tab-1",
      visible: true,
    } as const;

    renderToStaticMarkup(<PreviewView {...props} />);
    expect(mocks.pictureInPicturePressed).toBe(false);
    mocks.togglePictureInPicture?.();
    expect(mocks.openMiniPlayer).toHaveBeenCalledWith(props.threadRef, {
      kind: "browser",
      tabId: "tab-1",
    });
    expect(mocks.closeRightPanel).toHaveBeenCalledWith(props.threadRef);

    mocks.miniPlayerTabId = "tab-1";
    renderToStaticMarkup(<PreviewView {...props} />);
    expect(mocks.pictureInPicturePressed).toBe(true);
    mocks.togglePictureInPicture?.();
    expect(mocks.closeMiniPlayer).toHaveBeenCalledWith(props.threadRef);
  });

  it("keeps the native preview window as a secondary action", async () => {
    const props = {
      threadRef: {
        environmentId: EnvironmentId.make("environment-1"),
        threadId: ThreadId.make("thread-1"),
      },
      tabId: "tab-1",
      visible: true,
    } as const;

    renderToStaticMarkup(<PreviewView {...props} />);
    mocks.toggleNativePictureInPicture?.();
    await vi.waitFor(() =>
      expect(mocks.openPictureInPicture).toHaveBeenCalledWith(TEST_RUNTIME_TAB_ID),
    );

    mocks.pictureInPicture = true;
    renderToStaticMarkup(<PreviewView {...props} />);
    mocks.toggleNativePictureInPicture?.();
    await vi.waitFor(() =>
      expect(mocks.closePictureInPicture).toHaveBeenCalledWith(TEST_RUNTIME_TAB_ID),
    );
  });

  it("forwards Cmd/Ctrl+Enter annotations to the composer send path", async () => {
    const annotation = {
      id: "annotation-1",
      pageUrl: "https://example.com/dashboard",
      pageTitle: "Dashboard",
      comment: "Tighten this spacing",
      elements: [],
      regions: [],
      strokes: [],
      styleChanges: [],
      screenshot: null,
      createdAt: "2026-07-27T00:00:00.000Z",
    };
    const onSendAnnotation = vi.fn();
    mocks.pickElement.mockResolvedValue({ annotation, submission: "send" });

    renderToStaticMarkup(
      <PreviewView
        threadRef={TEST_THREAD_REF}
        tabId="tab-1"
        visible
        onSendAnnotation={onSendAnnotation}
      />,
    );
    mocks.toggleAnnotation?.();

    await vi.waitFor(() => expect(onSendAnnotation).toHaveBeenCalledWith(annotation, null));
    expect(mocks.addPreviewAnnotation).toHaveBeenCalledWith(TEST_THREAD_REF, annotation);
  });

  it("retains the annotation locally when its own environment loses access during capture", async () => {
    const annotation = {
      id: "annotation-revoked",
      pageUrl: "https://example.com/dashboard",
      pageTitle: "Dashboard",
      comment: "Tighten this spacing",
      elements: [],
      regions: [],
      strokes: [],
      styleChanges: [],
      screenshot: null,
      createdAt: "2026-09-05T00:00:00.000Z",
    };
    const onSendAnnotation = vi.fn();
    let submitPick: (() => void) | undefined;
    mocks.pickElement.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          submitPick = () => resolve({ annotation, submission: "send" });
        }),
    );
    const document = installTestDom();
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(document.createElement("div") as unknown as Element);
    const view = () => (
      <PreviewView
        threadRef={TEST_THREAD_REF}
        tabId="tab-1"
        visible
        onSendAnnotation={onSendAnnotation}
      />
    );
    try {
      await act(async () => root.render(view()));
      await act(async () => mocks.toggleAnnotation?.());
      expect(submitPick).toBeDefined();
      expect(mocks.setAnnotationSendEnabled).toHaveBeenLastCalledWith(TEST_RUNTIME_TAB_ID, true);

      mocks.readEnvironmentScope.mockImplementation(
        (environmentId?: unknown) => environmentId !== TEST_THREAD_REF.environmentId,
      );
      await act(async () => root.render(view()));
      expect(mocks.setAnnotationSendEnabled).toHaveBeenLastCalledWith(TEST_RUNTIME_TAB_ID, false);
      await act(async () => submitPick!());
      expect(mocks.addPreviewAnnotation).toHaveBeenCalledWith(TEST_THREAD_REF, annotation);
      expect(onSendAnnotation).not.toHaveBeenCalled();

      mocks.readEnvironmentScope.mockReturnValue(true);
      mocks.pickElement.mockResolvedValue({ annotation, submission: "send" });
      await act(async () => root.render(view()));
      await act(async () => mocks.toggleAnnotation?.());
      expect(mocks.setAnnotationSendEnabled).toHaveBeenLastCalledWith(TEST_RUNTIME_TAB_ID, true);
      expect(onSendAnnotation).toHaveBeenCalledWith(annotation, null);
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("does not reopen a cancelled picker after the permission update finishes", async () => {
    let finishUpdate: (() => void) | undefined;
    mocks.setAnnotationSendEnabled.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishUpdate = resolve;
        }),
    );
    const document = installTestDom();
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(document.createElement("div") as unknown as Element);
    try {
      await act(async () =>
        root.render(<PreviewView threadRef={TEST_THREAD_REF} tabId="tab-1" visible />),
      );
      await act(async () => mocks.toggleAnnotation?.());
      expect(finishUpdate).toBeDefined();
      expect(mocks.pickElement).not.toHaveBeenCalled();
      await act(async () => mocks.toggleAnnotation?.());
      expect(mocks.cancelPickElement).toHaveBeenCalledWith(TEST_RUNTIME_TAB_ID);
      await act(async () => finishUpdate!());
      expect(mocks.pickElement).not.toHaveBeenCalled();
      expect(mocks.addPreviewAnnotation).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("releases the pick button when the chat is left in the middle of a pick", async () => {
    mocks.pickElement.mockImplementation(() => new Promise(() => undefined));
    const document = installTestDom();
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(document.createElement("div") as unknown as Element);
    // A chat that is left stays mounted but hidden, and shows its old state on return.
    const view = (mode: "visible" | "hidden") => (
      <Activity mode={mode}>
        <PreviewView threadRef={TEST_THREAD_REF} tabId="tab-1" visible={mode === "visible"} />
      </Activity>
    );
    try {
      await act(async () => root.render(view("visible")));
      await act(async () => mocks.toggleAnnotation?.());
      expect(mocks.pickPressed).toBe(true);

      await act(async () => root.render(view("hidden")));
      expect(mocks.cancelPickElement).toHaveBeenCalledWith(TEST_RUNTIME_TAB_ID);
      await act(async () => root.render(view("visible")));
      expect(mocks.pickPressed).toBe(false);
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("moves a page that cannot be reached only once on a double click", async () => {
    mocks.unreachable = true;
    const opened: Array<(result: unknown) => void> = [];
    mocks.openSession.mockImplementation(() => new Promise((resolve) => opened.push(resolve)));
    renderToStaticMarkup(<PreviewView threadRef={TEST_THREAD_REF} tabId="tab-1" visible />);

    mocks.moveTab?.();
    mocks.moveTab?.();
    expect(mocks.openSession).toHaveBeenCalledTimes(1);

    // A move that failed can be tried again.
    opened[0]!({ _tag: "Failure", cause: Cause.fail(new Error("no browser")) });
    await vi.waitFor(() => expect(toastManager.add).toHaveBeenCalled());
    mocks.moveTab?.();
    expect(mocks.openSession).toHaveBeenCalledTimes(2);
    vi.mocked(toastManager.add).mockClear();
    await act(async () => opened[1]!({ _tag: "Failure", cause: Cause.interrupt() }));
    expect(toastManager.add).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ type: "warning" }),
    );
    expect(mocks.openBrowser).not.toHaveBeenCalled();
  });

  it("opens another computer's own page at that computer's address in the system browser", () => {
    const show = () =>
      renderToStaticMarkup(<PreviewView threadRef={TEST_THREAD_REF} tabId="tab-1" visible />);

    mocks.serverPage = { url: "http://localhost:5173/app?x=1#top" };
    show();
    mocks.openInBrowser?.();
    expect(mocks.openExternal).toHaveBeenLastCalledWith("http://172.25.85.75:5173/app?x=1#top");

    mocks.serverPage = {
      url: "http://localhost:5173/report.pdf",
      download: { id: "download-1", fileName: "report.pdf" },
    };
    show();
    mocks.openDownload?.();
    expect(mocks.openExternal).toHaveBeenLastCalledWith("http://172.25.85.75:5173/report.pdf");

    mocks.serverPage = { url: "https://example.com/" };
    show();
    mocks.openInBrowser?.();
    expect(mocks.openExternal).toHaveBeenLastCalledWith("https://example.com/");
  });

  it("counts each zoom step of a streamed tab, also those pressed before the first is through", () => {
    mocks.adjust.mockClear();
    mocks.serverPage = { url: "https://example.com/" };
    renderToStaticMarkup(<PreviewView threadRef={TEST_THREAD_REF} tabId="tab-1" visible />);

    mocks.zoomIn?.();
    mocks.zoomIn?.();
    mocks.zoomIn?.();
    expect(mocks.adjust.mock.calls.map(([request]) => request.input.zoomFactor)).toEqual([
      1.1, 1.25, 1.5,
    ]);
  });

  it("keeps the proportions of only the streamed tab they were locked in", async () => {
    mocks.serverPage = { url: "https://example.com/" };
    const document = installTestDom();
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(document.createElement("div") as unknown as Element);
    const show = (tabId: string) =>
      act(async () =>
        root.render(<PreviewView threadRef={TEST_THREAD_REF} tabId={tabId} visible />),
      );
    try {
      await show("tab-1");
      await act(async () => mocks.deviceToolbar?.onAspectRatioChange(2));
      expect(mocks.deviceToolbar?.aspectRatio).toBe(2);
      await show("tab-2");
      expect(mocks.deviceToolbar?.aspectRatio).toBeNull();
      await show("tab-1");
      expect(mocks.deviceToolbar?.aspectRatio).toBe(2);
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("warns when main dropped the crop before handing over the pick", async () => {
    const annotation = {
      id: "annotation-3",
      pageUrl: "https://example.com/dashboard",
      pageTitle: "Dashboard",
      comment: "Tighten this spacing",
      elements: [],
      regions: [],
      strokes: [],
      styleChanges: [],
      screenshot: null,
      createdAt: "2026-07-27T00:00:00.000Z",
    };
    const onSendAnnotation = vi.fn();
    mocks.pickElement.mockResolvedValue({ annotation, submission: "send", screenshotFailed: true });

    renderToStaticMarkup(
      <PreviewView
        threadRef={TEST_THREAD_REF}
        tabId="tab-1"
        visible
        onSendAnnotation={onSendAnnotation}
      />,
    );
    mocks.toggleAnnotation?.();

    await vi.waitFor(() => expect(onSendAnnotation).toHaveBeenCalledWith(annotation, null));
    // A null screenshot alone looks like a comment-only pick; the flag is what
    // separates "no crop requested" from "crop lost to a timeout".
    expect(toastManager.add).toHaveBeenCalledTimes(1);
  });

  it("still sends annotation text when the picked element's crop is malformed", async () => {
    const annotation = {
      id: "annotation-2",
      pageUrl: "https://example.com/dashboard",
      pageTitle: "Dashboard",
      comment: "Tighten this spacing",
      elements: [],
      regions: [],
      strokes: [],
      styleChanges: [],
      screenshot: {
        dataUrl: "data:image/png;base64,%%%",
        width: 10,
        height: 10,
        cropRect: { x: 0, y: 0, width: 10, height: 10 },
      },
      createdAt: "2026-07-27T00:00:00.000Z",
    };
    const onSendAnnotation = vi.fn();
    mocks.pickElement.mockResolvedValue({ annotation, submission: "send" });

    renderToStaticMarkup(
      <PreviewView
        threadRef={TEST_THREAD_REF}
        tabId="tab-1"
        visible
        onSendAnnotation={onSendAnnotation}
      />,
    );
    mocks.toggleAnnotation?.();

    // The forwarded and stored annotation both drop the screenshot, so the
    // prompt does not claim a crop that was never attached.
    const sent = { ...annotation, screenshot: null };
    await vi.waitFor(() => expect(onSendAnnotation).toHaveBeenCalledWith(sent, null));
    expect(mocks.addPreviewAnnotation).toHaveBeenCalledWith(TEST_THREAD_REF, sent);
    expect(mocks.addImage).not.toHaveBeenCalled();
  });

  it("closes the find bar when switching to another tab so returning does not reopen it", async () => {
    const document = installTestDom();
    vi.stubGlobal("CSS", { escape: (value: string) => value });
    const { createRoot } = await import("react-dom/client");
    const host = document.createElement("div");
    const root = createRoot(host as unknown as Element);
    const hasSearch = (node: TestNode): boolean =>
      node.attributes.get("role") === "search" || node.childNodes.some(hasSearch);
    const show = (tabId: string) =>
      act(async () =>
        root.render(<PreviewView threadRef={TEST_THREAD_REF} tabId={tabId} visible />),
      );
    try {
      await show("tab-1");
      await act(async () => {
        window.dispatchEvent(new CustomEvent("t3code:preview-action", { detail: "find" }));
      });
      expect(hasSearch(host)).toBe(true);
      await show("tab-2");
      expect(hasSearch(host)).toBe(false);
      await show("tab-1");
      expect(hasSearch(host)).toBe(false);
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });
});
