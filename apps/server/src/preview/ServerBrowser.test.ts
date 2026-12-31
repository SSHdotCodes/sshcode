import * as NodeEvents from "node:events";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  EnvironmentId,
  PreviewTabId,
  ProviderInstanceId,
  ThreadId,
  type PreviewAutomationSnapshot,
  type PreviewAutomationStatus,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import type { BrowserContext, Page } from "playwright-core";
import { beforeEach, expect, vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Broker from "../mcp/PreviewAutomationBroker.ts";
import * as DesktopChannel from "./DesktopBrowserChannel.ts";
import * as Manager from "./Manager.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ServerBrowserTabs from "./ServerBrowserTabs.ts";
import * as ServerBrowser from "./ServerBrowser.ts";
import * as ServerBrowserPage from "./ServerBrowserPage.ts";
import * as PreviewBrowser from "./PreviewBrowser.ts";
import * as PreviewBrowserHost from "./PreviewBrowserHost.ts";

// Keep the manager, broker, ownership, refs, and viewer paths real; replace Chromium I/O only.
vi.mock("./ServerBrowserContexts.ts", () => ({
  presentAsChrome: async () => {},
  ServerBrowserContexts: class {
    private readonly onClose: ((context: BrowserContext) => void) | undefined;
    constructor(options: { onContextClose?: (context: BrowserContext) => void }) {
      this.onClose = options.onContextClose;
    }
    async contextFor(profileId: string, isolationKey?: string) {
      contextRequests.push({ profileId, isolated: isolationKey !== undefined });
      if (contextFailure) throw contextFailure;
      await contextGate?.promise;
      const context = makeContext(this.onClose);
      contexts.push(context);
      return context as unknown as BrowserContext;
    }
    async refreshProfile() {}
    browserDied(context: unknown) {
      return deadContexts.has(context);
    }
    async scratchPage() {
      const scratch = {
        ...makeContext().page,
        evaluate: vi.fn(async (fn: unknown) => {
          const source = typeof fn === "function" ? fn.toString() : "";
          if (source.includes(".stop()")) {
            return { mimeType: "video/webm", fullAfterMs: null, bytes: 3, count: 1 };
          }
          if (source.includes(".chunk(")) {
            return "AQID";
          }
          return true;
        }),
      };
      return scratch as unknown as Page;
    }
    async connectDesktopPage(endpoint: string) {
      const context = makeContext();
      desktopConnections.push({ endpoint, context });
      return { browser: { close: async () => {} }, page: context.page as unknown as Page };
    }
    async close() {
      for (const context of contexts) await context.close();
    }
  },
}));

/** A frame in its own process. Only its own session reaches the copy it holds. */
function makeFrame() {
  const frame = {
    copy: "",
    detached: false,
    isDetached: () => frame.detached,
    recording: Promise.withResolvers<void>(),
  };
  return frame;
}

function makeSession(frame?: ReturnType<typeof makeFrame>) {
  const events = new NodeEvents.EventEmitter();
  return {
    on: vi.fn((name: string, listener: () => void) => events.on(name, listener)),
    emit: (name: string, payload?: unknown) => events.emit(name, payload),
    detach: vi.fn(async () => {}),
    send: vi.fn(async (method: string, input?: unknown): Promise<Record<string, unknown>> => {
      if (method === "Page.getNavigationHistory") return { currentIndex: 0, entries: [{}] };
      if (method === "Page.getLayoutMetrics") return { cssVisualViewport: { pageX: 0, pageY: 0 } };
      if (method === "Page.captureScreenshot") return { data: "ZnJhbWU=" };
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
      if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
      if (method === "Page.addScriptToEvaluateOnNewDocument") frame?.recording.resolve();
      // A copy or cut key copies keyCopy in the focused frame, or the page's process if none;
      // one that copies nothing leaves the frames as they were.
      if (method === "Input.dispatchKeyEvent" && (input as { commands?: unknown }).commands) {
        if (focusedFrame) focusedFrame.copy = keyCopy || focusedFrame.copy;
        else pageCopy = keyCopy || pageCopy;
      }
      // The clipboard world hands over what the session's frames copied, once.
      if (method === "Runtime.evaluate" && (input as { contextId?: number }).contextId === 7) {
        const value = frame ? frame.copy : pageCopy;
        if (frame) frame.copy = "";
        else pageCopy = "";
        return { result: { value } };
      }
      return { result: { value: "evaluated" } };
    }),
  };
}

function makeContext(onClose?: (context: BrowserContext) => void) {
  const events = new NodeEvents.EventEmitter();
  const sessions: ReturnType<typeof makeSession>[] = [];
  let url = "about:blank";
  let viewport = { width: 1280, height: 800 };
  let closed = false;
  let contextClosed = false;
  const page = {
    on: (name: string, callback: (...args: unknown[]) => void) => events.on(name, callback),
    once: (name: string, callback: (...args: unknown[]) => void) => events.once(name, callback),
    off: (name: string, callback: (...args: unknown[]) => void) => events.off(name, callback),
    emit: (name: string, ...args: unknown[]) => events.emit(name, ...args),
    emitAsync: (name: string, ...args: unknown[]) =>
      Promise.all(events.listeners(name).map((listener) => listener(...args))),
    setDefaultTimeout: vi.fn(),
    setDefaultNavigationTimeout: vi.fn(),
    context: () => context,
    mainFrame: () => page,
    requests: async () => [],
    frames: () => [page],
    url: () => url,
    title: vi.fn(async () => "test page"),
    viewportSize: () => viewport,
    setViewportSize: vi.fn(async (size: typeof viewport) => {
      viewport = size;
    }),
    goto: vi.fn(async (next: string) => {
      url = next;
      events.emit("load");
    }),
    goBack: vi.fn(async () => {}),
    goForward: vi.fn(async () => {}),
    reload: vi.fn(async () => {}),
    emulateMedia: vi.fn(async () => {}),
    waitForLoadState: vi.fn(async () => {}),
    waitForEvent: vi.fn(async () => {}),
    evaluate: vi.fn(async () => ({
      ...viewport,
      pixelRatio: 2,
      url,
      title: "test page",
      loading: false,
      visibleText: "delete",
      interactiveElements: [],
    })),
    ariaSnapshot: vi.fn(async () => '- button "delete" [ref=e1]'),
    // Snapshots read the page's hidden fields; this page has none. Actions stub their own.
    locator: vi.fn((selector: string) => {
      if (selector === "input, textarea")
        return {
          evaluateAll: async (fn: (elements: unknown[], arg: unknown) => unknown, arg?: unknown) =>
            fn([], arg),
        };
      throw new Error("Unexpected locator action");
    }),
    isClosed: () => closed,
    close: vi.fn(async () => {
      if (!closed) {
        closed = true;
        events.emit("close");
      }
    }),
  };
  const context = {
    page,
    sessions,
    newPage: async () => page as unknown as Page,
    grantPermissions: vi.fn(async () => {}),
    newCDPSession: async (target: unknown) => {
      if (target === page) {
        nextPageSetup?.(page);
        nextPageSetup = null;
      }
      const session = makeSession(
        target === page ? undefined : (target as ReturnType<typeof makeFrame>),
      );
      sessions.push(session);
      return session;
    },
    close: vi.fn(async () => {
      if (contextClosed) return;
      contextClosed = true;
      await page.close();
      onClose?.(context as unknown as BrowserContext);
    }),
  };
  return context;
}

const contexts: ReturnType<typeof makeContext>[] = [];
/** The profile and isolation each headless tab asked its context for. */
const contextRequests: Array<{ profileId: string; isolated: boolean }> = [];
let contextGate: PromiseWithResolvers<void> | null = null;
/** Runs once while the next tab connects to its page. */
let nextPageSetup: ((page: ReturnType<typeof makeContext>["page"]) => void) | null = null;
/** Contexts whose Chrome died, which the real one knows a moment after their pages closed. */
const deadContexts = new Set<unknown>();
/** The text the page's frames hold from their latest copy. */
let pageCopy = "";
/** The text the next copy or cut key copies. */
let keyCopy = "";
/** The frame in its own process that has focus; otherwise keys copy in the page's process. */
let focusedFrame: ReturnType<typeof makeFrame> | null = null;
let contextFailure: Error | null = null;
/** Server tabs the fake desktop renders, and the endpoints the server connected to. */
let desktopRendersNext: boolean | "navigate" = false;
/** Pages the fake desktop takes back or returns; the channel's streams emit them. */
const desktopDetaches = new NodeEvents.EventEmitter();
const desktopTabs = new Set<string>();
/** When the server said an agent acts on a desktop tab. */
const desktopActs: Array<string> = [];
const desktopRenders = (tabId: string) => {
  if (desktopRendersNext) {
    const attached = desktopRendersNext;
    desktopRendersNext = false;
    desktopTabs.add(tabId);
    return attached;
  }
  return desktopTabs.has(tabId);
};
const releasedDesktopTabs: Array<string> = [];
/** Addresses the server had the desktop load by itself. */
const desktopLoads: Array<{ tabId: string; url: string }> = [];
const desktopConnections: Array<{ endpoint: string; context: ReturnType<typeof makeContext> }> = [];
const testThread = {
  threadId: ThreadId.make("browser-test-thread"),
  providerSessionId: "agent-a",
  providerInstanceId: ProviderInstanceId.make("codex"),
};
const scope = {
  environmentId: EnvironmentId.make("browser-test-environment"),
  thread: testThread,
  client: undefined,
  requestNamespace: "browser-test",
  capabilities: new Set(["preview"] as const),
  issuedAt: 1,
};
/** The same thread, as another of its agent sessions. */
const asSession = (providerSessionId: string) => ({
  ...scope,
  thread: { ...testThread, providerSessionId },
});
const services = Layer.mergeAll(
  Broker.layer,
  Manager.layer,
  Layer.succeed(ServerEnvironment.ServerEnvironment, {
    getEnvironmentId: Effect.succeed(scope.environmentId),
    getDescriptor: Effect.die("unused descriptor"),
  }),
  Layer.succeed(PreviewBrowser.PreviewBrowser, {
    executable: Effect.die("mock Chromium does not need an executable"),
    installed: Effect.die("mock Chromium does not need an executable"),
  }),
  Layer.succeed(DesktopChannel.DesktopBrowserChannel, {
    // Only tabs a test marks render on the desktop; the rest stay headless.
    available: true,
    awaitAttached: (key) => Effect.sync(() => desktopRenders(key.tabId)),
    detached: Stream.callback<{ threadId: string; tabId: string }>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const onDetach = (key: { threadId: string; tabId: string }) =>
            Queue.offerUnsafe(queue, key);
          desktopDetaches.on("detach", onDetach);
          return onDetach;
        }),
        (onDetach) => Effect.sync(() => desktopDetaches.off("detach", onDetach)),
      ),
    ),
    attached: Stream.callback<{ threadId: string; tabId: string }>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const onAttach = (key: { threadId: string; tabId: string }) =>
            Queue.offerUnsafe(queue, key);
          desktopDetaches.on("attach", onAttach);
          return onAttach;
        }),
        (onAttach) => Effect.sync(() => desktopDetaches.off("attach", onAttach)),
      ),
    ),
    isAttached: (key) => Effect.sync(() => desktopRenders(key.tabId)),
    endpoint: (key) =>
      Effect.acquireRelease(Effect.succeed(`ws://desktop/${key.tabId}`), () =>
        Effect.sync(() => releasedDesktopTabs.push(key.tabId)),
      ),
    load: (key, url) => Effect.sync(() => void desktopLoads.push({ tabId: key.tabId, url })),
    pointer: () => Effect.void,
    acting: (key, phase) => Effect.sync(() => void desktopActs.push(`${phase} ${key.tabId}`)),
  }),
);
const dependencies = services.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-server-browser-" })),
  Layer.provideMerge(NodeServices.layer),
);
const layer = ServerBrowser.layer.pipe(Layer.provideMerge(dependencies));
const ready = Effect.gen(function* () {
  const browser = yield* ServerBrowser.ServerBrowser;
  const broker = yield* Broker.PreviewAutomationBroker;
  yield* Effect.yieldNow;
  const opened = yield* broker.invoke<PreviewAutomationStatus>({
    scope,
    operation: "open",
    input: { reuseExistingTab: false, show: false },
  });
  const tabId = PreviewTabId.make(opened.tabId!);
  return { browser, broker, tabId };
});
/** Fills a viewer's output the way a viewer that stopped reading leaves it. */
const stallViewer = (
  viewer: ServerBrowser.ServerBrowserViewer,
  item: ServerBrowser.ServerBrowserViewerOutput,
) => {
  // The service hands out the read side of a queue it also writes to.
  const output = viewer.output as unknown as Queue.Queue<ServerBrowser.ServerBrowserViewerOutput>;
  while (Queue.offerUnsafe(output, item));
};
const viewerInput = (tabId: string, canOperate: boolean) => ({
  threadId: scope.thread.threadId,
  tabId,
  canOperate,
  maxWidth: 1280,
  maxHeight: 800,
  quality: 70,
});

beforeEach(() => {
  contexts.length = 0;
  contextRequests.length = 0;
  contextGate = null;
  nextPageSetup = null;
  contextFailure = null;
  deadContexts.clear();
  pageCopy = "";
  keyCopy = "";
  focusedFrame = null;
  desktopTabs.clear();
  desktopLoads.length = 0;
  desktopActs.length = 0;
  desktopRendersNext = false;
  releasedDesktopTabs.length = 0;
  desktopConnections.length = 0;
});

it.live(
  "evaluates once after a committed page finishes parsing even if images are still loading",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { broker, tabId } = yield* ready;
        const { page, sessions } = contexts[0]!;
        page.goto.mockImplementationOnce(async (url) => {
          page.emit("request", {
            isNavigationRequest: () => true,
            frame: () => page,
            url: () => url,
          });
        });
        yield* broker.invoke({
          scope,
          tabId,
          operation: "navigate",
          input: { url: "https://store.test/order", readiness: "none" },
        });
        let parsed = false;
        let runs = 0;
        page.waitForLoadState.mockImplementationOnce(async (...args: unknown[]) => {
          parsed = args[0] === "domcontentloaded";
        });
        const expression = "document.querySelector('button').click()";
        for (const session of sessions) {
          const send = session.send.getMockImplementation()!;
          session.send.mockImplementation(async (method, input) => {
            if (
              method === "Runtime.evaluate" &&
              (input as { expression?: string }).expression === expression
            ) {
              runs++;
              return { result: { value: parsed ? "submitted" : "missing button" } };
            }
            return send(method, input);
          });
        }
        const value = yield* broker.invoke({
          scope,
          tabId,
          operation: "evaluate",
          input: { expression },
        });
        expect(value).toBe("submitted");
        expect(runs).toBe(1);
      }),
    ).pipe(Effect.provide(layer)),
);

it.live("readiness none responds immediately but takeover input waits for navigation commit", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, broker, tabId } = yield* ready;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      const committed = Promise.withResolvers<void>();
      const events: string[] = [];
      contexts[0]!.page.goto.mockImplementationOnce(async () => {
        await committed.promise;
        events.push("navigation committed");
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => committed.resolve()));
      const response = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "navigate",
        input: { url: "http://localhost:5173/next", readiness: "none" },
      });
      expect(response.available).toBe(true);
      expect(events).toEqual([]);
      yield* Queue.clear(viewer.output);
      const takeover = yield* viewer.input({ type: "takeControl" }).pipe(Effect.forkScoped);
      let control = yield* Queue.take(viewer.output);
      while (control._tag !== "control" || control.controller !== "you") {
        control = yield* Queue.take(viewer.output);
      }
      const cdp = contexts[0]!.sessions.at(-1)!;
      const send = cdp.send.getMockImplementation()!;
      cdp.send.mockImplementation(async (operation, input) => {
        if (operation === "Input.insertText") events.push("human typed");
        return send(operation, input);
      });
      const typing = yield* viewer.input({ type: "text", text: "hello" }).pipe(Effect.forkScoped);
      yield* broker.invoke({ scope, tabId, operation: "status", input: {} });
      expect(events).toEqual([]);
      committed.resolve();
      yield* Fiber.join(takeover);
      yield* Fiber.join(typing);
      expect(events).toEqual(["navigation committed", "human typed"]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live.each([
  { method: "goto" as const, message: { type: "navigate", url: "http://localhost:5173/next" } },
  { method: "goBack" as const, message: { type: "history", delta: -1 } },
  { method: "goForward" as const, message: { type: "history", delta: 1 } },
  { method: "reload" as const, message: { type: "reload" } },
])("release waits for viewer $method to commit before agent actions", ({ method, message }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, broker, tabId } = yield* ready;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      yield* Queue.clear(viewer.output);
      const started = Promise.withResolvers<void>();
      const committed = Promise.withResolvers<void>();
      const events: string[] = [];
      if (method === "goBack") {
        for (const cdp of contexts[0]!.sessions) {
          const send = cdp.send.getMockImplementation()!;
          cdp.send.mockImplementation(async (operation, input) =>
            operation === "Page.getNavigationHistory"
              ? {
                  currentIndex: 1,
                  entries: [
                    { url: "http://localhost:5173/start" },
                    { url: "http://localhost:5173/next" },
                  ],
                }
              : send(operation, input),
          );
        }
      }
      contexts[0]!.page[method].mockImplementationOnce(async () => {
        started.resolve();
        await committed.promise;
        events.push("navigation committed");
      });
      const navigate = yield* viewer.input(message).pipe(Effect.forkScoped);
      yield* Effect.addFinalizer(() => Effect.sync(() => committed.resolve()));
      yield* Effect.promise(() => started.promise);
      const releasing = yield* viewer.input({ type: "releaseControl" }).pipe(Effect.forkScoped);
      let control = yield* Queue.take(viewer.output);
      while (control._tag !== "control" || control.controller !== "agent") {
        control = yield* Queue.take(viewer.output);
      }
      const cdp = contexts[0]!.sessions[0]!;
      const send = cdp.send.getMockImplementation()!;
      cdp.send.mockImplementation(async (operation, input) => {
        if (operation === "Runtime.evaluate") events.push("agent acted");
        return send(operation, input);
      });
      const resumed = yield* broker
        .invoke({
          scope,
          tabId,
          operation: "evaluate",
          input: { expression: "resumed()" },
        })
        .pipe(Effect.forkScoped);
      yield* broker.invoke({ scope, tabId, operation: "status", input: {} });
      expect(events).toEqual([]);
      committed.resolve();
      yield* Fiber.join(navigate);
      yield* Fiber.join(releasing);
      yield* Fiber.join(resumed);
      expect(events).toEqual(["navigation committed", "agent acted"]);
      const calls = contexts[0]!.page[method].mock.calls;
      expect(calls[0]?.at(-1)).toMatchObject({ waitUntil: "commit", timeout: 15_000 });
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a screenshot the page never sends fails and leaves the tab usable", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      // A guest that is not being painted never answers a screenshot.
      const cdp = contexts[0]!.sessions[0]!;
      const send = cdp.send.getMockImplementation()!;
      cdp.send.mockImplementation((method, input) =>
        method === "Page.captureScreenshot" ? new Promise<never>(() => {}) : send(method, input),
      );
      const failed = yield* broker
        .invoke<void>({
          scope,
          tabId,
          operation: "snapshot",
          input: { captureScreenshot: true },
          timeoutMs: 200,
        })
        .pipe(Effect.flip);
      expect(failed._tag).toBe("PreviewAutomationExecutionError");
      expect(failed.message).toContain("no frame");
      // The same tab still answers, image-free snapshots included.
      expect(
        yield* broker.invoke({ scope, tabId, operation: "evaluate", input: { expression: "1" } }),
      ).toBe("evaluated");
      expect(
        yield* broker.invoke({
          scope,
          tabId,
          operation: "snapshot",
          input: { captureScreenshot: false, mode: "compact" },
        }),
      ).toMatchObject({ title: expect.any(String) });
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("an agent action that never settles frees the tab at its timeout", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      contexts[0]!.page.goto.mockImplementationOnce(() => new Promise<never>(() => {}));
      const stuck = yield* broker
        .invoke<void>({
          scope,
          tabId,
          operation: "navigate",
          input: { url: "https://example.com/stuck" },
          timeoutMs: 200,
        })
        .pipe(Effect.flip);
      expect(stuck._tag).toBe("PreviewAutomationTimeoutError");
      expect(
        yield* broker.invoke({ scope, tabId, operation: "evaluate", input: { expression: "1" } }),
      ).toBe("evaluated");
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("enforces provider ownership and explicit targets when a session has multiple tabs", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const foreign = yield* broker
        .invoke<void>({
          scope: asSession("agent-b"),
          tabId,
          operation: "navigate",
          input: { url: "http://localhost:5173/foreign" },
        })
        .pipe(Effect.flip);
      expect(foreign).toMatchObject({
        _tag: "PreviewAutomationControlInterruptedError",
        reason: "agentMismatch",
      });
      expect(contexts[0]!.page.goto).not.toHaveBeenCalledWith(
        "http://localhost:5173/foreign",
        expect.anything(),
      );
      // Another session may still read the tab, but not run page script in it.
      yield* broker.invoke<PreviewAutomationSnapshot>({
        scope: asSession("agent-b"),
        tabId,
        operation: "snapshot",
        input: {},
      });
      const foreignEvaluate = yield* broker
        .invoke<void>({
          scope: asSession("agent-b"),
          tabId,
          operation: "evaluate",
          input: { expression: "read()" },
        })
        .pipe(Effect.flip);
      expect(foreignEvaluate).toMatchObject({
        _tag: "PreviewAutomationControlInterruptedError",
        reason: "agentMismatch",
      });
      yield* broker.invoke({
        scope,
        operation: "open",
        input: { reuseExistingTab: false, show: false },
      });
      const ambiguous = yield* broker
        .invoke<void>({ scope, operation: "evaluate", input: { expression: "ambiguous()" } })
        .pipe(Effect.flip);
      expect(ambiguous).toMatchObject({
        _tag: "PreviewAutomationControlInterruptedError",
        reason: "tabRequired",
      });
      expect(ambiguous.message).not.toContain("preview_status tabs");
      expect(String(ambiguous.cause)).not.toContain("preview_status tabs");
      const ambiguousStop = yield* broker
        .invoke<void>({ scope, operation: "recordingStop", input: {} })
        .pipe(Effect.flip);
      expect(ambiguousStop).toMatchObject({
        _tag: "PreviewAutomationControlInterruptedError",
        reason: "tabRequired",
      });
      expect(ambiguousStop.message).not.toContain("preview_status tabs");
      expect(String(ambiguousStop.cause)).not.toContain("preview_status tabs");
      const explicitStop = yield* broker
        .invoke<void>({ scope, tabId, operation: "recordingStop", input: {} })
        .pipe(Effect.flip);
      expect(explicitStop).toMatchObject({
        _tag: "PreviewAutomationExecutionError",
        cause: { _tag: "PreviewAutomationRecordingNotActiveError" },
      });
      const result = yield* broker.invoke({
        scope,
        tabId,
        operation: "evaluate",
        input: { expression: "owned()" },
      });
      expect(result).toBe("evaluated");
      expect(contexts).toHaveLength(2);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("streams to a read-only viewer without allowing takeover, input, or viewport changes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, false));
      const page = contexts[0]!.page;
      page.setViewportSize.mockClear();
      const session = contexts[0]!.sessions.at(-1)!;
      session.send.mockClear();
      for (const message of [
        { type: "takeControl" },
        { type: "key", action: "down", key: "a", text: "a" },
        { type: "resize", width: 390, height: 844 },
        { type: "viewport", setting: { _tag: "freeform", width: 390, height: 844 } },
      ])
        yield* viewer.input(message);
      expect(page.setViewportSize).not.toHaveBeenCalled();
      expect(session.send.mock.calls.some(([method]) => method.startsWith("Input."))).toBe(false);
      const outputs = yield* Queue.takeAll(viewer.output);
      expect(outputs).toContainEqual(
        expect.objectContaining({ _tag: "frame", data: Buffer.from("frame") }),
      );
      expect(outputs).toContainEqual(expect.objectContaining({ _tag: "viewport" }));
      expect(outputs).toContainEqual(
        expect.objectContaining({ _tag: "control", canOperate: false, controller: "agent" }),
      );
      const operator = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* operator.input({ type: "takeControl" });
      yield* operator.input({ type: "text", text: "typed" });
      yield* operator.input({ type: "resize", width: 390, height: 844 });
      expect(contexts[0]!.sessions.at(-1)!.send).toHaveBeenCalledWith("Input.insertText", {
        text: "typed",
      });
      expect(page.setViewportSize).toHaveBeenCalledWith({ width: 390, height: 844 });
      yield* operator.input({ type: "releaseControl" });
    }),
  ).pipe(Effect.provide(layer)),
);

it.live.each(["release", "disconnect", "release beside a dialog"] as const)(
  "gives an agent's page its own size back after a phone had control (%s)",
  (leave) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { browser, broker, tabId } = yield* ready;
        const page = contexts[0]!.page;
        const before = page.viewportSize();
        const phoneScope = yield* Scope.fork(yield* Effect.scope);
        const phone = yield* browser
          .attachViewer(viewerInput(tabId, true))
          .pipe(Scope.provide(phoneScope));
        yield* phone.input({ type: "takeControl" });
        yield* phone.input({ type: "resize", width: 390, height: 844 });
        expect(page.viewportSize()).toEqual({ width: 390, height: 844 });

        if (leave === "disconnect") yield* Scope.close(phoneScope, Exit.void);
        else {
          if (leave !== "release") {
            // Chrome applies a size at once, but answers only when the dialog is gone.
            const resize = page.setViewportSize.getMockImplementation()!;
            page.setViewportSize.mockImplementationOnce(async (size) => {
              await resize(size);
              await new Promise(() => {});
            });
          }
          yield* phone.input({ type: "releaseControl" });
        }
        expect(page.viewportSize()).toEqual(before);
        yield* broker.invoke({ scope, tabId, operation: "evaluate", input: { expression: "1" } });
      }),
    ).pipe(Effect.provide(layer)),
);

it.live("applies any client's viewport, appearance, and zoom to a headless tab", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { tabId } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      const page = contexts[0]!.page;
      const session = contexts[0]!.sessions[0]!;
      const target = { threadId: scope.thread.threadId, tabId };
      // The agent owns this tab, and the client sends no takeover first.
      yield* manager.resize({ ...target, viewport: { _tag: "freeform", width: 390, height: 844 } });
      yield* manager.adjust({ ...target, colorScheme: "dark", zoomFactor: 1.25 });
      // Settings apply in order, so the reload landing means the earlier ones did too.
      const reloaded = Promise.withResolvers<void>();
      const send = session.send.getMockImplementation()!;
      session.send.mockImplementation(async (method, input) => {
        if (method === "Page.reload") reloaded.resolve();
        return send(method, input);
      });
      yield* manager.adjust({ ...target, hardReload: true });
      yield* Effect.promise(() => reloaded.promise);
      expect(session.send).toHaveBeenCalledWith("Page.reload", { ignoreCache: true });
      expect(page.setViewportSize).toHaveBeenCalledWith({ width: 390, height: 844 });
      expect(page.emulateMedia).toHaveBeenCalledWith({ colorScheme: "dark" });
      // Zoom lays the page out in fewer CSS pixels and draws each one larger.
      expect(session.send).toHaveBeenCalledWith("Emulation.setDeviceMetricsOverride", {
        width: 312,
        height: 675,
        deviceScaleFactor: 2.5,
        mobile: false,
      });
    }),
  ).pipe(Effect.provide(layer)),
);

it.live(
  "takeover waits for the running agent and revokes snapshot refs before returning control",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { browser, broker, tabId } = yield* ready;
        const snapshot = yield* broker.invoke<PreviewAutomationSnapshot>({
          scope,
          tabId,
          operation: "snapshot",
          input: {},
        });
        const ref = /\[ref=([^\]]+)\]/.exec(String(snapshot.accessibilityTree))![1]!;
        const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
        const started = Promise.withResolvers<void>();
        const finish = Promise.withResolvers<Record<string, unknown>>();
        const session = contexts[0]!.sessions[0]!;
        session.send.mockImplementationOnce(async () => {
          started.resolve();
          return finish.promise;
        });
        const running = yield* broker
          .invoke({ scope, tabId, operation: "evaluate", input: { expression: "pending()" } })
          .pipe(Effect.forkScoped);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => finish.resolve({ result: { value: "finished" } })),
        );
        yield* Effect.promise(() => started.promise);
        const takeover = yield* viewer.input({ type: "takeControl" }).pipe(Effect.forkScoped);
        let control = yield* Queue.take(viewer.output);
        while (control._tag !== "control" || control.controller !== "you") {
          control = yield* Queue.take(viewer.output);
        }
        const rejected = yield* broker
          .invoke<void>({ scope, tabId, operation: "evaluate", input: { expression: "racing()" } })
          .pipe(Effect.flip);
        expect(rejected).toMatchObject({
          _tag: "PreviewAutomationControlInterruptedError",
          reason: "humanControl",
        });
        finish.resolve({ result: { value: "finished" } });
        expect(yield* Fiber.join(running)).toBe("finished");
        yield* Fiber.join(takeover);
        yield* viewer.input({ type: "releaseControl" });
        const stale = yield* broker
          .invoke<void>({ scope, tabId, operation: "click", input: { locator: `aria-ref=${ref}` } })
          .pipe(Effect.flip);
        expect(stale._tag).toBe("PreviewAutomationInvalidSelectorError");
        expect(contexts[0]!.page.locator).not.toHaveBeenCalledWith(
          expect.stringMatching(/^aria-ref=/),
        );
        expect(
          yield* broker.invoke({
            scope,
            tabId,
            operation: "evaluate",
            input: { expression: "resumed()" },
          }),
        ).toBe("evaluated");
      }),
    ).pipe(Effect.provide(layer)),
);

it.live("a zoomed tab stays zoomed when the panel around it is resized", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      const { page, sessions } = contexts[0]!;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      // The page lays out in the size that was set last, as Chrome does.
      let layout = 0;
      const setViewportSize = page.setViewportSize.getMockImplementation()!;
      page.setViewportSize.mockImplementation(async (size) => {
        layout = size.width;
        await setViewportSize(size);
      });
      const send = sessions[0]!.send.getMockImplementation()!;
      const zoomed = Promise.withResolvers<void>();
      sessions[0]!.send.mockImplementation(async (method, input) => {
        if (method === "Emulation.setDeviceMetricsOverride") {
          layout = (input as { width: number }).width;
          zoomed.resolve();
        }
        return send(method, input);
      });
      yield* manager.adjust({ threadId: scope.thread.threadId, tabId, zoomFactor: 1.25 });
      yield* Effect.promise(() => zoomed.promise);
      yield* viewer.input({ type: "resize", width: 1000, height: 800 });
      expect(layout).toBe(800);
      const shown = (yield* Queue.takeAll(viewer.output)).findLast(
        (output) => output._tag === "viewport",
      );
      // Clicks are placed by this size, so it has to be the page's own.
      expect(shown).toMatchObject({ width: layout });
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a viewer's first Escape exits fullscreen and the second reaches the page", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      const context = contexts[0]!;
      context.page.evaluate
        .mockResolvedValueOnce(true as never)
        .mockResolvedValueOnce(false as never);
      const escape = Effect.gen(function* () {
        for (const action of ["down", "up"])
          yield* viewer.input({ type: "key", key: "Escape", code: "Escape", keyCode: 27, action });
      });
      const keys = () =>
        context.sessions
          .flatMap((session) => session.send.mock.calls)
          .filter(([method]) => method === "Input.dispatchKeyEvent")
          .map(([, input]) => (input as { type: string }).type);
      yield* escape;
      expect(keys()).toEqual([]);
      yield* escape;
      expect(keys()).toEqual(["rawKeyDown", "keyUp"]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a Mac's keys for words and lines work in a page's text field", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      const [option, control, command, shift] = [1, 2, 4, 8];
      for (const [key, modifiers] of [
        ["ArrowLeft", option],
        ["ArrowRight", option | shift],
        ["Backspace", option],
        ["ArrowLeft", command],
        ["ArrowDown", command | shift],
        ["Backspace", command],
        ["ArrowLeft", 0],
        ["ArrowLeft", control],
        ["ArrowLeft", option | command],
      ] as const)
        yield* viewer.input({ type: "key", action: "down", key, code: key, modifiers });
      const commands = contexts[0]!.sessions
        .flatMap((session) => session.send.mock.calls)
        .filter(([method]) => method === "Input.dispatchKeyEvent")
        .map(([, input]) => (input as { commands?: ReadonlyArray<string> }).commands?.join());
      expect(commands).toEqual([
        "moveWordLeft",
        "moveWordRightAndModifySelection",
        "deleteWordBackward",
        "moveToLeftEndOfLine",
        "moveToEndOfDocumentAndModifySelection",
        "deleteToBeginningOfLine",
        undefined,
        undefined,
        undefined,
      ]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live(
  "a person's press is announced to the page first, so its lists open where clicks arrive",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { browser, tabId } = yield* ready;
        const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
        yield* viewer.input({ type: "takeControl" });
        const sent: Array<unknown> = [];
        for (const session of contexts[0]!.sessions) {
          const send = session.send.getMockImplementation()!;
          session.send.mockImplementation(async (method, input) => {
            const { expression, type } = (input ?? {}) as { expression?: string; type?: string };
            if (expression?.includes("personPresses")) sent.push("announced");
            if (method === "Input.dispatchMouseEvent") sent.push(type);
            return send(method, input);
          });
        }
        const at = { type: "mouse", button: "left", x: 10, y: 10 };
        yield* viewer.input({ ...at, action: "move" });
        yield* viewer.input({ ...at, action: "down" });
        yield* viewer.input({ ...at, action: "up" });
        expect(sent).toEqual(["mouseMoved", "announced", "mousePressed", "mouseReleased"]);
      }),
    ).pipe(Effect.provide(layer)),
);

it.live("a part of the page that answers nothing does not hold back a person's click", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      const pressed = Promise.withResolvers<void>();
      for (const session of contexts[0]!.sessions) {
        const send = session.send.getMockImplementation()!;
        session.send.mockImplementation(async (method, input) => {
          const { expression, type } = (input ?? {}) as { expression?: string; type?: string };
          // Such as an advertisement in an endless loop.
          if (expression?.includes("personPresses")) return new Promise<never>(() => {});
          if (type === "mousePressed") pressed.resolve();
          return send(method, input);
        });
      }
      yield* viewer
        .input({ type: "mouse", action: "down", button: "left", x: 10, y: 10 })
        .pipe(Effect.forkChild);
      yield* Effect.promise(() => pressed.promise);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a page hears which key was let go of", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      const enter = { type: "key", key: "Enter", code: "Enter", keyCode: 13 };
      yield* viewer.input({ ...enter, action: "down", text: "\r" });
      yield* viewer.input({ ...enter, action: "up" });
      // Still held when control ends, so the server lets go of it.
      yield* viewer.input({ ...enter, action: "down", text: "\r" });
      yield* viewer.input({ type: "releaseControl" });
      const codes = contexts[0]!.sessions
        .flatMap((session) => session.send.mock.calls)
        .filter(([method]) => method === "Input.dispatchKeyEvent")
        .map(([, input]) => input as { type: string; windowsVirtualKeyCode?: number })
        .map(({ type, windowsVirtualKeyCode }) => [type, windowsVirtualKeyCode]);
      expect(codes).toEqual([
        ["keyDown", 13],
        ["keyUp", 13],
        ["keyDown", 13],
        ["keyUp", 13],
      ]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a page can tell a held key from one pressed again and again", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      const space = { type: "key", action: "down", key: " ", code: "Space", text: " " };
      yield* viewer.input(space);
      yield* viewer.input({ ...space, repeat: true });
      const repeats = contexts[0]!.sessions
        .flatMap((session) => session.send.mock.calls)
        .filter(([method]) => method === "Input.dispatchKeyEvent")
        .map(([, input]) => (input as { autoRepeat?: boolean }).autoRepeat ?? false);
      expect(repeats).toEqual([false, true]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a long paste reaches the page whole", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      const text = `${"a".repeat(9_999)}🚀${"b".repeat(250_000)}`;
      yield* viewer.input({ type: "text", text });
      const inserted = contexts[0]!.sessions
        .flatMap((session) => session.send.mock.calls)
        .filter(([method]) => method === "Input.insertText")
        .map(([, input]) => (input as { text: string }).text);
      expect(inserted.join("")).toBe(text);
      expect(inserted.every((piece) => piece.isWellFormed())).toBe(true);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a tab gets the title its page sets a moment after its address", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { tabId } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      const { page } = contexts[0]!;
      const events = yield* manager.subscribeEvents;
      page.title.mockResolvedValueOnce("Home").mockResolvedValue("Inbox");
      yield* Effect.promise(() => page.goto("https://app.test/inbox"));
      const titles: Array<string> = [];
      while (titles.at(-1) !== "Inbox") {
        const event = yield* PubSub.take(events);
        if (event.type === "navigated" && event.tabId === tabId)
          if (event.snapshot.navStatus._tag === "Success")
            titles.push(event.snapshot.navStatus.title);
      }
      expect(titles).toEqual(["Home", "Inbox"]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a tab shows the address and title of a page that never finishes loading", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { tabId } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      const { page } = contexts[0]!;
      const events = yield* manager.subscribeEvents;
      page.emit("request", {
        url: () => "https://camera.test/",
        isNavigationRequest: () => true,
        frame: () => page,
      });
      // Its picture never ends, so no load event comes; a click then leads on inside the page.
      page.url = () => "https://camera.test/garden";
      page.title.mockResolvedValue("Garden");
      page.emit("framenavigated", page);
      const shown = yield* Stream.fromSubscription(events).pipe(
        Stream.filterMap((event) =>
          event.type === "navigated" &&
          event.tabId === tabId &&
          event.snapshot.navStatus._tag !== "Idle" &&
          event.snapshot.navStatus.title !== ""
            ? Result.succeed(event.snapshot.navStatus)
            : Result.failVoid,
        ),
        Stream.runHead,
        Effect.timeoutOption("3 seconds"),
        Effect.map(Option.flatten),
      );
      expect(shown).toEqual(
        Option.some({ _tag: "Loading", url: "https://camera.test/garden", title: "Garden" }),
      );
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("reports a pending dialog without evaluating the page and resolves it explicitly", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const page = contexts[0]!.page;
      yield* broker.invoke({
        scope,
        tabId,
        operation: "navigate",
        input: { url: "http://localhost:5173" },
      });
      const started = Promise.withResolvers<void>();
      const resolvedEvaluation = Promise.withResolvers<Record<string, unknown>>();
      const session = contexts[0]!.sessions[0]!;
      const send = session.send.getMockImplementation()!;
      session.send.mockImplementation(async (method, input) => {
        if (method !== "Runtime.evaluate") return send(method, input);
        started.resolve();
        return resolvedEvaluation.promise;
      });
      const blockedAction = yield* broker
        .invoke({
          scope,
          tabId,
          operation: "evaluate",
          input: { expression: 'confirm("Delete row?")' },
        })
        .pipe(Effect.forkScoped);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => resolvedEvaluation.resolve({ result: { value: true } })),
      );
      yield* Effect.promise(() => started.promise);
      const dialog = {
        type: () => "confirm",
        message: () => "Delete row?",
        defaultValue: () => "",
        accept: vi.fn(async () => {
          resolvedEvaluation.resolve({ result: { value: true } });
        }),
        dismiss: vi.fn(async () => {}),
      };
      page.emit("dialog", dialog);
      page.title.mockClear();
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });
      expect(status.dialog).toMatchObject({ type: "confirm", message: "Delete row?" });
      expect(page.title).not.toHaveBeenCalled();
      expect(dialog.dismiss).not.toHaveBeenCalled();
      const reuse = yield* broker
        .invoke<void>({
          scope,
          tabId,
          operation: "open",
          input: { url: "http://localhost:5173/other" },
        })
        .pipe(Effect.flip);
      expect(reuse).toMatchObject({
        _tag: "PreviewAutomationControlInterruptedError",
        reason: "dialogPending",
      });
      expect(page.goto).toHaveBeenCalledTimes(1);
      yield* broker.invoke({ scope, tabId, operation: "dialog", input: { accept: true } });
      expect(yield* Fiber.join(blockedAction)).toBe(true);
      expect(dialog.accept).toHaveBeenCalledTimes(1);
      const resolved = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });
      expect(resolved.dialog).toBeNull();
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a dialog that closes without the agent's answer does not hold its tab", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const { page, sessions } = contexts[0]!;
      const run = <A>(operation: "status" | "evaluate" | "dialog", input: object = {}) =>
        broker.invoke<A>({ scope, tabId, operation, input });
      const makeDialog = () => ({
        type: () => "alert",
        message: () => "Saved",
        defaultValue: () => "",
        accept: vi.fn(async () => {
          throw new Error("No dialog is showing");
        }),
        dismiss: vi.fn(async () => {}),
      });
      // The tab went to another page, or someone answered it on the Mac.
      const left = makeDialog();
      page.emit("dialog", left);
      sessions[0]!.emit("Page.javascriptDialogClosed");
      expect((yield* run<PreviewAutomationStatus>("status")).dialog).toBeNull();
      expect(left.dismiss).toHaveBeenCalledOnce();
      expect(yield* run("evaluate", { expression: "1" })).toBe("evaluated");
      // An answer the browser refuses cannot be given again.
      page.emit("dialog", makeDialog());
      yield* run<void>("dialog", { accept: true }).pipe(Effect.flip);
      expect(yield* run("evaluate", { expression: "1" })).toBe("evaluated");
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("the owner can close a tab while an agent action waits on its dialog", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const page = contexts[0]!.page;
      const started = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<Record<string, unknown>>();
      contexts[0]!.sessions[0]!.send.mockImplementationOnce(async () => {
        started.resolve();
        return finish.promise;
      });
      page.on("close", () => finish.resolve({ result: { value: "closed" } }));
      const running = yield* broker
        .invoke({
          scope,
          tabId,
          operation: "evaluate",
          input: { expression: 'confirm("Delete?")' },
        })
        .pipe(Effect.forkScoped);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => finish.resolve({ result: { value: "cleanup" } })),
      );
      yield* Effect.promise(() => started.promise);
      page.emit("dialog", {
        type: () => "confirm",
        message: () => "Delete?",
        defaultValue: () => "",
        accept: vi.fn(),
        dismiss: vi.fn(),
      });
      const foreign = yield* broker
        .invoke<void>({
          scope: asSession("agent-b"),
          tabId,
          operation: "close",
          input: {},
        })
        .pipe(Effect.flip);
      expect(foreign).toMatchObject({
        _tag: "PreviewAutomationControlInterruptedError",
        reason: "agentMismatch",
      });
      expect(page.close).not.toHaveBeenCalled();
      yield* broker.invoke({ scope, tabId, operation: "close", input: {} });
      expect(yield* Fiber.join(running)).toBe("closed");
      expect(page.close).toHaveBeenCalled();
      const manager = yield* Manager.PreviewManager;
      expect((yield* manager.list({ threadId: scope.thread.threadId })).sessions).toHaveLength(0);
      const afterClose = yield* broker
        .invoke<void>({ scope, tabId, operation: "evaluate", input: { expression: "late()" } })
        .pipe(Effect.flip);
      expect(afterClose._tag).toBe("PreviewAutomationTabNotFoundError");
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a popup becomes the agent's own tab and keeps its opener page", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const opener = contexts[0]!.page;
      const popup = makeContext();
      opener.emit("popup", popup.page);
      const manager = yield* Manager.PreviewManager;
      let sessions = (yield* manager.list({ threadId: scope.thread.threadId })).sessions;
      while (sessions.length < 2) {
        yield* Effect.sleep("5 millis");
        sessions = (yield* manager.list({ threadId: scope.thread.threadId })).sessions;
      }
      const popupTab = sessions.find((session) => session.tabId !== tabId)!;
      const opened = sessions.find((session) => session.tabId === tabId)!;
      expect(popupTab).toMatchObject({ automationOwner: opened.automationOwner, reveal: false });
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });
      expect(status.tabs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ tabId }),
          expect.objectContaining({ tabId: popupTab.tabId, openerTabId: tabId }),
        ]),
      );
      expect(opener.goto).not.toHaveBeenCalled();
      expect(opener.close).not.toHaveBeenCalled();
      // The page the popup script holds is the tab, so closing it ends the tab.
      yield* Effect.promise(() => popup.page.close());
      while ((yield* manager.list({ threadId: scope.thread.threadId })).sessions.length > 1) {
        yield* Effect.sleep("5 millis");
      }
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a tab opened to a file the browser cannot show reports the file to download", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const browser = yield* ServerBrowser.ServerBrowser;
      const manager = yield* Manager.PreviewManager;
      const events = yield* manager.subscribeEvents;
      yield* Effect.yieldNow;
      const opened = yield* manager.open({ threadId: scope.thread.threadId, runtime: "server" });
      const viewer = yield* browser.attachViewer(viewerInput(opened.tabId, true));
      const page = contexts[0]!.page;
      const pdf = "https://example.com/paper.pdf";
      const request = { url: () => pdf, method: () => "GET", isNavigationRequest: () => true };
      // What Chromium reports when a navigation turns into a download.
      page.emit("requestfailed", {
        ...request,
        frame: () => page,
        failure: () => ({ errorText: "net::ERR_ABORTED" }),
      });
      // Stands in for Chromium, which writes the file itself.
      const saved = yield* Queue.unbounded<string>();
      const written = Promise.withResolvers<void>();
      page.emit("download", {
        failure: async () => null,
        saveAs: (path: string) => {
          Queue.offerUnsafe(saved, path);
          return written.promise;
        },
        suggestedFilename: () => "paper.pdf",
        url: () => pdf,
        delete: async () => {},
      });
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(yield* Queue.take(saved), "%PDF");
      written.resolve();
      let status = yield* PubSub.take(events);
      while (status.type !== "failed") status = yield* PubSub.take(events);
      expect(status).toMatchObject({ url: pdf, download: { fileName: "paper.pdf" } });
      // The tab shows the file, so no separate download toast is offered.
      expect((yield* Queue.clear(viewer.output)).some((item) => item._tag === "download")).toBe(
        false,
      );
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a file a blank tab opened is offered to download if the tab moves on while it saves", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const browser = yield* ServerBrowser.ServerBrowser;
      const manager = yield* Manager.PreviewManager;
      yield* Effect.yieldNow;
      const opened = yield* manager.open({ threadId: scope.thread.threadId, runtime: "server" });
      const viewer = yield* browser.attachViewer(viewerInput(opened.tabId, true));
      yield* viewer.input({ type: "takeControl" });
      const page = contexts[0]!.page;
      const pdf = "https://example.com/paper.pdf";
      const navigation = {
        url: () => pdf,
        method: () => "GET",
        isNavigationRequest: () => true,
        frame: () => page,
        failure: () => ({ errorText: "net::ERR_ABORTED" }),
      };
      page.emit("request", navigation);
      page.emit("requestfailed", navigation);
      const saved = yield* Queue.unbounded<string>();
      const written = Promise.withResolvers<void>();
      page.emit("download", {
        failure: async () => null,
        saveAs: (path: string) => {
          Queue.offerUnsafe(saved, path);
          return written.promise;
        },
        suggestedFilename: () => "paper.pdf",
        url: () => pdf,
        delete: async () => {},
      });
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(yield* Queue.take(saved), "%PDF");
      // The person navigates elsewhere while the file is still being written.
      page.emit("request", {
        url: () => "https://example.com/next",
        method: () => "GET",
        isNavigationRequest: () => true,
        frame: () => page,
      });
      written.resolve();
      let offered = yield* Queue.take(viewer.output);
      while (offered._tag !== "download") offered = yield* Queue.take(viewer.output);
      expect(offered).toMatchObject({ _tag: "download", fileName: "paper.pdf" });
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a download from a superseded navigation leaves the newer navigation loading", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const page = contexts[0]!.page;
      const pdf = "https://example.com/paper.pdf";
      const navigation = {
        url: () => pdf,
        method: () => "GET",
        isNavigationRequest: () => true,
        frame: () => page,
        failure: () => ({ errorText: "net::ERR_ABORTED" }),
      };
      page.emit("request", navigation);
      page.emit("requestfailed", navigation);
      const saved = yield* Queue.unbounded<string>();
      const written = Promise.withResolvers<void>();
      page.emit("download", {
        failure: async () => null,
        saveAs: (path: string) => {
          Queue.offerUnsafe(saved, path);
          return written.promise;
        },
        suggestedFilename: () => "paper.pdf",
        url: () => pdf,
        delete: async () => {},
      });
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(yield* Queue.take(saved), "%PDF");
      // The person navigates elsewhere while the file is still being written.
      page.emit("request", {
        url: () => "https://example.com/next",
        method: () => "GET",
        isNavigationRequest: () => true,
        frame: () => page,
      });
      written.resolve();
      const status = () =>
        broker.invoke<PreviewAutomationStatus>({ scope, tabId, operation: "status", input: {} });
      while ((yield* status()).downloads?.length !== 1) yield* Effect.sleep("5 millis");
      expect((yield* status()).loading).toBe(true);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live(
  "a late failure from a request that predates tracking leaves a newer navigation loading",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { broker, tabId } = yield* ready;
        const page = contexts[0]!.page;
        const navigation = (url: string) => ({
          url: () => url,
          method: () => "GET",
          isNavigationRequest: () => true,
          frame: () => page,
          failure: () => ({ errorText: "net::ERR_CONNECTION_REFUSED" }),
        });
        page.emit("request", navigation("https://example.com/next"));
        // A popup's first request can start before the tab listens for requests.
        page.emit("requestfailed", navigation("https://example.com/first"));
        const status = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "status",
          input: {},
        });
        expect(status.loading).toBe(true);
      }),
    ).pipe(Effect.provide(layer)),
);

it.live("Stop cancels the pending request and keeps the page already shown", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, broker, tabId } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      const watcher = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      const { page, sessions } = contexts[0]!;
      const current = "https://example.com/draft";
      yield* viewer.input({ type: "navigate", url: current });
      const started = Promise.withResolvers<void>();
      const stopped = Promise.withResolvers<void>();
      const request = {
        url: () => "https://example.com/slow",
        method: () => "GET",
        isNavigationRequest: () => true,
        frame: () => page,
        failure: () => ({ errorText: "net::ERR_ABORTED" }),
      };
      page.goto.mockImplementationOnce(async () => {
        page.emit("request", request);
        started.resolve();
        await stopped.promise;
        page.emit("requestfailed", request);
        throw new Error("net::ERR_ABORTED");
      });
      const navigating = yield* viewer
        .input({ type: "navigate", url: request.url() })
        .pipe(Effect.forkScoped);
      yield* Effect.addFinalizer(() => Effect.sync(() => stopped.resolve()));
      yield* Effect.promise(() => started.promise);
      const status = () =>
        broker.invoke<PreviewAutomationStatus>({ scope, tabId, operation: "status", input: {} });
      yield* watcher.input({ type: "stopLoading" });
      expect((yield* status()).loading).toBe(true);
      const events = yield* manager.subscribeEvents;
      yield* viewer.input({ type: "stopLoading" });
      expect((yield* status()).loading).toBe(false);
      stopped.resolve();
      yield* Fiber.join(navigating);
      let event = yield* PubSub.take(events);
      while (event.type !== "navigated") event = yield* PubSub.take(events);
      expect(event.snapshot.navStatus).toMatchObject({ _tag: "Success", url: current });
      yield* viewer.input({ type: "stopLoading" });
      expect(
        sessions
          .flatMap((session) => session.send.mock.calls)
          .filter(([method]) => method === "Page.stopLoading"),
      ).toHaveLength(1);
      expect(page.reload).not.toHaveBeenCalled();
      expect(page.goto).toHaveBeenCalledTimes(2);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("an aborted navigation that no download explains stops loading", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const page = contexts[0]!.page;
      const navigation = {
        url: () => "https://example.com/cancelled",
        method: () => "GET",
        isNavigationRequest: () => true,
        frame: () => page,
        failure: () => ({ errorText: "net::ERR_ABORTED" }),
      };
      const status = () =>
        broker.invoke<PreviewAutomationStatus>({ scope, tabId, operation: "status", input: {} });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        page.emit("request", navigation);
        page.emit("requestfailed", navigation);
        expect((yield* status()).loading).toBe(true);
        vi.advanceTimersByTime(5_000);
      } finally {
        vi.useRealTimers();
      }
      expect((yield* status()).loading).toBe(false);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a popup from a person's click is shown to that person, with its opener kept", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const browser = yield* ServerBrowser.ServerBrowser;
      const manager = yield* Manager.PreviewManager;
      yield* Effect.yieldNow;
      const opened = yield* manager.open({ threadId: scope.thread.threadId, runtime: "server" });
      const watcher = yield* browser.attachViewer(viewerInput(opened.tabId, false));
      const viewer = yield* browser.attachViewer(viewerInput(opened.tabId, true));
      yield* viewer.input({ type: "takeControl" });
      const opener = contexts[0]!.page;
      const popup = makeContext();
      opener.emit("popup", popup.page);
      let shown = yield* Queue.take(viewer.output);
      while (shown._tag !== "popup") shown = yield* Queue.take(viewer.output);
      const sessions = (yield* manager.list({ threadId: scope.thread.threadId })).sessions;
      expect(sessions.map((session) => session.tabId)).toEqual(
        expect.arrayContaining([opened.tabId, shown.tabId]),
      );
      expect((yield* Queue.clear(watcher.output)).some((item) => item._tag === "popup")).toBe(
        false,
      );
      expect(opener.close).not.toHaveBeenCalled();
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a popup that loaded before its tab listened still gets its address and title", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const manager = yield* Manager.PreviewManager;
      yield* ServerBrowser.ServerBrowser;
      yield* Effect.yieldNow;
      yield* ready;
      const events = yield* manager.subscribeEvents;
      const popup = makeContext();
      yield* Effect.promise(() => popup.page.goto("https://example.com/second"));
      contexts[0]!.page.emit("popup", popup.page);
      let event = yield* PubSub.take(events);
      while (event.type !== "navigated") event = yield* PubSub.take(events);
      expect(event.snapshot.navStatus).toEqual({
        _tag: "Success",
        url: "https://example.com/second",
        title: "test page",
      });
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("closing a tab while a viewer is still opening it does not leave its page behind", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const browser = yield* ServerBrowser.ServerBrowser;
      const manager = yield* Manager.PreviewManager;
      yield* Effect.yieldNow;
      // The background open fails, so the tab exists only as a session.
      contextFailure = new Error("first launch failed");
      const snapshot = yield* manager.open({ threadId: scope.thread.threadId, runtime: "server" });
      yield* Effect.sleep("10 millis");
      contextFailure = null;
      contextGate = Promise.withResolvers<void>();
      const attaching = yield* browser
        .attachViewer(viewerInput(snapshot.tabId, false))
        .pipe(Effect.flip, Effect.forkScoped);
      yield* Effect.sleep("10 millis");
      yield* manager.close({ threadId: scope.thread.threadId, tabId: snapshot.tabId });
      yield* Effect.sleep("10 millis");
      contextGate.resolve();
      expect((yield* Fiber.join(attaching))._tag).toBe("ServerBrowserTabNotFoundError");
      expect(contexts).toHaveLength(1);
      expect(contexts[0]!.page.close).toHaveBeenCalled();
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("only the controlling viewer can search the page or receive its find result", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const watcher = yield* browser.attachViewer(viewerInput(tabId, false));
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      const find = vi.spyOn(ServerBrowserPage, "findInPage").mockResolvedValue(true);
      try {
        const query = { type: "find", sequence: 3, text: "station", backwards: true };
        yield* watcher.input(query);
        expect(find).not.toHaveBeenCalled();
        yield* viewer.input(query);
        expect(find).toHaveBeenCalledWith(expect.anything(), "station", true);
        const replies = (queue: typeof viewer.output) =>
          Queue.clear(queue).pipe(
            Effect.map((items) => items.filter((item) => item._tag === "find")),
          );
        expect(yield* replies(watcher.output)).toEqual([]);
        expect(yield* replies(viewer.output)).toEqual([{ _tag: "find", sequence: 3, found: true }]);
      } finally {
        find.mockRestore();
      }
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("only the controlling viewer's copy and cut keys reach its clipboard", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const watcher = yield* browser.attachViewer(viewerInput(tabId, false));
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      const clipboard = (queue: typeof viewer.output) =>
        Queue.clear(queue).pipe(
          Effect.map((items) => items.filter((item) => item._tag === "clipboard")),
        );
      // What the page copied on its own stays on the server through other input.
      pageCopy = "unprompted";
      yield* viewer.input({ type: "mouse", action: "move", x: 10, y: 10 });
      yield* viewer.input({ type: "wheel", x: 10, y: 10, deltaY: 40 });
      yield* viewer.input({ type: "key", action: "down", key: "v", code: "KeyV", modifiers: 4 });
      yield* viewer.input({ type: "unknown" });
      expect(yield* clipboard(viewer.output)).toEqual([]);
      keyCopy = "copied";
      yield* viewer.input({ type: "key", action: "down", key: "c", code: "KeyC", modifiers: 4 });
      const cdp = contexts[0]!.sessions.at(-1)!;
      expect(cdp.send).toHaveBeenCalledWith(
        "Input.dispatchKeyEvent",
        expect.objectContaining({ key: "c", commands: ["copy"] }),
      );
      expect(yield* clipboard(viewer.output)).toEqual([{ _tag: "clipboard", text: "copied" }]);
      keyCopy = "cut";
      yield* viewer.input({ type: "key", action: "down", key: "x", code: "KeyX", modifiers: 2 });
      expect(yield* clipboard(viewer.output)).toEqual([{ _tag: "clipboard", text: "cut" }]);
      // A copy key with nothing copied sends nothing, not what a frame kept from before.
      pageCopy = "left over";
      keyCopy = "";
      yield* viewer.input({ type: "key", action: "down", key: "c", code: "KeyC", modifiers: 4 });
      expect(yield* clipboard(viewer.output)).toEqual([]);
      expect(yield* clipboard(watcher.output)).toEqual([]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("copy keys reach the viewer from a frame in its own process", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      const copy = () =>
        viewer.input({ type: "key", action: "down", key: "c", code: "KeyC", modifiers: 4 }).pipe(
          Effect.andThen(Queue.clear(viewer.output)),
          Effect.map((items) => items.filter((item) => item._tag === "clipboard")),
        );
      const frame = makeFrame();
      contexts[0]!.page.emit("framenavigated", frame);
      yield* Effect.promise(() => frame.recording.promise);
      const frameSession = contexts[0]!.sessions.at(-1)!;
      focusedFrame = frame;
      keyCopy = "framed";
      expect(yield* copy()).toEqual([{ _tag: "clipboard", text: "framed" }]);
      // What the frame kept from before is cleared, not sent by a key elsewhere.
      frame.copy = "left over";
      focusedFrame = null;
      keyCopy = "";
      expect(yield* copy()).toEqual([]);
      expect(frame.copy).toBe("");
      // A frame that went away is no longer read.
      frame.detached = true;
      frame.copy = "gone";
      frameSession.emit("close");
      expect(yield* copy()).toEqual([]);
      expect(frame.copy).toBe("gone");
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a copy key works while a frame of another site hangs", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      const frame = makeFrame();
      contexts[0]!.page.emit("framenavigated", frame);
      yield* Effect.promise(() => frame.recording.promise);
      // Such as an advertisement in an endless loop.
      contexts[0]!.sessions.at(-1)!.send.mockImplementation(() => new Promise<never>(() => {}));
      keyCopy = "copied";
      yield* viewer
        .input({ type: "key", action: "down", key: "c", code: "KeyC", modifiers: 4 })
        .pipe(Effect.forkChild);
      const heard = yield* Queue.take(viewer.output).pipe(
        Effect.repeat({ until: (item) => item._tag === "clipboard" }),
      );
      expect(heard).toEqual({ _tag: "clipboard", text: "copied" });
    }),
  ).pipe(Effect.provide(layer)),
);

it("attack: CLIPBOARD_SCRIPT never copies values from password inputs", async () => {
  const vm = await import("node:vm");
  const listeners = new Map<string, Array<(event: unknown) => void>>();
  class FakeHTMLInputElement {
    type: string;
    value: string;
    selectionStart: number;
    selectionEnd: number;
    constructor(type: string, value: string) {
      this.type = type;
      this.value = value;
      this.selectionStart = 0;
      this.selectionEnd = value.length;
    }
  }
  class FakeHTMLTextAreaElement {
    value: string;
    selectionStart: number;
    selectionEnd: number;
    constructor(value: string) {
      this.value = value;
      this.selectionStart = 0;
      this.selectionEnd = value.length;
    }
  }
  const active: { current: unknown } = { current: null };
  const sandbox: Record<string, unknown> = {
    HTMLInputElement: FakeHTMLInputElement,
    HTMLTextAreaElement: FakeHTMLTextAreaElement,
    document: {
      get activeElement() {
        return active.current;
      },
      getSelection: () => "fallback-selection",
    },
    addEventListener: (type: string, fn: (event: unknown) => void, capture?: boolean) => {
      const key = `${type}:${capture ? "capture" : "bubble"}`;
      const list = listeners.get(key) ?? [];
      list.push(fn);
      listeners.set(key, list);
    },
    setTimeout: () => 0,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(ServerBrowser.CLIPBOARD_SCRIPT, sandbox);
  const dispatchCopy = (field: unknown) => {
    active.current = field;
    for (const fn of listeners.get("keydown:capture") ?? []) {
      fn({ isTrusted: true, altKey: false, ctrlKey: false, metaKey: true, key: "c" });
    }
    for (const fn of listeners.get("copy:capture") ?? []) {
      fn({ isTrusted: true, defaultPrevented: false });
    }
    return (sandbox.takeCopy as () => string)();
  };

  expect(dispatchCopy(new FakeHTMLInputElement("text", "visible"))).toBe("visible");
  expect(dispatchCopy(new FakeHTMLInputElement("password", "hunter2-secret"))).toBe("");
  expect(dispatchCopy(new FakeHTMLInputElement("PASSWORD", "hunter2-secret"))).toBe("");
});

/** A download still arriving, which Chrome ends when it is cancelled. */
function makeDownload(url: string) {
  const ended = Promise.withResolvers<string | null>();
  const removed = Promise.withResolvers<void>();
  const path = Promise.withResolvers<string>();
  const written = Promise.withResolvers<void>();
  return {
    removed: removed.promise,
    failure: () => ended.promise,
    path: path.promise,
    written,
    saveAs: vi.fn((target: string) => {
      path.resolve(target);
      return written.promise;
    }),
    suggestedFilename: () => "file.bin",
    url: () => url,
    cancel: vi.fn(async () => ended.resolve("canceled")),
    delete: vi.fn(async () => removed.resolve()),
    finish: () => ended.resolve(null),
  };
}

it.live("a download ends with its tab, and Chrome's own copy goes once the file is kept", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const page = contexts[0]!.page;
      const fs = yield* FileSystem.FileSystem;
      const kept = makeDownload("https://example.com/kept");
      kept.finish();
      page.emit("download", kept);
      yield* fs.writeFileString(yield* Effect.promise(() => kept.path), "file");
      kept.written.resolve();
      yield* Effect.promise(() => kept.removed);
      expect(kept.saveAs).toHaveBeenCalledOnce();
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });
      expect(status.downloads).toHaveLength(1);

      const endless = makeDownload("https://example.com/endless");
      page.emit("download", endless);
      yield* broker.invoke({ scope, tabId, operation: "close", input: {} });
      expect(endless.cancel).toHaveBeenCalledOnce();
      expect(kept.cancel).not.toHaveBeenCalled();
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a file that arrives while its person looks elsewhere is offered when they are back", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const page = contexts[0]!.page;
      const fs = yield* FileSystem.FileSystem;
      const arrives = (download: ReturnType<typeof makeDownload>) =>
        Effect.gen(function* () {
          download.finish();
          yield* fs.writeFileString(yield* Effect.promise(() => download.path), "file");
          download.written.resolve();
          yield* Effect.promise(() => download.removed);
        });
      // Shows the tab as its panel does, and lists the files offered once control is there.
      const look = (while_: Effect.Effect<void> = Effect.void) =>
        Effect.scoped(
          Effect.gen(function* () {
            const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
            yield* viewer.input({ type: "takeControl" });
            yield* while_;
            const offers = yield* Queue.clear(viewer.output);
            return offers.flatMap((item) => (item._tag === "download" ? [item.fileName] : []));
          }),
        );
      const persons = makeDownload("https://example.com/persons");
      const agents = makeDownload("https://example.com/agents");
      page.emit("download", agents);
      expect(yield* look(Effect.sync(() => page.emit("download", persons)))).toEqual([]);
      yield* arrives(persons);
      yield* arrives(agents);
      expect(yield* look()).toEqual(["file.bin"]);
      expect(yield* look()).toEqual([]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a desktop tab's download stays, as the desktop copies it to the person's folder", () =>
  Effect.scoped(
    Effect.gen(function* () {
      desktopRendersNext = true;
      const { broker, tabId } = yield* ready;
      const fs = yield* FileSystem.FileSystem;
      const kept = makeDownload("https://example.com/kept");
      kept.finish();
      desktopConnections[0]!.context.page.emit("download", kept);
      yield* fs.writeFileString(yield* Effect.promise(() => kept.path), "file");
      kept.written.resolve();
      const downloads = broker
        .invoke<PreviewAutomationStatus>({ scope, tabId, operation: "status", input: {} })
        .pipe(Effect.map((status) => status.downloads ?? []));
      while ((yield* downloads).length === 0) yield* Effect.yieldNow;
      expect(kept.delete).not.toHaveBeenCalled();
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a download past the size limit ends while it arrives", () =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* ready;
      const { page, sessions } = contexts[0]!;
      const big = makeDownload("https://example.com/big");
      const small = makeDownload("https://example.com/small");
      const progress = { totalBytes: 0, state: "inProgress" };
      for (const [guid, download] of Object.entries({ big, small })) {
        page.emit("download", download);
        sessions[0]!.emit("Page.downloadWillBegin", { guid, url: download.url() });
        sessions[0]!.emit("Page.downloadProgress", { ...progress, guid, receivedBytes: 2 ** 20 });
      }
      expect(big.cancel).not.toHaveBeenCalled();
      sessions[0]!.emit("Page.downloadProgress", { ...progress, guid: "big", receivedBytes: 2e9 });
      expect(big.cancel).toHaveBeenCalledOnce();
      expect(small.cancel).not.toHaveBeenCalled();
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a page download is saved, offered to the controller, and listed for the agent", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, broker, tabId } = yield* ready;
      const page = contexts[0]!.page;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      yield* Queue.clear(viewer.output);
      // Stands in for Chromium, which writes the file itself.
      const saved = yield* Queue.unbounded<string>();
      const written = Promise.withResolvers<void>();
      page.emit("download", {
        failure: async () => null,
        saveAs: (path: string) => {
          Queue.offerUnsafe(saved, path);
          return written.promise;
        },
        suggestedFilename: () => "report.csv",
        url: () => "blob:http://localhost:5173/1",
        delete: async () => {},
      });
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Queue.take(saved);
      yield* fs.writeFileString(path, "a,b");
      written.resolve();
      let offered = yield* Queue.take(viewer.output);
      while (offered._tag !== "download") offered = yield* Queue.take(viewer.output);
      expect(offered).toMatchObject({ _tag: "download", fileName: "report.csv", sizeBytes: 3 });
      const file = yield* browser.openDownload({
        threadId: scope.thread.threadId,
        tabId,
        downloadId: offered.id,
      });
      expect(Option.isSome(file) && file.value.fileName).toBe("report.csv");
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });
      expect(status.downloads).toEqual([
        expect.objectContaining({ fileName: "report.csv", sizeBytes: 3 }),
      ]);
      expect(
        Option.isNone(
          yield* browser.openDownload({
            threadId: scope.thread.threadId,
            tabId,
            downloadId: "guess",
          }),
        ),
      ).toBe(true);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a page's file picker goes to the controller and takes its uploaded files", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const page = contexts[0]!.page;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      const setFiles = vi.fn(async (_files: unknown) => {});
      page.emit("filechooser", {
        isMultiple: () => false,
        element: () => ({ getAttribute: async () => ".csv" }),
        setFiles,
      });
      let offered = yield* Queue.take(viewer.output);
      while (offered._tag !== "fileChooser") offered = yield* Queue.take(viewer.output);
      expect(offered).toMatchObject({ multiple: false, accept: ".csv" });
      const file = (name: string) => ({ name, mimeType: "text/csv", buffer: Buffer.from(name) });
      const answer = (chooserId: string) =>
        browser.answerFileChooser({
          threadId: scope.thread.threadId,
          tabId,
          chooserId,
          files: [file("a.csv"), file("b.csv")],
        });
      expect(yield* answer("other")).toBe(false);
      expect(yield* answer(offered.id)).toBe(true);
      // A single-file input only receives the first file.
      expect(setFiles).toHaveBeenCalledExactlyOnceWith([file("a.csv")]);
      let closed = yield* Queue.take(viewer.output);
      while (closed._tag !== "fileChooserClosed") closed = yield* Queue.take(viewer.output);
      expect(closed.id).toBe(offered.id);
      expect(yield* answer(offered.id)).toBe(false);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a page's file picker takes 50 MB and more, kept with the tab's downloads", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const fs = yield* FileSystem.FileSystem;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      const given: Array<string> = [];
      contexts[0]!.page.emit("filechooser", {
        isMultiple: () => true,
        element: () => ({ getAttribute: async () => "" }),
        // As Playwright does: that much is only taken by path.
        setFiles: async (files: ReadonlyArray<string | { readonly buffer: Buffer }>) => {
          for (const file of files) {
            if (typeof file !== "string") throw new Error("Cannot set buffer larger than 50Mb");
            given.push(file);
          }
        },
      });
      let offered = yield* Queue.take(viewer.output);
      while (offered._tag !== "fileChooser") offered = yield* Queue.take(viewer.output);
      const film = {
        name: "film.mp4",
        mimeType: "video/mp4",
        buffer: Buffer.alloc(25 * 1024 ** 2),
      };
      const answered = yield* browser.answerFileChooser({
        threadId: scope.thread.threadId,
        tabId,
        chooserId: offered.id,
        files: [film, film],
      });
      expect(answered).toBe(true);
      expect(given.map((path) => path.split("/").at(-1))).toEqual(["film.mp4", "film.mp4"]);
      expect(new Set(given).size).toBe(2);
      for (const path of given) {
        // That folder goes when the tab closes.
        expect(path.startsWith(`${stateDir}/server-browser/downloads/`)).toBe(true);
        expect(Number((yield* fs.stat(path)).size)).toBe(film.buffer.byteLength);
      }
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a picker answered while control moves closes once the page has the file", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const first = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* first.input({ type: "takeControl" });
      const uploading = Promise.withResolvers<void>();
      const uploaded = Promise.withResolvers<void>();
      contexts[0]!.page.emit("filechooser", {
        isMultiple: () => false,
        element: () => ({ getAttribute: async () => "" }),
        setFiles: () => {
          uploading.resolve();
          return uploaded.promise;
        },
      });
      let offered = yield* Queue.take(first.output);
      while (offered._tag !== "fileChooser") offered = yield* Queue.take(first.output);
      const answering = yield* browser
        .answerFileChooser({
          threadId: scope.thread.threadId,
          tabId,
          chooserId: offered.id,
          files: [{ name: "a.txt", mimeType: "text/plain", buffer: Buffer.from("a") }],
        })
        .pipe(Effect.forkScoped);
      yield* Effect.promise(() => uploading.promise);
      const second = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* first.input({ type: "releaseControl" });
      yield* second.input({ type: "takeControl" });
      let again = yield* Queue.take(second.output);
      while (again._tag !== "fileChooser") again = yield* Queue.take(second.output);
      uploaded.resolve();
      expect(yield* Fiber.join(answering)).toBe(true);
      let closed = yield* Queue.take(second.output);
      while (closed._tag !== "fileChooserClosed") closed = yield* Queue.take(second.output);
      expect(closed.id).toBe(again.id);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("only the current controller can answer a file picker", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const first = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* first.input({ type: "takeControl" });
      const setFiles = vi.fn(async (_files: unknown) => {});
      contexts[0]!.page.emit("filechooser", {
        isMultiple: () => false,
        element: () => ({ getAttribute: async () => "" }),
        setFiles,
      });
      let offered = yield* Queue.take(first.output);
      while (offered._tag !== "fileChooser") offered = yield* Queue.take(first.output);
      const second = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* first.input({ type: "releaseControl" });
      yield* second.input({ type: "takeControl" });
      const answered = yield* browser.answerFileChooser({
        threadId: scope.thread.threadId,
        tabId,
        chooserId: offered.id,
        files: [{ name: "a.txt", mimeType: "text/plain", buffer: Buffer.from("a") }],
      });
      expect(answered).toBe(false);
      expect(setFiles).not.toHaveBeenCalled();
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a file picker replaces a stalled viewer backlog instead of being dropped", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const page = contexts[0]!.page;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      const accept = Promise.withResolvers<string>();
      page.emit("filechooser", {
        isMultiple: () => false,
        element: () => ({ getAttribute: () => accept.promise }),
        setFiles: async () => {},
      });
      // The viewer stopped reading: its output is full when the picker opens.
      yield* Queue.clear(viewer.output);
      stallViewer(viewer, { _tag: "viewport", width: 1, height: 1 });
      accept.resolve(".csv");
      // The picker is offered within the microtasks that follow its accept attribute.
      yield* Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));
      expect(yield* Queue.clear(viewer.output)).toEqual([
        expect.objectContaining({ _tag: "fileChooser", accept: ".csv" }),
      ]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("control updates replace a stalled viewer backlog in the order they happen", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* Queue.clear(viewer.output);
      // Chromium is slow to take back the frames the replacement drops.
      const acked = Promise.withResolvers<void>();
      yield* Effect.addFinalizer(() => Effect.sync(() => acked.resolve()));
      stallViewer(viewer, {
        _tag: "frame",
        data: Buffer.alloc(0),
        ack: Effect.promise(() => acked.promise),
      });
      yield* viewer.input({ type: "takeControl" });
      yield* viewer.input({ type: "releaseControl" });
      const controls = (yield* Queue.clear(viewer.output)).flatMap((item) =>
        item._tag === "control" ? [item.controller] : [],
      );
      expect(controls[0]).toBe("you");
      expect(controls.at(-1)).not.toBe("you");
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("an immediate retry waits for Chrome's error page to finish navigating", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const { page } = contexts[0]!;
      const committed = Promise.withResolvers<void>();
      yield* Effect.addFinalizer(() => Effect.sync(() => committed.resolve()));
      page.waitForEvent.mockImplementationOnce(() => committed.promise);
      const url = "http://localhost:5173/";
      const failed = {
        url: () => url,
        method: () => "GET",
        frame: () => page,
        isNavigationRequest: () => true,
        failure: () => ({ errorText: "net::ERR_CONNECTION_REFUSED" }),
      };
      page.goto.mockImplementationOnce(async () => {
        page.emit("request", failed);
        page.emit("requestfailed", failed);
        throw new Error("page.goto: net::ERR_CONNECTION_REFUSED");
      });
      const navigate = broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "navigate",
        input: { url },
      });
      expect((yield* Effect.flip(navigate)).message).toContain("ERR_CONNECTION_REFUSED");
      const retry = yield* navigate.pipe(Effect.forkScoped);
      // A status read can pass the pending navigation on this same browser connection.
      yield* broker.invoke({ scope, tabId, operation: "status", input: {} });
      expect(page.goto).toHaveBeenCalledTimes(1);
      committed.resolve();
      expect((yield* Fiber.join(retry)).url).toBe(url);
      expect(page.goto).toHaveBeenCalledTimes(2);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("an agent that opens a page again after it failed to load gets the same tab", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* Broker.PreviewAutomationBroker;
      const manager = yield* Manager.PreviewManager;
      yield* Effect.yieldNow;
      const refuse = async () => {
        throw new Error("page.goto: net::ERR_CONNECTION_REFUSED at http://localhost:5173/");
      };
      const open = broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { url: "http://localhost:5173", show: false },
      });
      // The dev server is not up yet, twice.
      nextPageSetup = (page) => {
        page.goto.mockImplementationOnce(refuse).mockImplementationOnce(refuse);
      };
      for (let count = 0; count < 2; count += 1)
        expect(yield* Effect.flip(open)).toMatchObject({
          _tag: "PreviewAutomationExecutionError",
          reason: expect.stringContaining("ERR_CONNECTION_REFUSED"),
        });
      const { tabId } = yield* open;
      const { sessions } = yield* manager.list({ threadId: scope.thread.threadId });
      expect(sessions.map((session) => session.tabId)).toEqual([tabId]);
      // With one tab, the next call needs no tabId.
      yield* broker.invoke({ scope, operation: "evaluate", input: { expression: "ready()" } });
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("two simultaneous opens cannot both take an agent's last tab", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker } = yield* ready;
      const open = broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { reuseExistingTab: false, show: false },
      });
      for (let count = 1; count < 7; count += 1) yield* open;
      contextFailure = new Error("Launch failed");
      yield* Effect.flip(open);
      contextFailure = null;
      const results = yield* Effect.all([Effect.result(open), Effect.result(open)], {
        concurrency: "unbounded",
      });
      expect(results.filter((r) => r._tag === "Success")).toHaveLength(1);
      expect(results.find((r) => r._tag === "Failure")?.failure).toMatchObject({
        _tag: "PreviewAutomationControlInterruptedError",
        reason: "tabLimit",
      });
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("two popups at once cannot both take an agent's last tab", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker } = yield* ready;
      for (let count = 1; count < 7; count += 1)
        yield* broker.invoke({
          scope,
          operation: "open",
          input: { reuseExistingTab: false, show: false },
        });
      const popups = [makeContext(), makeContext()];
      yield* Effect.promise(() =>
        Promise.all(popups.map(({ page }) => contexts[0]!.page.emitAsync("popup", page))),
      );
      expect(popups.map(({ page }) => page.close.mock.calls.length)).toEqual([0, 1]);
      const manager = yield* Manager.PreviewManager;
      const { sessions } = yield* manager.list({ threadId: scope.thread.threadId });
      expect(sessions).toHaveLength(8);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("popups from an unclaimed human tab stop at the server tab limit", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const browser = yield* ServerBrowser.ServerBrowser;
      const manager = yield* Manager.PreviewManager;
      yield* Effect.yieldNow;
      const opened = yield* manager.open({
        threadId: scope.thread.threadId,
        runtime: "server",
        url: "https://example.com/human",
      });
      yield* browser.attachViewer(viewerInput(opened.tabId, true));
      const opener = contexts[0]!.page;
      const popups = Array.from({ length: 33 }, () => makeContext());
      yield* Effect.promise(() =>
        Promise.all(popups.map(({ page }) => opener.emitAsync("popup", page))),
      );
      const closed = popups.filter(({ page }) => page.close.mock.calls.length > 0);
      expect(closed).toHaveLength(2);
      const { sessions } = yield* manager.list({ threadId: scope.thread.threadId });
      expect(sessions).toHaveLength(32);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live(
  "a person with 40 tabs of their own can still open sign-in popups without unbounded bombs",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const browser = yield* ServerBrowser.ServerBrowser;
        const manager = yield* Manager.PreviewManager;
        yield* Effect.yieldNow;
        let firstTabId = "";
        for (let i = 0; i < 40; i += 1) {
          const opened = yield* manager.open({
            threadId: scope.thread.threadId,
            runtime: "server",
            url: `https://example.com/human-${i}`,
          });
          if (i === 0) firstTabId = opened.tabId;
        }
        yield* browser.attachViewer(viewerInput(firstTabId, true));
        const opener = contexts[0]!.page;

        // Sign-in popup (plus a second step, up to 4 concurrent) still opens even past 32 human tabs.
        const signIn = makeContext();
        yield* Effect.promise(() => opener.emitAsync("popup", signIn.page));
        expect(signIn.page.close.mock.calls.length).toBe(0);

        // A burst past the reserve still stops instead of spawning unbounded popups.
        const burst = Array.from({ length: 5 }, () => makeContext());
        yield* Effect.promise(() =>
          Promise.all(burst.map(({ page }) => opener.emitAsync("popup", page))),
        );
        const closedBurst = burst.filter(({ page }) => page.close.mock.calls.length > 0);
        expect(closedBurst).toHaveLength(2);
      }),
    ).pipe(Effect.provide(layer)),
);

it.live("an agent's tabs stop at the limit until an unwatched idle tab closes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const open = broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { reuseExistingTab: false, show: false },
      });
      for (let count = 1; count < 8; count += 1) yield* open;
      const limited = yield* Effect.flip(open);
      expect(limited).toMatchObject({
        _tag: "PreviewAutomationControlInterruptedError",
        reason: "tabLimit",
      });
      expect(limited.message).not.toContain("preview_status tabs");
      expect(String(limited.cause)).not.toContain("preview_status tabs");
      // Another agent session keeps its own budget.
      yield* broker.invoke({
        scope: asSession("agent-b"),
        operation: "open",
        input: { reuseExistingTab: false, show: false },
      });
      const later = (yield* Clock.currentTimeMillis) + 31 * 60 * 1000;
      const clock = vi.spyOn(Date, "now").mockReturnValue(later);
      yield* Effect.addFinalizer(() => Effect.sync(() => clock.mockRestore()));
      // The first tab is watched, so it stays open while the agent's other idle tabs close.
      const browser = yield* ServerBrowser.ServerBrowser;
      yield* browser.attachViewer(viewerInput(tabId, false));
      const reopened = yield* open;
      const manager = yield* Manager.PreviewManager;
      const { sessions } = yield* manager.list({ threadId: scope.thread.threadId });
      expect(sessions.map((session) => session.tabId).toSorted()).toEqual(
        [tabId, reopened.tabId].toSorted(),
      );
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("an agent answers the page's file picker or sets files on a file input", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const page = contexts[0]!.page;
      const upload = (input: Record<string, unknown>) =>
        broker.invoke<void>({ scope, tabId, operation: "upload", input });
      expect(yield* Effect.flip(upload({ paths: ["/tmp/a.csv"] }))).toMatchObject({
        _tag: "PreviewAutomationExecutionError",
      });
      const setFiles = vi.fn(async (_files: unknown) => {});
      page.emit("filechooser", {
        isMultiple: () => false,
        element: () => ({ getAttribute: async () => ".csv" }),
        setFiles,
      });
      const status = broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });
      let opened = yield* status;
      while (!opened.fileChooser) {
        yield* Effect.sleep("5 millis");
        opened = yield* status;
      }
      expect(opened.fileChooser).toEqual({ multiple: false, accept: ".csv" });
      // A single-file picker rejects several files instead of dropping some.
      yield* Effect.flip(upload({ paths: ["/tmp/a.csv", "/tmp/b.csv"] }));
      yield* upload({ paths: ["/tmp/a.csv"] });
      expect(setFiles).toHaveBeenCalledExactlyOnceWith(["/tmp/a.csv"], expect.anything());
      expect((yield* status).fileChooser).toBeNull();

      const setInputFiles = vi.fn(async () => {});
      page.locator.mockReturnValue({ setInputFiles } as never);
      yield* upload({ paths: ["/tmp/b.csv"], locator: "input[type=file]" });
      expect(page.locator).toHaveBeenLastCalledWith("input[type=file]");
      expect(setInputFiles).toHaveBeenCalledWith(["/tmp/b.csv"], expect.anything());
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a call stuck in line fails alone, not with every other agent's call", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const other = yield* broker.invoke<PreviewAutomationStatus>({
        scope: asSession("agent-b"),
        operation: "open",
        input: { reuseExistingTab: false, show: false },
      });
      contexts[0]!.page.locator.mockReturnValue({
        count: async () => 1,
        scrollIntoViewIfNeeded: () => new Promise(() => {}),
      } as never);
      contexts[1]!.page.evaluate.mockResolvedValue(false as never);
      const click = (timeoutMs: number) =>
        broker
          .invoke<void>({ scope, tabId, operation: "click", input: { locator: "#go" }, timeoutMs })
          .pipe(Effect.flip);
      const [stuck, queued, waiting] = yield* Effect.all(
        [
          click(2_000),
          click(200),
          broker
            .invoke<void>({
              scope: asSession("agent-b"),
              tabId: PreviewTabId.make(other.tabId!),
              operation: "waitFor",
              input: { text: "Saved", urlIncludes: "/done", timeoutMs: 2_000 },
              timeoutMs: 2_000,
            })
            .pipe(Effect.flip),
        ],
        { concurrency: "unbounded" },
      );
      expect(stuck._tag).toBe("PreviewAutomationTimeoutError");
      expect(queued._tag).toBe("PreviewAutomationTimeoutError");
      // The other agent's wait ran to its own end and says what was missing.
      expect(waiting.message).toContain("Still text not on the page; the URL is ");
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("an action that timed out in line says so and never runs afterwards", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const evaluate = (expression: string, timeoutMs: number) =>
        broker.invoke<string>({
          scope,
          tabId,
          operation: "evaluate",
          input: { expression },
          timeoutMs,
        });
      contexts[0]!.page.goto.mockImplementationOnce(() => new Promise<never>(() => {}));
      const stuck = yield* broker
        .invoke<void>({
          scope,
          tabId,
          operation: "navigate",
          input: { url: "https://example.com/stuck" },
          timeoutMs: 1_200,
        })
        .pipe(Effect.flip, Effect.forkChild);
      yield* Effect.sleep("50 millis");
      const queued = yield* evaluate("buy()", 100).pipe(Effect.flip);
      expect(queued._tag).toBe("PreviewAutomationTimeoutError");
      expect(queued.message).toContain("did not run");
      expect((yield* Fiber.join(stuck)).message).toContain("may have run");
      expect(yield* evaluate("next()", 2_000)).toBe("evaluated");
      const ran = contexts[0]!.sessions.flatMap((session) =>
        session.send.mock.calls.flatMap(([, input]) =>
          typeof input === "object" && input !== null && "expression" in input
            ? [input.expression]
            : [],
        ),
      );
      expect(ran).toContain("next()");
      expect(ran).not.toContain("buy()");
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("failures say what went wrong without sending the agent to check the browser", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const failure = (operation: "evaluate" | "click" | "status", input: object, tab = tabId) =>
        broker
          .invoke<string>({ scope, tabId: tab, operation, input, timeoutMs: 1_000 })
          .pipe(Effect.flip);
      for (const session of contexts[0]!.sessions)
        session.send.mockResolvedValueOnce({
          result: {},
          exceptionDetails: { text: "Uncaught", exception: { description: "TypeError: x" } },
        });
      expect((yield* failure("evaluate", { expression: "x()" })).message).toBe(
        "Preview automation evaluate failed: TypeError: x. Retry unchanged: no.",
      );
      const absent = new Error("locator.click: Timeout 1000ms exceeded.\n - waiting for locator");
      absent.name = "TimeoutError";
      contexts[0]!.page.locator.mockImplementationOnce(() => {
        throw absent;
      });
      expect((yield* failure("click", { locator: "#none" })).message).toBe(
        "click timed out after 1000ms. Target absent. Retry unchanged: no; inspect preview_snapshot first. The action did not run.",
      );
      // An unknown tab is not an unavailable browser, and asking about one keeps the current tab.
      expect((yield* failure("status", {}, PreviewTabId.make("gone")))._tag).toBe(
        "PreviewAutomationTabNotFoundError",
      );
      expect(
        yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          operation: "status",
          input: {},
          timeoutMs: 1_000,
        }),
      ).toMatchObject({ available: true, tabId });
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("taking control interrupts an agent waiting for a change only the viewer can make", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, broker, tabId } = yield* ready;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      const checking = Promise.withResolvers<void>();
      const checked = Promise.withResolvers<number>();
      const count = vi
        .fn(async () => 1)
        .mockImplementationOnce(() => {
          checking.resolve();
          return checked.promise;
        });
      contexts[0]!.page.locator.mockReturnValue({ count } as never);
      const waiting = yield* broker
        .invoke({ scope, tabId, operation: "waitFor", input: { locator: "#submitted" } })
        .pipe(Effect.result, Effect.forkScoped);
      yield* Effect.promise(() => checking.promise);
      const takeover = yield* viewer.input({ type: "takeControl" }).pipe(Effect.forkScoped);
      let control = yield* Queue.take(viewer.output);
      while (control._tag !== "control" || control.controller !== "you") {
        control = yield* Queue.take(viewer.output);
      }
      checked.resolve(0);
      yield* Fiber.join(takeover);
      yield* viewer.input({ type: "text", text: "hello" });
      expect(contexts[0]!.sessions.at(-1)!.send).toHaveBeenCalledWith("Input.insertText", {
        text: "hello",
      });
      const result = yield* Fiber.join(waiting);
      expect(Result.isFailure(result) && result.failure._tag).toBe(
        "PreviewAutomationControlInterruptedError",
      );
      expect(count).toHaveBeenCalledTimes(1);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a wait its agent gave up on lets go of the tab", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      contexts[0]!.page.evaluate.mockResolvedValue(false as never);
      // A message from the user or a Stop interrupts the wait.
      const waiting = yield* broker
        .invoke<void>({
          scope,
          tabId,
          operation: "waitFor",
          input: { text: "Saved", timeoutMs: 20_000 },
          timeoutMs: 20_000,
        })
        .pipe(Effect.forkChild);
      yield* Effect.sleep("150 millis");
      yield* Fiber.interrupt(waiting);
      expect(
        yield* broker.invoke({
          scope,
          tabId,
          operation: "evaluate",
          input: { expression: "1" },
          timeoutMs: 1_000,
        }),
      ).toBe("evaluated");
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("viewers see the agent's pointer move to its target and click there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, broker, tabId } = yield* ready;
      const page = contexts[0]!.page;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, false));
      const click = vi.fn(async () => {});
      page.locator.mockReturnValue({
        count: async () => 1,
        scrollIntoViewIfNeeded: async () => {},
        boundingBox: async () => ({ x: 100, y: 40, width: 80, height: 20 }),
        click,
      } as never);
      yield* broker.invoke({ scope, tabId, operation: "click", input: { locator: "#go" } });
      const pointers = (yield* Queue.clear(viewer.output)).filter(
        (item) => item._tag === "pointer",
      );
      expect(pointers).toEqual([
        expect.objectContaining({ phase: "move", x: 140, y: 50 }),
        expect.objectContaining({ phase: "click", x: 140, y: 50 }),
      ]);
      expect(click).toHaveBeenCalledOnce();
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("drives the desktop's own page for a tab the desktop renders", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const browser = yield* ServerBrowser.ServerBrowser;
      const broker = yield* Broker.PreviewAutomationBroker;
      const manager = yield* Manager.PreviewManager;
      yield* Effect.yieldNow;
      desktopRendersNext = true;
      const opened = yield* manager.open({ threadId: scope.thread.threadId, runtime: "server" });
      const viewer = yield* browser.attachViewer(viewerInput(opened.tabId, true));
      expect(desktopConnections.map((connection) => connection.endpoint)).toEqual([
        `ws://desktop/${opened.tabId}`,
      ]);
      // No headless context was launched for it.
      expect(contexts).toEqual([]);
      const page = desktopConnections[0]!.context.page;
      // The desktop panel sizes its page, so a viewer resize leaves it alone.
      yield* viewer.input({ type: "takeControl" });
      yield* viewer.input({ type: "resize", width: 390, height: 844 });
      expect(page.setViewportSize).not.toHaveBeenCalled();
      yield* viewer.input({ type: "releaseControl" });
      // Agents reach it through the same engine as a headless tab.
      const evaluated = yield* broker.invoke({
        scope: asSession("agent-desktop"),
        operation: "status",
        input: {},
        tabId: PreviewTabId.make(opened.tabId),
      });
      expect(evaluated).toMatchObject({ tabId: opened.tabId });
      // Closing the session lets go of the desktop's page without closing it.
      yield* manager.close({ threadId: scope.thread.threadId, tabId: opened.tabId });
      while (releasedDesktopTabs.length === 0) yield* Effect.yieldNow;
      expect(releasedDesktopTabs).toEqual([opened.tabId]);
      expect(page.close).not.toHaveBeenCalled();
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("tells the desktop when an agent acts on its page, not when it looks at it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* Broker.PreviewAutomationBroker;
      const manager = yield* Manager.PreviewManager;
      yield* Effect.yieldNow;
      desktopRendersNext = true;
      const opened = yield* manager.open({ threadId: scope.thread.threadId, runtime: "server" });
      const tabId = PreviewTabId.make(opened.tabId);
      const invoke = (operation: "status" | "evaluate", input: object) =>
        broker.invoke({ scope: asSession("agent-desktop"), operation, input, tabId });
      yield* invoke("status", {});
      expect(desktopActs).toEqual([]);
      yield* invoke("evaluate", { expression: "1" });
      expect(desktopActs).toEqual([`start ${tabId}`, `end ${tabId}`]);
      // The desktop loads the address of a tab the agent opened, so that is the agent's as well.
      desktopActs.length = 0;
      desktopRendersNext = true;
      const own = yield* broker.invoke<PreviewAutomationStatus>({
        scope: asSession("agent-desktop"),
        operation: "open",
        input: { reuseExistingTab: false, show: false, url: "https://example.com/report.csv" },
      });
      expect(desktopActs[0]).toBe(`start ${own.tabId}`);
      expect(desktopActs.at(-1)).toBe(`end ${own.tabId}`);

      // Answering a dialog on a desktop page can itself trigger a download or file picker.
      desktopActs.length = 0;
      const ownPage = desktopConnections.at(-1)!.context.page;
      let accepted: boolean | undefined;
      ownPage.emit("dialog", {
        type: () => "confirm",
        message: () => "Save report?",
        defaultValue: () => "",
        accept: async () => {
          accepted = true;
        },
        dismiss: async () => {
          accepted = false;
        },
      });
      yield* broker.invoke({
        scope: asSession("agent-desktop"),
        operation: "dialog",
        input: { accept: true },
        tabId: PreviewTabId.make(own.tabId!),
      });
      expect(accepted).toBe(true);
      expect(desktopActs).toEqual([`start ${own.tabId}`, `end ${own.tabId}`]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a fresh desktop tab waits for the download listener before opening a file", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* Broker.PreviewAutomationBroker;
      const manager = yield* Manager.PreviewManager;
      const events = yield* manager.subscribeEvents;
      const url = "https://example.com/report.csv";
      const download = makeDownload(url);
      yield* Effect.yieldNow;
      desktopRendersNext = "navigate";
      let acting = false;
      nextPageSetup = (page) => {
        page.goto.mockImplementation(async () => {
          acting = desktopActs[0]?.startsWith("start ") === true;
          const request = {
            url: () => url,
            method: () => "GET",
            isNavigationRequest: () => true,
            frame: () => page,
            failure: () => ({ errorText: "net::ERR_ABORTED" }),
          };
          page.emit("request", request);
          page.emit("requestfailed", request);
          page.emit("download", download);
          throw new Error("Download is starting");
        });
      };
      yield* broker
        .invoke({ scope, operation: "open", input: { url, reuseExistingTab: false, show: false } })
        .pipe(Effect.exit);
      expect(desktopConnections[0]!.context.page.goto).toHaveBeenCalledOnce();
      expect(acting).toBe(true);
      download.finish();
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(yield* Effect.promise(() => download.path), "contents");
      download.written.resolve();
      let status = yield* PubSub.take(events);
      while (status.type !== "failed") status = yield* PubSub.take(events);
      expect(status).toMatchObject({ url, download: { fileName: "file.bin" } });
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a fresh desktop tab without any address yet still loads its own", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const manager = yield* Manager.PreviewManager;
      yield* ServerBrowser.ServerBrowser;
      yield* Effect.yieldNow;
      const url = "https://example.com/first";
      const opened = Promise.withResolvers<string>();
      desktopRendersNext = "navigate";
      nextPageSetup = (page) => {
        // Seen in Electron: connected this early, Playwright never hears of about:blank.
        page.url = () => "";
        page.goto.mockImplementation(async (next) => opened.resolve(next));
      };
      yield* manager.open({ threadId: scope.thread.threadId, runtime: "server", url });
      expect(yield* Effect.promise(() => opened.promise)).toBe(url);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("says why a desktop page failed when it failed before the server listened", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* Broker.PreviewAutomationBroker;
      const manager = yield* Manager.PreviewManager;
      yield* Effect.yieldNow;
      const down = "http://localhost:3000/";
      const request = {
        isNavigationRequest: () => true,
        frame: (): unknown => undefined,
        url: () => down,
        method: () => "GET",
        failure: () => ({ errorText: "net::ERR_CONNECTION_REFUSED" }),
      };
      /** The desktop's page fails before the server connects, or just after it did. */
      const openDead = (failed: "before" | "after") => {
        desktopRendersNext = true;
        nextPageSetup = (page) => {
          request.frame = () => page;
          if (failed === "before") page.url = () => "chrome-error://chromewebdata/";
          page.goto.mockImplementation(async () => {
            page.emit("request", request);
            page.emit("requestfailed", request);
            throw new Error("page.goto: net::ERR_CONNECTION_REFUSED");
          });
        };
        return broker.invoke<PreviewAutomationStatus>({
          scope,
          operation: "open",
          input: { url: down, reuseExistingTab: false, show: false },
        });
      };
      const statuses = manager
        .list({ threadId: scope.thread.threadId })
        .pipe(Effect.map(({ sessions }) => sessions.map((session) => session.navStatus)));
      const refused = expect.objectContaining({
        _tag: "LoadFailed",
        url: down,
        description: "ERR_CONNECTION_REFUSED",
      });
      // The agent hears it as from any other tab.
      expect(Exit.isFailure(yield* openDead("before").pipe(Effect.exit))).toBe(true);
      while ((yield* statuses)[0]?._tag === "Loading") yield* Effect.yieldNow;
      expect(yield* statuses).toEqual([refused]);

      yield* openDead("after");
      const page = desktopConnections[1]!.context.page;
      expect(page.goto).not.toHaveBeenCalled();
      page.url = () => "chrome-error://chromewebdata/";
      page.emit("framenavigated", page);
      while ((yield* statuses).some(({ _tag }) => _tag === "Loading")) yield* Effect.yieldNow;
      expect(yield* statuses).toEqual([refused, refused]);
      // Its own error page is not a reason to ask yet again.
      page.emit("framenavigated", page);
      expect(page.goto).toHaveBeenCalledOnce();
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a desktop page the desktop takes back reconnects instead of closing", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const browser = yield* ServerBrowser.ServerBrowser;
      const manager = yield* Manager.PreviewManager;
      yield* Effect.yieldNow;
      desktopRendersNext = true;
      const opened = yield* manager.open({ threadId: scope.thread.threadId, runtime: "server" });
      const viewer = yield* browser.attachViewer(viewerInput(opened.tabId, false));
      // Devtools opened on the desktop, so it withdrew the page's debugger.
      // The server's listener subscribes in its own fiber; detach once it is there.
      while (desktopDetaches.listenerCount("detach") === 0) yield* Effect.yieldNow;
      desktopDetaches.emit("detach", { threadId: scope.thread.threadId, tabId: opened.tabId });
      let end = yield* Queue.take(viewer.output);
      while (end._tag !== "reconnect" && end._tag !== "gone")
        end = yield* Queue.take(viewer.output);
      expect(end._tag).toBe("reconnect");
      expect(releasedDesktopTabs).toEqual([opened.tabId]);
      // The session survives, and the next viewer reaches the page again.
      const { sessions } = yield* manager.list({ threadId: scope.thread.threadId });
      expect(sessions.map((session) => session.tabId)).toContain(opened.tabId);
      yield* browser.attachViewer(viewerInput(opened.tabId, false));
      expect(desktopConnections).toHaveLength(2);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("agents read a human's tab with no arguments and act on it only while nobody drives", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const browser = yield* ServerBrowser.ServerBrowser;
      const broker = yield* Broker.PreviewAutomationBroker;
      const manager = yield* Manager.PreviewManager;
      yield* Effect.yieldNow;
      const opened = yield* manager.open({
        threadId: scope.thread.threadId,
        url: "http://localhost:5173/mine",
        runtime: "server",
      });
      const tabId = PreviewTabId.make(opened.tabId);
      // The user opened and is looking at the tab; attaching takes control.
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "status",
        input: {},
      });
      expect(status).toMatchObject({
        tabId,
        control: { owner: "human", ownedByCaller: false },
      });
      expect(status.tabs).toEqual([
        expect.objectContaining({ tabId, owner: "human", ownedByCaller: false, visible: true }),
      ]);
      // Reads work while the user drives; page script does not, since it can change the page.
      const evaluated = yield* broker
        .invoke<void>({ scope, operation: "evaluate", input: { expression: "read()" } })
        .pipe(Effect.flip);
      expect(evaluated).toMatchObject({
        _tag: "PreviewAutomationControlInterruptedError",
        reason: "humanControl",
      });
      yield* broker.invoke<PreviewAutomationSnapshot>({
        scope,
        tabId,
        operation: "snapshot",
        input: {},
      });
      // Acting is refused while the user controls the tab.
      const refused = yield* broker
        .invoke<void>({
          scope,
          tabId,
          operation: "navigate",
          input: { url: "http://localhost:5173/agent" },
        })
        .pipe(Effect.flip);
      expect(refused).toMatchObject({
        _tag: "PreviewAutomationControlInterruptedError",
        reason: "humanControl",
      });
      // Once they let go, the tab is unclaimed and the agent may act on it.
      yield* viewer.input({ type: "releaseControl" });
      const released = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });
      expect(released.control).toMatchObject({ owner: "unclaimed", ownedByCaller: false });
      yield* broker.invoke({
        scope,
        tabId,
        operation: "navigate",
        input: { url: "http://localhost:5173/agent" },
      });
      expect(contexts[0]!.page.goto).toHaveBeenCalledWith(
        "http://localhost:5173/agent",
        expect.anything(),
      );
      // Taking control back refuses the agent again.
      yield* viewer.input({ type: "takeControl" });
      const retaken = yield* broker
        .invoke<void>({ scope, tabId, operation: "press", input: { key: "Enter" } })
        .pipe(Effect.flip);
      expect(retaken).toMatchObject({ reason: "humanControl" });
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("status finds the remaining tab after the page in the last tab closes itself", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, broker, tabId } = yield* ready;
      const second = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { reuseExistingTab: false, show: false },
      });
      const closed = PreviewTabId.make(second.tabId!);
      const viewer = yield* browser.attachViewer(viewerInput(closed, true));
      yield* Effect.promise(() => contexts[1]!.page.close());
      let event = yield* Queue.take(viewer.output);
      while (event._tag !== "gone") event = yield* Queue.take(viewer.output);

      const status = broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "status",
        input: {},
      });
      expect((yield* status).tabId).toBe(tabId);
      const missing = yield* broker
        .invoke<PreviewAutomationStatus>({ scope, tabId: closed, operation: "status", input: {} })
        .pipe(Effect.flip);
      expect(missing._tag).toBe("PreviewAutomationTabNotFoundError");
      expect((yield* status).tabId).toBe(tabId);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a session's own tab stays its default while other sessions' tabs are listed", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const other = yield* broker.invoke<PreviewAutomationStatus>({
        scope: asSession("agent-b"),
        operation: "open",
        input: { reuseExistingTab: false, show: false },
      });
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "status",
        input: {},
      });
      expect(status.tabId).toBe(tabId);
      expect(status.tabs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ tabId, owner: "agent", ownedByCaller: true }),
          expect.objectContaining({ tabId: other.tabId, owner: "agent", ownedByCaller: false }),
        ]),
      );
    }),
  ).pipe(Effect.provide(layer)),
);

it.live(
  "preview_open picks a reported profile by id or name and defaults to the reported one",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const browser = yield* ServerBrowser.ServerBrowser;
        const broker = yield* Broker.PreviewAutomationBroker;
        const manager = yield* Manager.PreviewManager;
        yield* Effect.yieldNow;
        yield* browser.reportProfiles({
          profiles: [{ id: "profile-work", name: "Work", kind: "persistent" }],
          defaultProfileId: "profile-work",
        });
        const openWith = (profileId?: string) =>
          broker.invoke<PreviewAutomationStatus>({
            scope,
            operation: "open",
            input: {
              reuseExistingTab: false,
              show: false,
              ...(profileId === undefined ? {} : { profileId }),
            },
          });
        const byDefault = yield* openWith();
        const byName = yield* openWith("WORK");
        const byId = yield* openWith("incognito");
        const { sessions } = yield* manager.list({ threadId: scope.thread.threadId });
        const profileOf = (tabId: string | null) =>
          sessions.find((session) => session.tabId === tabId)?.profileId;
        expect(profileOf(byDefault.tabId)).toBe("profile-work");
        expect(profileOf(byName.tabId)).toBe("profile-work");
        expect(profileOf(byId.tabId)).toBe("incognito");
        // The chosen profile reaches the headless tab's storage.
        expect(contextRequests).toEqual([
          { profileId: "profile-work", isolated: false },
          { profileId: "profile-work", isolated: false },
          { profileId: "incognito", isolated: true },
        ]);
        expect(byDefault).toMatchObject({
          defaultProfileId: "profile-work",
          profiles: [
            { id: "default", name: "Default" },
            { id: "incognito", name: "Incognito", incognito: true },
            { id: "profile-work", name: "Work" },
          ],
        });
        const unknown = yield* openWith("Personal").pipe(Effect.flip);
        expect(unknown).toMatchObject({
          _tag: "PreviewAutomationExecutionError",
          reason:
            'No browser profile is named "Personal". Use one of: Default (id default), Incognito (id incognito), Work (id profile-work).',
        });
      }),
    ).pipe(Effect.provide(layer)),
);

it.live(
  "selecting Default after an isolated tab opens the right profile without upgrading that tab",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { broker, tabId } = yield* ready;
        const selected = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          operation: "open",
          input: { profileId: "Default", show: false },
        });
        expect(selected.tabId).not.toBe(tabId);
        expect(contextRequests).toEqual([
          { profileId: "default", isolated: true },
          { profileId: "default", isolated: false },
        ]);
        const mismatch = yield* broker
          .invoke<PreviewAutomationStatus>({
            scope,
            tabId,
            operation: "open",
            input: { profileId: "Default", show: false, url: "https://example.com" },
          })
          .pipe(Effect.flip);
        expect(mismatch).toMatchObject({
          _tag: "PreviewAutomationExecutionError",
          reason: expect.stringContaining("different browser profile"),
        });
        expect(contexts[0]!.page.goto).not.toHaveBeenCalled();
      }),
    ).pipe(Effect.provide(layer)),
);

it.live("an agent tab keeps throwaway storage when no client reported profiles", () =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* ready;
      expect(contextRequests).toEqual([{ profileId: "default", isolated: true }]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("reading the page after an action leaves the viewer's video running", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, broker, tabId } = yield* ready;
      yield* browser.attachViewer(viewerInput(tabId, false));
      const viewer = contexts[0]!.sessions.at(-1)!;
      const sent = () => viewer.send.mock.calls.map(([method]) => method);
      expect(sent()).toContain("Page.startScreencast");
      viewer.send.mockClear();
      const snapshot = (captureScreenshot: boolean) =>
        broker.invoke<PreviewAutomationSnapshot>({
          scope,
          tabId,
          operation: "snapshot",
          input: { captureScreenshot },
        });
      expect((yield* snapshot(false)).visibleText).toBe("delete");
      expect(sent()).not.toContain("Page.stopScreencast");
      // A scaled image still has to be kept out of the viewer's stream.
      expect((yield* snapshot(true)).screenshot.data).toBe("ZnJhbWU=");
      expect(sent()).toContain("Page.stopScreencast");
      expect(sent().at(-1)).toBe("Page.startScreencast");
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("viewers can see a restricted agent recording before and after taking control", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, broker, tabId } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      const threadId = scope.thread.threadId;
      const current = () =>
        manager.list({ threadId }).pipe(Effect.map(({ sessions }) => sessions[0]!));
      const before = yield* current();
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      const events = yield* manager.subscribeEvents;
      const record = (operation: "recordingStart" | "recordingStop") =>
        broker.invoke<void>({ scope, tabId, operation, input: {}, restrictedCaller: true });
      yield* record("recordingStart");
      yield* viewer.input({ type: "takeControl" });
      expect(yield* current()).toMatchObject({ agentRecording: true, updatedAt: before.updatedAt });
      expect(yield* PubSub.take(events)).toMatchObject({
        tabId,
        snapshot: { agentRecording: true },
      });
      yield* record("recordingStop").pipe(Effect.flip);
      expect((yield* current()).agentRecording).toBe(true);
      yield* viewer.input({ type: "releaseControl" });
      yield* record("recordingStop");
      expect(yield* PubSub.take(events)).toMatchObject({
        tabId,
        snapshot: { agentRecording: false },
      });
      expect((yield* current()).agentRecording).toBe(false);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("saving an agent's recording leaves the viewer in control of the page", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, broker, tabId } = yield* ready;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      const start = { scope, tabId, operation: "recordingStart", input: {} } as const;
      yield* broker.invoke(start);
      yield* viewer.input({ type: "takeControl" });
      const stop = { ...start, operation: "recordingStop" } as const;
      expect(yield* broker.invoke(stop)).toMatchObject({ tabId, sizeBytes: 3 });
      expect(yield* broker.invoke<void>(start).pipe(Effect.flip)).toMatchObject({
        reason: "humanControl",
      });
      expect(yield* broker.invoke<void>(stop).pipe(Effect.flip)).toMatchObject({
        cause: { _tag: "PreviewAutomationRecordingNotActiveError" },
      });
      const manager = yield* Manager.PreviewManager;
      expect(
        (yield* manager.list({ threadId: scope.thread.threadId })).sessions[0]!.agentRecording,
      ).toBe(false);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("only the recorder can save during takeover of a human-opened tab", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, broker } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      const { tabId } = yield* manager.open({
        threadId: scope.thread.threadId,
        url: "https://example.com",
        runtime: "server",
      });
      const target = { scope, tabId: PreviewTabId.make(tabId), input: {} };
      yield* broker.invoke({ ...target, operation: "recordingStart" });
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      const stop = { ...target, operation: "recordingStop" } as const;
      expect(
        yield* broker.invoke<void>({ ...stop, scope: asSession("agent-b") }).pipe(Effect.flip),
      ).toMatchObject({ reason: "humanControl" });
      expect(yield* broker.invoke(stop)).toMatchObject({ tabId, sizeBytes: 3 });
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a recording of a page that paints nothing does not hold up later screenshots", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const session = contexts[0]!.sessions[0]!;
      const send = session.send.getMockImplementation()!;
      session.send.mockImplementation((method, input) =>
        method === "Page.captureScreenshot" ? new Promise(() => {}) : send(method, input),
      );
      const recording = { scope, tabId, operation: "recordingStart", input: {} } as const;
      yield* broker.invoke<void>({ ...recording, timeoutMs: 100 }).pipe(Effect.flip);
      session.send.mockImplementation(send);
      const page = yield* broker.invoke<PreviewAutomationSnapshot>({
        scope,
        tabId,
        operation: "snapshot",
        input: { captureScreenshot: false },
        timeoutMs: 2_000,
      });
      expect(page.visibleText).toBe("delete");
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a recording start that times out does not silently leave the tab recording", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const context = contexts[0]!;
      const origNewCDPSession = context.newCDPSession.bind(context);
      const screencasting = Promise.withResolvers<void>();
      const finishScreencast = Promise.withResolvers<void>();
      context.newCDPSession = async (target) => {
        const session = await origNewCDPSession(target);
        const send = session.send.getMockImplementation()!;
        session.send.mockImplementation(async (method, input) => {
          if (method === "Page.startScreencast") {
            screencasting.resolve();
            await finishScreencast.promise;
          }
          return send(method, input);
        });
        return session;
      };
      const start = yield* broker
        .invoke<void>({ scope, tabId, operation: "recordingStart", input: {}, timeoutMs: 50 })
        .pipe(Effect.flip, Effect.forkScoped);
      yield* Effect.promise(() => screencasting.promise);
      const error = yield* Fiber.join(start);
      expect(error._tag).toBe("PreviewAutomationTimeoutError");

      // Queued before the late screencast settles, so it runs right after the start settles.
      const stop = yield* broker
        .invoke({ scope, tabId, operation: "recordingStop", input: {} })
        .pipe(Effect.exit, Effect.forkScoped({ startImmediately: true }));
      finishScreencast.resolve();
      const firstStop = yield* Fiber.join(stop);
      const laterStop = yield* broker
        .invoke({ scope, tabId, operation: "recordingStop", input: {} })
        .pipe(Effect.exit);
      expect(Exit.isSuccess(firstStop) || Exit.isSuccess(laterStop)).toBe(false);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a stop sent while the recording start is still queued stops that recording", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const cdp = contexts[0]!.sessions[0]!;
      const send = cdp.send.getMockImplementation()!;
      const busy = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      cdp.send.mockImplementation(async (method, input) => {
        if (
          method === "Runtime.evaluate" &&
          (input as { expression?: string }).expression?.includes("busy()")
        ) {
          busy.resolve();
          await finish.promise;
        }
        return send(method, input);
      });
      const invoke = (operation: "evaluate" | "recordingStart" | "recordingStop", input = {}) =>
        broker
          .invoke({ scope, tabId, operation, input })
          .pipe(Effect.exit, Effect.forkScoped({ startImmediately: true }));
      const evaluate = yield* invoke("evaluate", { expression: "busy()" });
      yield* Effect.promise(() => busy.promise);
      const start = yield* invoke("recordingStart");
      const stop = yield* invoke("recordingStop");
      // Status is answered outside the queue, once the requests sent before it have arrived.
      yield* broker.invoke({ scope, tabId, operation: "status", input: {} });
      finish.resolve();
      yield* Fiber.join(evaluate);
      expect(Exit.isSuccess(yield* Fiber.join(start))).toBe(true);
      expect(Exit.isSuccess(yield* Fiber.join(stop))).toBe(true);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a tab that fails to open leaves no page behind", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker } = yield* ready;
      const openFails = Effect.gen(function* () {
        nextPageSetup = () => {
          throw new Error("Target closed");
        };
        yield* broker
          .invoke<void>({ scope, operation: "open", input: { reuseExistingTab: false } })
          .pipe(Effect.flip);
      });
      yield* openFails;
      expect(contexts.at(-1)!.page.isClosed()).toBe(true);
      expect(contexts.at(-1)!.close).toHaveBeenCalledOnce();
      expect(contexts[0]!.page.isClosed()).toBe(false);
      // One on the Mac stays there; only the connection to it ends.
      desktopRendersNext = true;
      yield* openFails;
      expect(releasedDesktopTabs).toHaveLength(1);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a viewer that fell behind still hears that its page needs a new connection", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, broker } = yield* ready;
      desktopRendersNext = true;
      const opened = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { reuseExistingTab: false, show: false },
      });
      const viewer = yield* browser.attachViewer(viewerInput(opened.tabId!, true));
      stallViewer(viewer, { _tag: "frame", data: Buffer.alloc(0), ack: Effect.void });
      while (desktopDetaches.listenerCount("detach") === 0) yield* Effect.yieldNow;
      desktopDetaches.emit("detach", { threadId: scope.thread.threadId, tabId: opened.tabId });
      while (releasedDesktopTabs.length === 0) yield* Effect.yieldNow;
      const heard = yield* Queue.clear(viewer.output);
      expect(heard.map((output) => output._tag)).toContain("reconnect");
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a viewer that connects while its page crashes hears that it needs a new connection", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, broker } = yield* ready;
      const { tabId } = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { url: "https://example.com/heavy", reuseExistingTab: false, show: false },
      });
      const context = contexts.at(-1)!;
      const connect = context.newCDPSession;
      const connecting = Promise.withResolvers<void>();
      const crashed = Promise.withResolvers<void>();
      context.newCDPSession = async (target) => {
        connecting.resolve();
        await crashed.promise;
        return connect(target);
      };
      const attaching = yield* browser
        .attachViewer(viewerInput(tabId!, true))
        .pipe(Effect.forkScoped);
      yield* Effect.promise(() => connecting.promise);
      context.page.emit("crash");
      // Answered by the page the tab goes on in.
      yield* broker.invoke({ scope, tabId: tabId!, operation: "status", input: {} });
      crashed.resolve();
      const viewer = yield* Fiber.join(attaching);
      expect(yield* Queue.clear(viewer.output)).toContainEqual({ _tag: "reconnect" });
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a desktop page that comes back reconnects without waiting for a viewer", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const manager = yield* Manager.PreviewManager;
      yield* ServerBrowser.ServerBrowser;
      yield* Effect.yieldNow;
      desktopRendersNext = true;
      const opened = yield* manager.open({ threadId: scope.thread.threadId, runtime: "server" });
      while (desktopConnections.length === 0) yield* Effect.yieldNow;
      while (desktopDetaches.listenerCount("detach") === 0) yield* Effect.yieldNow;
      // DevTools opened, then closed: the desktop withdraws the page and returns it.
      desktopDetaches.emit("detach", { threadId: scope.thread.threadId, tabId: opened.tabId });
      while (releasedDesktopTabs.length === 0) yield* Effect.yieldNow;
      desktopDetaches.emit("attach", { threadId: scope.thread.threadId, tabId: opened.tabId });
      // Without a viewer or agent, the server drives the page again, so its URL keeps reaching clients.
      while (desktopConnections.length < 2) yield* Effect.yieldNow;
      expect(desktopConnections).toHaveLength(2);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a page the desktop shows late loads although the server runs the tab itself", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const manager = yield* Manager.PreviewManager;
      yield* ServerBrowser.ServerBrowser;
      yield* Effect.yieldNow;
      const url = "https://example.com/slow";
      const loading = Promise.withResolvers<void>();
      yield* Effect.addFinalizer(() => Effect.sync(() => loading.resolve()));
      nextPageSetup = (page) => {
        page.goto.mockImplementation(() => loading.promise);
      };
      // An agent opened it while nobody looked at the chat, and the page is slow.
      const opened = yield* manager.open({
        threadId: scope.thread.threadId,
        runtime: "server",
        url,
      });
      while (contexts[0]?.page.goto.mock.calls.length !== 1) yield* Effect.yieldNow;
      while (desktopDetaches.listenerCount("attach") === 0) yield* Effect.yieldNow;
      // The person opens the chat: its new webview waits for the server to load the address.
      desktopRendersNext = "navigate";
      desktopDetaches.emit("attach", { threadId: scope.thread.threadId, tabId: opened.tabId });
      while (desktopLoads.length === 0) yield* Effect.yieldNow;
      expect(desktopLoads).toEqual([{ tabId: opened.tabId, url }]);
      // Connecting to that page would send the person's own downloads there to the server's folder.
      expect(desktopConnections).toHaveLength(0);
      expect(contexts[0]!.page.isClosed()).toBe(false);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live(
  "restrictedCaller isolates server browser tabs and profiles from owner tabs, desktop webviews, and pre-share profiles",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const browser = yield* ServerBrowser.ServerBrowser;
        const broker = yield* Broker.PreviewAutomationBroker;
        const manager = yield* Manager.PreviewManager;
        yield* Effect.yieldNow;
        yield* browser.reportProfiles({
          profiles: [{ id: "profile-work", name: "Work", kind: "persistent" }],
          defaultProfileId: "profile-work",
        });

        // 1. Human/owner opens a tab in the same thread (unclaimed / user-driven) with owner profile.
        const ownerTab = yield* manager.open({
          threadId: scope.thread.threadId,
          url: "https://mail.internal.example/inbox",
          runtime: "server",
          profileId: "profile-work",
        });
        // 2. Another thread also has an open tab.
        const otherThreadId = ThreadId.make("thread:other-browser-chat");
        const otherThreadTab = yield* manager.open({
          threadId: otherThreadId,
          url: "https://other.internal.example",
          runtime: "server",
          profileId: "profile-work",
        });
        // 3. Before the chat was shared, the same agent session opened a tab using the owner's Work profile.
        const preShareTab = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          operation: "open",
          input: { reuseExistingTab: false, show: false, url: "https://pre-share.example" },
        });
        expect(preShareTab.tabId).toBeTruthy();

        const restrictedInvoke = <A>(
          operation: Broker.PreviewAutomationInvokeInput["operation"],
          input: unknown,
          tabId?: PreviewTabId,
        ) =>
          broker.invoke<A>({
            scope,
            operation,
            input,
            restrictedCaller: true,
            ...(tabId === undefined ? {} : { tabId }),
          });

        // Restricted status hides owner profiles, owner/human tabs, and pre-share persistent tabs.
        const statusBefore = yield* restrictedInvoke<PreviewAutomationStatus>("status", {});
        expect(statusBefore.tabId).toBeNull();
        expect(statusBefore.url).toBeNull();
        expect(statusBefore.tabs ?? []).toEqual([]);
        expect(statusBefore.defaultProfileId).toBe("incognito");
        expect(statusBefore.profiles).toEqual([
          { id: "incognito", name: "Incognito", incognito: true },
        ]);

        // Restricted caller cannot read or act on ownerTab, preShareTab, or otherThreadTab.
        for (const forbiddenTabId of [
          PreviewTabId.make(ownerTab.tabId),
          PreviewTabId.make(preShareTab.tabId!),
          PreviewTabId.make(otherThreadTab.tabId),
        ]) {
          for (const op of ["snapshot", "evaluate", "navigate", "click"] as const) {
            const payload =
              op === "evaluate"
                ? { expression: "document.cookie" }
                : op === "navigate"
                  ? { url: "https://example.com" }
                  : op === "click"
                    ? { x: 1, y: 1 }
                    : { captureScreenshot: false };
            const failed = yield* restrictedInvoke(op, payload, forbiddenTabId).pipe(Effect.result);
            expect(failed._tag, `${op} on ${forbiddenTabId}`).toBe("Failure");
          }
          const reuseFailed = yield* restrictedInvoke(
            "open",
            { reuseExistingTab: true, show: false },
            forbiddenTabId,
          ).pipe(Effect.result);
          expect(reuseFailed._tag, `open reuse on ${forbiddenTabId}`).toBe("Failure");
        }

        // Restricted caller cannot open with an owner profile.
        const openWork = yield* restrictedInvoke("open", {
          reuseExistingTab: false,
          show: false,
          profileId: "profile-work",
        }).pipe(Effect.result);
        expect(openWork._tag).toBe("Failure");

        // Restricted caller opening without a profile gets an isolated incognito headless context,
        // even when a desktop host is available.
        desktopRendersNext = true;
        const desktopCountBefore = desktopConnections.length;
        const contextsBefore = contextRequests.length;
        const ownIsolated = yield* restrictedInvoke<PreviewAutomationStatus>("open", {
          reuseExistingTab: false,
          show: false,
          url: "http://localhost:3000",
        });
        desktopRendersNext = false;
        expect(ownIsolated.tabId).toBeTruthy();
        expect(desktopConnections.length).toBe(desktopCountBefore);
        expect(contextRequests.slice(contextsBefore)).toEqual([
          { profileId: "incognito", isolated: true },
        ]);
        expect(ownIsolated.profiles).toEqual([
          { id: "incognito", name: "Incognito", incognito: true },
        ]);
        expect(ownIsolated.defaultProfileId).toBe("incognito");
        expect(ownIsolated.tabs).toEqual([
          expect.objectContaining({ tabId: ownIsolated.tabId, ownedByCaller: true }),
        ]);

        // Restricted caller can snapshot and evaluate its own isolated tab.
        const ownTabId = PreviewTabId.make(ownIsolated.tabId!);
        const snap = yield* restrictedInvoke<PreviewAutomationSnapshot>(
          "snapshot",
          { captureScreenshot: false },
          ownTabId,
        );
        expect(snap.url).toBeTruthy();
        const evalRes = yield* restrictedInvoke("evaluate", { expression: "1+1" }, ownTabId);
        expect(evalRes).toBe("evaluated");

        // Once a human takes control of that tab, even restricted reads (snapshot) are refused.
        const viewer = yield* browser.attachViewer({
          threadId: scope.thread.threadId,
          tabId: ownTabId,
          maxWidth: 800,
          maxHeight: 600,
          quality: 80,
          canOperate: true,
        });
        yield* viewer.input({ type: "takeControl" });
        const snapUnderHuman = yield* restrictedInvoke(
          "snapshot",
          { captureScreenshot: false },
          ownTabId,
        ).pipe(Effect.result);
        expect(snapUnderHuman._tag).toBe("Failure");

        // Unrestricted caller still sees Work profile and owner/pre-share tabs.
        const unrestrictedStatus = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          operation: "status",
          input: {},
        });
        expect(unrestrictedStatus.defaultProfileId).toBe("profile-work");
        expect(unrestrictedStatus.tabs?.map((t) => t.tabId)).toEqual(
          expect.arrayContaining([ownerTab.tabId, preShareTab.tabId, ownTabId]),
        );
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect("viewer Back does not return to the tab's initial about:blank", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      const { page, sessions } = contexts[0]!;
      let firstEntryUrl = "about:blank";
      for (const cdp of sessions) {
        const send = cdp.send.getMockImplementation()!;
        cdp.send.mockImplementation(async (method, input) =>
          method === "Page.getNavigationHistory"
            ? {
                currentIndex: 1,
                entries: [{ url: firstEntryUrl }, { url: "http://localhost:5173/" }],
              }
            : send(method, input),
        );
      }

      yield* viewer.input({ type: "history", delta: -1 });
      expect(page.goBack).not.toHaveBeenCalled();

      firstEntryUrl = "http://localhost:5173/start";
      yield* viewer.input({ type: "history", delta: -1 });
      expect(page.goBack).toHaveBeenCalledOnce();
      yield* viewer.input({ type: "releaseControl" });
    }),
  ).pipe(Effect.provide(layer)),
);

const alertDialog = (answered: () => void = () => {}) => ({
  type: () => "alert",
  message: () => "Saved",
  defaultValue: () => "",
  accept: vi.fn(async () => answered()),
  dismiss: vi.fn(async () => answered()),
});

it.live("a late answer from an agent or viewer cannot accept the next identical dialog", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, browser, tabId } = yield* ready;
      const { page, sessions } = contexts[0]!;
      const status = () =>
        broker.invoke<PreviewAutomationStatus>({ scope, tabId, operation: "status", input: {} });
      page.emit("dialog", alertDialog());
      const first = (yield* status()).dialog!;
      sessions[0]!.emit("Page.javascriptDialogClosed");
      const second = alertDialog();
      page.emit("dialog", second);
      const answer = { accept: true, dialogId: first.dialogId };
      const late = yield* broker
        .invoke({ scope, tabId, operation: "dialog", input: answer })
        .pipe(Effect.result);
      expect(second.accept).not.toHaveBeenCalled();
      expect(late._tag).toBe("Failure");
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      yield* viewer.input({ type: "dialog", ...answer });
      expect(second.accept).not.toHaveBeenCalled();
      const shown = (yield* Queue.takeAll(viewer.output)).findLast(
        (event) => event._tag === "control",
      );
      const current = shown?.dialog?.dialogId;
      expect(current).toBeTypeOf("string");
      expect(current).not.toBe(first.dialogId);
      yield* viewer.input({ type: "dialog", accept: true, dialogId: current });
      expect(second.accept).toHaveBeenCalledOnce();
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("an action that opens a dialog answers with it instead of sitting out its timeout", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const page = contexts[0]!.page;
      const keyHandled = Promise.withResolvers<void>();
      const events: string[] = [];
      Object.assign(page, {
        keyboard: {
          press: async () => {
            page.emit("dialog", alertDialog(keyHandled.resolve));
            await keyHandled.promise;
            events.push("key handled");
          },
        },
      });
      const act = (operation: "press" | "evaluate" | "waitFor", input: object) =>
        broker.invoke<void>({ scope, tabId, operation, input });
      const startedAt = yield* Clock.currentTimeMillis;
      yield* act("press", { key: "Enter" });
      expect((yield* Clock.currentTimeMillis) - startedAt).toBeLessThan(5_000);
      const status = () =>
        broker.invoke<PreviewAutomationStatus>({ scope, tabId, operation: "status", input: {} });
      expect((yield* status()).dialog).toMatchObject({ type: "alert", message: "Saved" });
      // The next call hears of the dialog at once; it does not wait in line for it.
      expect(yield* act("evaluate", { expression: "1" }).pipe(Effect.flip)).toMatchObject({
        reason: "dialogPending",
      });
      yield* broker.invoke({ scope, tabId, operation: "dialog", input: { accept: true } });
      yield* act("evaluate", { expression: "1" }).pipe(
        Effect.tap(() => Effect.sync(() => events.push("next action"))),
      );
      expect(events).toEqual(["key handled", "next action"]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a page that asks before it is left reports that dialog to the agent leaving it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const page = contexts[0]!.page;
      const answered = Promise.withResolvers<void>();
      page.goto.mockImplementationOnce(async () => {
        page.emit("dialog", { ...alertDialog(answered.resolve), type: () => "beforeunload" });
        await answered.promise;
      });
      const left = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "navigate",
        input: { url: "https://example.com/next" },
      });
      expect(left.dialog).toMatchObject({ type: "beforeunload" });
      answered.resolve();
    }),
  ).pipe(Effect.provide(layer)),
);

/** A page stuck in a busy loop: nothing on it answers until its script is stopped. */
const freeze = (context: ReturnType<typeof makeContext>) => {
  const running = Promise.withResolvers<void>();
  const holdsInput = Promise.withResolvers<void>();
  for (const session of context.sessions) {
    const send = session.send.getMockImplementation()!;
    session.send.mockImplementation(async (method, input) => {
      if (method === "Runtime.terminateExecution") running.resolve();
      if (method.startsWith("Input.")) holdsInput.resolve();
      if (/^(?:Runtime\.evaluate|Input\.|Page\.captureScreenshot)/.test(method))
        await running.promise;
      return send(method, input);
    });
  }
  const load = context.page.goto.getMockImplementation()!;
  context.page.goto.mockImplementation(async (url) => {
    await running.promise;
    await load(url);
    context.page.emit("framenavigated", context.page);
  });
  context.page.reload.mockImplementation(async () => {
    await running.promise;
    context.page.emit("framenavigated", context.page);
  });
  context.page.title.mockImplementation(async () => {
    await running.promise;
    return "test page";
  });
  return { thaw: () => running.resolve(), holdsInput: holdsInput.promise };
};

it.live("a person can reload a page that froze under their pointer", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      const page = contexts[0]!.page;
      const { thaw } = freeze(contexts[0]!);
      yield* Effect.addFinalizer(() => Effect.sync(thaw));
      const move = (x: number) => viewer.input({ type: "mouse", action: "move", x, y: 1 });
      yield* Effect.forEach([1, 2, 3], (x) => move(x).pipe(Effect.forkScoped));
      yield* Effect.yieldNow;
      yield* viewer.input({ type: "reload" }).pipe(Effect.timeout("5 seconds"));
      expect(page.reload).toHaveBeenCalledTimes(1);
      const moves = contexts[0]!.sessions.flatMap((session) =>
        session.send.mock.calls.filter(([method]) => method === "Input.dispatchMouseEvent"),
      );
      // Steps the pointer took while nothing answered are not replayed; its last place is.
      expect(moves.map(([, input]) => (input as { x: number }).x)).toEqual([1, 3]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a viewer can leave a frozen page, and the next one still gets its controls", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const first = yield* Scope.make();
      const viewer = yield* browser
        .attachViewer(viewerInput(tabId, true))
        .pipe(Scope.provide(first));
      yield* viewer.input({ type: "takeControl" });
      const { thaw, holdsInput } = freeze(contexts[0]!);
      yield* Effect.addFinalizer(() => Effect.sync(thaw));
      yield* viewer.input({ type: "mouse", action: "move", x: 1, y: 1 }).pipe(Effect.forkScoped);
      yield* Effect.promise(() => holdsInput);
      yield* Scope.close(first, Exit.void).pipe(Effect.timeout("5 seconds"));
      const next = yield* browser
        .attachViewer(viewerInput(tabId, true))
        .pipe(Effect.timeout("5 seconds"));
      yield* next.input({ type: "takeControl" }).pipe(Effect.forkScoped);
      let shown = yield* Queue.take(next.output);
      while (shown._tag !== "control" || shown.controller !== "you")
        shown = yield* Queue.take(next.output);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("an agent hears that a page is frozen, and navigating frees it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const { thaw } = freeze(contexts[0]!);
      yield* Effect.addFinalizer(() => Effect.sync(thaw));
      Object.assign(contexts[0]!.page, {
        keyboard: { press: () => new Promise<never>(() => {}) },
      });
      const failed = yield* broker
        .invoke<void>({
          scope,
          tabId,
          operation: "press",
          input: { key: "Enter" },
          timeoutMs: 4_400,
        })
        .pipe(Effect.flip);
      expect(failed.message).toContain("frozen");
      expect(failed.message).toContain("preview_navigate");
      // The tab itself still answers, without its title.
      expect(
        yield* broker.invoke({ scope, tabId, operation: "status", input: {}, timeoutMs: 2_000 }),
      ).toMatchObject({ available: true, title: null });
      expect(
        yield* broker.invoke({
          scope,
          tabId,
          operation: "navigate",
          input: { url: "https://example.com/next" },
          timeoutMs: 5_000,
        }),
      ).toMatchObject({ url: "https://example.com/next", title: "test page" });
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a frozen tab and a starting tab hold up no other tab's changes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      const { threadId } = scope.thread;
      const other = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { reuseExistingTab: false, show: false },
      });
      // One tab is busy with a call that never ends, another one is still starting.
      contexts[0]!.page.goto.mockImplementationOnce(() => new Promise<never>(() => {}));
      yield* broker
        .invoke<void>({
          scope,
          tabId,
          operation: "navigate",
          input: { url: "https://example.com/stuck" },
        })
        .pipe(Effect.ignore, Effect.forkScoped);
      yield* Effect.yieldNow;
      yield* manager.adjust({ threadId, tabId, colorScheme: "dark" });
      contextGate = Promise.withResolvers<void>();
      yield* Effect.addFinalizer(() => Effect.sync(() => contextGate?.resolve()));
      yield* manager.open({ threadId, runtime: "server" });

      const emulated = Promise.withResolvers<void>();
      contexts[1]!.page.emulateMedia.mockImplementation(async () => emulated.resolve());
      yield* manager.adjust({ threadId, tabId: other.tabId!, colorScheme: "dark" });
      yield* Effect.promise(() => emulated.promise).pipe(Effect.timeout("2 seconds"));
      const closed = new Promise<void>((resolve) => contexts[1]!.page.on("close", () => resolve()));
      yield* manager.close({ threadId, tabId: other.tabId! });
      yield* Effect.promise(() => closed).pipe(Effect.timeout("2 seconds"));
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a file picker closes when its page is left", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, browser, tabId } = yield* ready;
      const page = contexts[0]!.page;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      let left = false;
      yield* Effect.promise(() =>
        page.emitAsync("filechooser", {
          isMultiple: () => false,
          element: () => ({
            getAttribute: async () => "",
            evaluate: async () => {
              if (left) throw new Error("Execution context was destroyed");
              return false;
            },
          }),
          setFiles: async () => {},
        }),
      );
      const chooser = () =>
        broker
          .invoke<PreviewAutomationStatus>({ scope, tabId, operation: "status", input: {} })
          .pipe(Effect.map((status) => status.fileChooser));
      // A route change inside the page keeps its picker.
      yield* Effect.promise(() => page.emitAsync("framenavigated", page));
      expect(yield* chooser()).not.toBeNull();
      left = true;
      page.emit("framenavigated", page);
      let closed = yield* Queue.take(viewer.output);
      while (closed._tag !== "fileChooserClosed") closed = yield* Queue.take(viewer.output);
      expect(yield* chooser()).toBeNull();
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a tab whose page crashed loads it again, until it keeps crashing", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, browser } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      const url = "https://example.com/heavy";
      const opened = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { url, reuseExistingTab: false, show: false },
      });
      const tabId = PreviewTabId.make(opened.tabId!);
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      const page = contexts.at(-1)!.page;
      // The agent's call was under way when the page went.
      const underWay = Promise.withResolvers<void>();
      page.ariaSnapshot.mockImplementationOnce(() => {
        underWay.resolve();
        return new Promise((_, reject) =>
          page.on("crash", () => reject(new Error("Target crashed"))),
        );
      });
      const reading = yield* broker
        .invoke<void>({ scope, tabId, operation: "snapshot", input: { captureScreenshot: false } })
        .pipe(Effect.flip, Effect.forkScoped);
      yield* Effect.promise(() => underWay.promise);
      page.emit("crash");
      expect((yield* Fiber.join(reading)).message).toContain("the page crashed");

      let end = yield* Queue.take(viewer.output);
      while (end._tag !== "reconnect" && end._tag !== "gone")
        end = yield* Queue.take(viewer.output);
      expect(end._tag).toBe("reconnect");
      const status = broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });
      expect(yield* status).toMatchObject({ tabId, url, control: { ownedByCaller: true } });
      expect(contexts.at(-1)!.page).not.toBe(page);

      for (let crash = 2; crash <= 4; crash += 1) {
        contexts.at(-1)!.page.emit("crash");
        if (crash < 4) expect(yield* status).toMatchObject({ tabId, url });
      }
      const closed = yield* status.pipe(Effect.flip);
      expect(closed._tag).toBe("PreviewAutomationTabNotFoundError");
      const { sessions } = yield* manager.list({ threadId: scope.thread.threadId });
      expect(sessions.map((session) => session.tabId)).not.toContain(tabId);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a tab whose page crashed goes back to its whole address, also from an error page", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker } = yield* ready;
      const long = `https://example.com/?state=${"x".repeat(3_000)}`;
      yield* broker.invoke({
        scope,
        operation: "open",
        input: { url: long, reuseExistingTab: false, show: false },
      });
      /** Where the tab goes once its page crashed. */
      const addressAfterCrash = () =>
        Effect.promise(async () => {
          const { page } = contexts.at(-1)!;
          page.emit("crash");
          return vi.waitFor(() => {
            expect(contexts.at(-1)!.page).not.toBe(page);
            expect(contexts.at(-1)!.page.goto).toHaveBeenCalledOnce();
            return contexts.at(-1)!.page.goto.mock.calls[0]![0];
          });
        });
      expect(yield* addressAfterCrash()).toBe(long);

      // The dev server was down: Chrome shows its own error page at an address of its own.
      const down = "http://localhost:3000/";
      const request = {
        isNavigationRequest: () => true,
        frame: (): unknown => undefined,
        url: () => down,
        method: () => "GET",
        failure: () => ({ errorText: "net::ERR_CONNECTION_REFUSED" }),
      };
      nextPageSetup = (page) => {
        request.frame = () => page;
        page.goto.mockImplementationOnce(async () => {
          page.emit("request", request);
          page.url = () => "chrome-error://chromewebdata/";
          page.emit("requestfailed", request);
          throw new Error("page.goto: net::ERR_CONNECTION_REFUSED");
        });
      };
      const opened = yield* broker
        .invoke<void>({
          scope,
          operation: "open",
          input: { url: down, reuseExistingTab: false, show: false },
        })
        .pipe(Effect.exit);
      expect(Exit.isFailure(opened)).toBe(true);
      expect(yield* addressAfterCrash()).toBe(down);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a page that crashes every few seconds is not loaded again for ever", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      const opened = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { url: "https://example.com/leak", reuseExistingTab: false, show: false },
      });
      const clock = vi.spyOn(Date, "now");
      yield* Effect.addFinalizer(() => Effect.sync(() => clock.mockRestore()));
      let now = yield* Clock.currentTimeMillis;
      const open = manager
        .list({ threadId: scope.thread.threadId })
        .pipe(Effect.map(({ sessions }) => sessions.some(({ tabId }) => tabId === opened.tabId)));
      const loads = contexts.length;
      for (let crash = 0; crash < 20 && (yield* open); crash += 1) {
        now += 15_000;
        clock.mockReturnValue(now);
        contexts.at(-1)!.page.emit("crash");
        yield* Effect.sleep(20);
      }
      expect(yield* open).toBe(false);
      expect(contexts.length - loads).toBe(3);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a tab that loads again after a crash is still there for the agent that asks", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker } = yield* ready;
      const url = "https://example.com/again";
      const opened = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { url, reuseExistingTab: false, show: false },
      });
      const gate = Promise.withResolvers<void>();
      yield* Effect.addFinalizer(() => Effect.sync(() => gate.resolve()));
      contextGate = gate;
      contexts.at(-1)!.page.emit("crash");
      yield* Effect.sleep(20);
      const asked = yield* Effect.forEach(
        [{}, { tabId: PreviewTabId.make(opened.tabId!) }],
        (tab) =>
          broker
            .invoke<PreviewAutomationStatus>({ scope, ...tab, operation: "status", input: {} })
            .pipe(Effect.forkScoped({ startImmediately: true })),
      );
      yield* Effect.sleep(20);
      gate.resolve();
      for (const status of asked)
        expect(yield* Fiber.join(status)).toMatchObject({ available: true, tabId: opened.tabId });
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("tabs load again when Chrome itself dies, and end when their page closes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, browser } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      const urls = ["https://example.com/one", "https://example.com/two"];
      const tabs = yield* Effect.forEach(urls, (url) =>
        broker
          .invoke<PreviewAutomationStatus>({
            scope,
            operation: "open",
            input: { url, reuseExistingTab: false, show: false },
          })
          .pipe(Effect.map((opened) => PreviewTabId.make(opened.tabId!))),
      );
      const viewers = yield* Effect.forEach(tabs, (tabId) =>
        browser.attachViewer(viewerInput(tabId, true)),
      );
      const end = (viewer: ServerBrowser.ServerBrowserViewer) =>
        Effect.gen(function* () {
          let item = yield* Queue.take(viewer.output);
          while (item._tag !== "reconnect" && item._tag !== "gone")
            item = yield* Queue.take(viewer.output);
          return item._tag;
        });
      const shown = contexts.slice(-2);
      // The agent's call was under way when Chrome went.
      const page = shown[0]!.page;
      const underWay = Promise.withResolvers<void>();
      page.ariaSnapshot.mockImplementationOnce(() => {
        underWay.resolve();
        return new Promise((_, reject) =>
          page.on("close", () => setImmediate(() => reject(new Error("Target closed")))),
        );
      });
      const reading = yield* broker
        .invoke<void>({
          scope,
          tabId: tabs[0]!,
          operation: "snapshot",
          input: { captureScreenshot: false },
        })
        .pipe(Effect.flip, Effect.forkScoped);
      yield* Effect.promise(() => underWay.promise);
      yield* Effect.promise(async () => {
        await Promise.all(shown.map((context) => context.close()));
        for (const context of shown) deadContexts.add(context);
      });
      expect((yield* Fiber.join(reading)).message).toContain("the page crashed");
      expect(yield* Effect.forEach(viewers, end)).toEqual(["reconnect", "reconnect"]);
      for (const [index, tabId] of tabs.entries()) {
        const status = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "status",
          input: {},
        });
        expect(status).toMatchObject({ tabId, url: urls[index] });
      }

      // A page that closes itself still ends its tab.
      const viewer = yield* browser.attachViewer(viewerInput(tabs[1]!, true));
      yield* Effect.promise(() => contexts.at(-1)!.page.close());
      expect(yield* end(viewer)).toBe("gone");
      const { sessions } = yield* manager.list({ threadId: scope.thread.threadId });
      expect(sessions.map((session) => session.tabId)).toContain(tabs[0]);
      expect(sessions.map((session) => session.tabId)).not.toContain(tabs[1]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a private tab keeps its own storage when its page crashed", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker } = yield* ready;
      const opened = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { url: "https://example.com/private", reuseExistingTab: false, show: false },
        restrictedCaller: true,
      });
      const context = contexts.at(-1)!;
      const asked = contextRequests.length;
      context.page.emit("crash");
      yield* broker.invoke({
        scope,
        tabId: PreviewTabId.make(opened.tabId!),
        operation: "status",
        input: {},
        restrictedCaller: true,
      });
      expect(contextRequests.slice(asked)).toEqual([contextRequests[asked - 1]]);
      expect(contextRequests[asked - 1]).toMatchObject({ isolated: true });
      expect(context.close).not.toHaveBeenCalled();
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a page that crashes while its tab opens does not leave the tab waiting for it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker } = yield* ready;
      // Nothing the tab still asks of a crashed page is answered until the page closes.
      nextPageSetup = (page) => {
        const closed = new Promise<never>((_, reject) =>
          page.on("close", () => reject(new Error("Target closed"))),
        );
        page.setViewportSize.mockImplementationOnce(() => closed);
        page.emit("crash");
      };
      const open = broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { url: "https://example.com/", reuseExistingTab: false, show: false },
      });
      yield* open.pipe(Effect.flip, Effect.timeout("2 seconds"));
      expect(yield* open).toMatchObject({ url: "https://example.com/" });
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("opening a page that is slow to answer returns the tab, still loading", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const page = contexts[0]!.page;
      const slow = () =>
        page.goto.mockImplementationOnce(async () => {
          page.emit("request", {
            isNavigationRequest: () => true,
            frame: () => page,
            url: () => "http://localhost:3000/",
          });
          throw Object.assign(new Error("page.goto: Timeout 15000ms exceeded."), {
            name: "TimeoutError",
          });
        });
      slow();
      expect(
        yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "open",
          input: { url: "http://localhost:3000/", show: false },
        }),
      ).toMatchObject({ tabId, loading: true });
      slow();
      const failed = yield* broker
        .invoke<void>({
          scope,
          tabId,
          operation: "navigate",
          input: { url: "http://localhost:3000/" },
        })
        .pipe(Effect.flip);
      expect(failed.message).toContain("still be loading");
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a crashed page never reloads a non-web URL", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, browser } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      const opened = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { url: "https://example.com/start", reuseExistingTab: false, show: false },
      });
      const tabId = PreviewTabId.make(opened.tabId!);
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      const page = contexts.at(-1)!.page;
      // Simulate the crashed page reporting a non-web URL.
      vi.spyOn(page, "url").mockReturnValue("file:///etc/passwd");
      const beforeContexts = contexts.length;
      page.emit("crash");
      let end = yield* Queue.take(viewer.output);
      while (end._tag !== "reconnect" && end._tag !== "gone")
        end = yield* Queue.take(viewer.output);
      expect(end._tag).toBe("gone");
      const newPages = contexts.slice(beforeContexts).map((entry) => entry.page);
      for (const nextPage of newPages) {
        expect(nextPage.goto).not.toHaveBeenCalledWith(
          expect.stringMatching(/^file:/i),
          expect.anything(),
        );
      }
      const { sessions } = yield* manager.list({ threadId: scope.thread.threadId });
      expect(sessions.map((session) => session.tabId)).not.toContain(tabId);
    }),
  ).pipe(Effect.provide(layer)),
);

const restartFixture = Layer.merge(
  ServerConfig.layerTest(process.cwd(), { prefix: "reopened-tabs-" }),
  Sqlite.layerMemory,
).pipe(Layer.provideMerge(NodeServices.layer));
const restart = ServerBrowser.layer.pipe(
  Layer.provideMerge(services),
  Layer.provide(ServerBrowserTabs.layer),
);
const chat = scope.thread.threadId;
const persisted = { threadId: chat, runtime: "server", profileId: "default" } as const;
const agentTab = {
  ...persisted,
  automationOwner: Broker.previewAgentSessionId(scope),
  url: "https://agent.test/",
  reveal: false,
};
const seedTabs = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO orchestration_v2_projection_threads
    (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
    VALUES (${chat}, 'project', 'Fixture', 'codex', 'full-access', 'default', '2026-01-01', '2026-01-01', '{}')`;
  return yield* Manager.make.pipe(Effect.provide(ServerBrowserTabs.layer));
});

it.live("status, denied actions and closing a restored tab never start a browser", () =>
  Effect.gen(function* () {
    const first = yield* seedTabs;
    const reader = yield* first.open({ ...persisted, url: "https://reader.test/" });
    const agent = yield* first.open(agentTab);
    yield* Effect.gen(function* () {
      const broker = yield* Broker.PreviewAutomationBroker;
      const manager = yield* Manager.PreviewManager;
      yield* Effect.yieldNow;
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "status",
        input: {},
      });
      expect(status).toMatchObject({
        tabId: agent.tabId,
        url: agentTab.url,
        control: { owner: "agent", ownedByCaller: true },
        tabs: [
          { tabId: reader.tabId, owner: "unclaimed", ownedByCaller: false },
          { tabId: agent.tabId, owner: "agent", ownedByCaller: true },
        ],
      });
      expect(
        yield* broker.invoke({ scope, operation: "status", input: {}, restrictedCaller: true }),
      ).toMatchObject({ tabId: null });
      yield* broker
        .invoke<void>({
          scope: asSession("other"),
          tabId: agent.tabId,
          operation: "evaluate",
          input: { expression: "1" },
        })
        .pipe(Effect.flip);
      yield* broker
        .invoke<void>({
          scope,
          restrictedCaller: true,
          tabId: reader.tabId,
          operation: "snapshot",
          input: {},
        })
        .pipe(Effect.flip);
      yield* broker.invoke({ scope, tabId: agent.tabId, operation: "close", input: {} });
      expect((yield* manager.list({ threadId: chat })).sessions.map((s) => s.tabId)).toEqual([
        reader.tabId,
      ]);
      expect(contextRequests).toEqual([]);
    }).pipe(Effect.provide(restart));
  }).pipe(Effect.provide(restartFixture)),
);

it.live("keeps computer paths out of browser startup messages in shared chats", () =>
  Effect.gen(function* () {
    const broker = yield* Broker.PreviewAutomationBroker;
    yield* Effect.yieldNow;
    const open = (restrictedCaller: boolean) =>
      Effect.flip(
        broker.invoke<void>({
          scope,
          restrictedCaller,
          operation: "open",
          input: { reuseExistingTab: false, show: false },
        }),
      );
    contextFailure = PreviewBrowserHost.startFailure(
      new Error("[pid=71][err] Could not open /fixture/browser at host.example.test"),
    );
    const shared = yield* open(true);
    expect(shared.message).not.toContain("/fixture");
    expect(shared.message).not.toContain("host.example.test");
    expect(shared.message).toContain("browser");
    expect((yield* open(false)).message).toContain("Could not open /fixture/browser");
    contextFailure = new PreviewBrowser.PreviewBrowserInstallingError({
      downloadedBytes: 2000,
      totalBytes: 4000,
      unpacking: false,
    });
    expect((yield* open(true)).message).toContain("installing its browser");
  }).pipe(Effect.provide(layer)),
);

it.live("stops retrying a full disk while opening the profile after installation", () =>
  Effect.gen(function* () {
    const agent = yield* (yield* seedTabs).open(agentTab);
    yield* Effect.gen(function* () {
      const browser = yield* ServerBrowser.ServerBrowser;
      const broker = yield* Broker.PreviewAutomationBroker;
      yield* Effect.yieldNow;
      contextFailure = Object.assign(new Error("mkdir /fixture/profile"), { code: "ENOSPC" });
      const failure = yield* Effect.flip(browser.attachViewer(viewerInput(agent.tabId, false)));
      expect(failure).toMatchObject({ _tag: "ServerBrowserLaunchError", explained: true });
      expect(failure.message).toContain("The disk is full");
      const opened = yield* Effect.flip(
        broker.invoke<void>({
          scope,
          operation: "open",
          input: { reuseExistingTab: false, show: false },
        }),
      );
      expect(opened.message).toContain("The disk is full");
      expect(opened.message).not.toContain("/fixture");
    }).pipe(Effect.scoped, Effect.provide(restart));
  }).pipe(Effect.provide(restartFixture)),
);

it.live("tells an agent why the browser did not start, for a new tab and a restored one", () =>
  Effect.gen(function* () {
    const agent = yield* (yield* seedTabs).open(agentTab);
    yield* Effect.gen(function* () {
      const broker = yield* Broker.PreviewAutomationBroker;
      yield* Effect.yieldNow;
      contextFailure = new PreviewBrowser.PreviewBrowserInstallError({
        detail: "The disk is full.",
      });
      const calls = [
        broker.invoke<void>({
          scope,
          operation: "open",
          input: { reuseExistingTab: false, show: false },
        }),
        broker.invoke<void>({
          scope,
          tabId: agent.tabId,
          operation: "evaluate",
          input: { expression: "1" },
        }),
      ];
      for (const call of calls) {
        expect((yield* Effect.flip(call)).message).toContain(
          "SSHCode could not install its browser: The disk is full. Try again.",
        );
      }
    }).pipe(Effect.provide(restart));
  }).pipe(Effect.provide(restartFixture)),
);

it.live("a viewer and an agent share one reload, and the agent waits for it", () =>
  Effect.gen(function* () {
    const first = yield* seedTabs;
    const agent = yield* first.open(agentTab);
    const reader = yield* first.open({ ...persisted, url: "https://reader.test/" });
    yield* Effect.gen(function* () {
      const browser = yield* ServerBrowser.ServerBrowser;
      const broker = yield* Broker.PreviewAutomationBroker;
      const committed = Promise.withResolvers<void>();
      yield* Effect.addFinalizer(() => Effect.sync(() => committed.resolve()));
      nextPageSetup = (page) => {
        const navigate = page.goto.getMockImplementation()!;
        page.goto.mockImplementationOnce(async (url) => {
          await committed.promise;
          return navigate(url);
        });
      };
      yield* Effect.yieldNow;
      const viewer = yield* browser.attachViewer(viewerInput(agent.tabId, true));
      const page = contexts[0]!.page;
      expect(page.goto).toHaveBeenCalledTimes(1);
      expect(page.goto.mock.calls[0]?.[0]).toBe(agentTab.url);
      const notices: string[] = [];
      const observe = broker.invoke<PreviewAutomationSnapshot>({
        scope,
        tabId: agent.tabId,
        operation: "snapshot",
        input: { captureScreenshot: false },
        onReload: () => notices.push("reload"),
      });
      const observing = yield* observe.pipe(Effect.forkScoped);
      yield* broker.invoke({ scope, tabId: reader.tabId, operation: "status", input: {} });
      expect(page.ariaSnapshot).not.toHaveBeenCalled();
      committed.resolve();
      expect((yield* Fiber.join(observing)).url).toBe(agentTab.url);
      yield* observe;
      expect(notices).toEqual(["reload"]);
      yield* broker.invoke({
        scope: asSession("reader"),
        tabId: agent.tabId,
        operation: "snapshot",
        input: { captureScreenshot: false },
        onReload: () => notices.push("reader"),
      });
      expect(notices).toEqual(["reload", "reader"]);
      expect(contextRequests).toEqual([{ profileId: "default", isolated: false }]);
      expect(page.goto).toHaveBeenCalledTimes(1);
      yield* viewer.input({ type: "takeControl" });
    }).pipe(Effect.scoped, Effect.provide(restart));
    const third = yield* Manager.make.pipe(Effect.provide(ServerBrowserTabs.layer));
    expect((yield* third.list({ threadId: chat })).sessions).toHaveLength(2);
  }).pipe(Effect.provide(restartFixture)),
);

it.live("a form page stays on hold across a restart until the person reloads with GET", () =>
  Effect.gen(function* () {
    yield* seedTabs;
    const url = "https://store.test/receipt";
    const tabId = yield* Effect.gen(function* () {
      const manager = yield* Manager.PreviewManager;
      const browser = yield* ServerBrowser.ServerBrowser;
      yield* Effect.yieldNow;
      const { tabId } = yield* manager.open(persisted);
      yield* browser.attachViewer(viewerInput(tabId, true));
      const page = contexts[0]!.page;
      const events = yield* manager.subscribeEvents;
      page.emit("request", {
        method: () => "POST",
        frame: () => page,
        isNavigationRequest: () => true,
        url: () => url,
      });
      page.url = () => url;
      page.emit("framenavigated", page);
      page.emit("load");
      for (;;) {
        const e = yield* PubSub.take(events);
        if (e.type === "navigated" && e.snapshot.navStatus._tag === "Success") break;
      }
      return tabId;
    }).pipe(Effect.scoped, Effect.provide(restart));
    yield* Effect.gen(function* () {
      const manager = yield* Manager.PreviewManager;
      expect((yield* manager.list({ threadId: chat })).sessions[0]?.navStatus).toMatchObject({
        _tag: "LoadFailed",
        url,
        description: expect.stringContaining("Reload"),
      });
      const browser = yield* ServerBrowser.ServerBrowser;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      const broker = yield* Broker.PreviewAutomationBroker;
      yield* Effect.yieldNow;
      expect(yield* broker.invoke({ scope, tabId, operation: "status", input: {} })).toMatchObject({
        tabId,
        url,
      });
      const refused = yield* broker
        .invoke<void>({ scope, tabId, operation: "evaluate", input: { expression: "1" } })
        .pipe(Effect.flip);
      expect(refused.message).toContain("A person must reload");
      const page = contexts.at(-1)!.page;
      expect(page.goto).not.toHaveBeenCalled();
      yield* viewer.input({ type: "takeControl" });
      yield* viewer.input({ type: "reload" });
      expect(page.goto.mock.calls.map(([url]) => url)).toEqual([url]);
      expect(page.reload).not.toHaveBeenCalled();
    }).pipe(Effect.scoped, Effect.provide(restart));
  }).pipe(Effect.provide(restartFixture)),
);

it.live("opening a new agent tab leaves the person's last status tab asleep", () =>
  Effect.gen(function* () {
    const first = yield* seedTabs;
    const reader = yield* first.open({ ...persisted, url: "https://reader.test/" });
    yield* Effect.gen(function* () {
      const broker = yield* Broker.PreviewAutomationBroker;
      yield* Effect.yieldNow;
      yield* broker.invoke({ scope, operation: "status", input: {} });
      const opened = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { url: agentTab.url, profileId: "default", show: false },
      });
      expect(opened.tabId).not.toBe(reader.tabId);
      expect(contexts.flatMap(({ page }) => page.goto.mock.calls.map(([url]) => url))).toEqual([
        agentTab.url,
      ]);
    }).pipe(Effect.provide(restart));
  }).pipe(Effect.provide(restartFixture)),
);

it.live("an agent changing the destination does not visit the old address first", () =>
  Effect.gen(function* () {
    const first = yield* seedTabs;
    const agent = yield* first.open(agentTab);
    yield* Effect.gen(function* () {
      const broker = yield* Broker.PreviewAutomationBroker;
      yield* Effect.yieldNow;
      const url = "https://next.test/";
      let notices = 0;
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "navigate",
        tabId: agent.tabId,
        input: { url },
        onReload: () => {
          notices++;
        },
      });
      expect(status).toMatchObject({ tabId: agent.tabId, url });
      expect(contexts[0]!.page.goto.mock.calls.map(([url]) => url)).toEqual([url]);
      expect(notices).toBe(0);
    }).pipe(Effect.provide(restart));
  }).pipe(Effect.provide(restartFixture)),
);

it.live("restored agent tabs count as open until closed or idle, without starting Chrome", () =>
  Effect.gen(function* () {
    const first = yield* seedTabs;
    for (let i = 0; i < 8; i++) yield* first.open(agentTab);
    yield* Effect.gen(function* () {
      const broker = yield* Broker.PreviewAutomationBroker;
      yield* Effect.yieldNow;
      const open = broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { reuseExistingTab: false, show: false },
      });
      expect(yield* Effect.flip(open)).toMatchObject({ reason: "tabLimit" });
      expect(contextRequests).toEqual([]);
      const later = (yield* Clock.currentTimeMillis) + 31 * 60 * 1000;
      const clock = vi.spyOn(Date, "now").mockReturnValue(later);
      yield* Effect.addFinalizer(() => Effect.sync(() => clock.mockRestore()));
      const tab = yield* open;
      const manager = yield* Manager.PreviewManager;
      expect((yield* manager.list({ threadId: chat })).sessions.map((s) => s.tabId)).toEqual([
        tab.tabId,
      ]);
      expect(contextRequests).toHaveLength(1);
    }).pipe(Effect.provide(restart));
  }).pipe(Effect.provide(restartFixture)),
);

it.live(
  "reopening an agent tab at the same address keeps its saved profile before any client reports",
  () =>
    Effect.gen(function* () {
      const first = yield* seedTabs;
      const agent = yield* first.open({ ...agentTab, profileId: "work" });
      yield* Effect.gen(function* () {
        const broker = yield* Broker.PreviewAutomationBroker;
        yield* Effect.yieldNow;
        const notices: string[] = [];
        const opened = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          tabId: agent.tabId,
          operation: "open",
          input: { url: agentTab.url, profileId: "work", show: false },
          onReload: () => notices.push("reload"),
        });
        expect(opened).toMatchObject({ tabId: agent.tabId, url: agentTab.url });
        expect(contextRequests).toEqual([{ profileId: "work", isolated: false }]);
        expect(contexts[0]!.page.goto.mock.calls.map(([url]) => url)).toEqual([agentTab.url]);
        expect(notices).toEqual(["reload"]);
      }).pipe(Effect.provide(restart));
    }).pipe(Effect.provide(restartFixture)),
);

it.live("navigating a restored tab back to its saved address reports a single reload", () =>
  Effect.gen(function* () {
    const first = yield* seedTabs;
    const agent = yield* first.open(agentTab);
    yield* Effect.gen(function* () {
      const broker = yield* Broker.PreviewAutomationBroker;
      yield* Effect.yieldNow;
      let notices = 0;
      yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId: agent.tabId,
        operation: "navigate",
        input: { url: agentTab.url },
        onReload: () => {
          notices++;
        },
      });
      expect(contexts[0]!.page.goto.mock.calls.map(([url]) => url)).toEqual([agentTab.url]);
      expect(notices).toBe(1);
    }).pipe(Effect.provide(restart));
  }).pipe(Effect.provide(restartFixture)),
);

it.live("a restored tab that crashes after navigating does not report its pre-restart URL", () =>
  Effect.gen(function* () {
    const first = yield* seedTabs;
    const agent = yield* first.open(agentTab);
    yield* Effect.gen(function* () {
      const broker = yield* Broker.PreviewAutomationBroker;
      yield* Effect.yieldNow;
      const movedUrl = "https://moved.test/";
      yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId: agent.tabId,
        operation: "navigate",
        input: { url: movedUrl },
      });
      contextGate = Promise.withResolvers<void>();
      contexts[0]!.page.emit("crash");
      yield* Effect.yieldNow;
      const statusFiber = yield* broker
        .invoke<PreviewAutomationStatus>({
          scope,
          tabId: agent.tabId,
          operation: "status",
          input: {},
        })
        .pipe(Effect.forkScoped);
      yield* Effect.sleep("20 millis");
      const gate = contextGate;
      contextGate = null;
      gate.resolve();
      const status = yield* Fiber.join(statusFiber);
      expect(status.url).toBe(movedUrl);
    }).pipe(Effect.provide(restart), Effect.scoped);
  }).pipe(Effect.provide(restartFixture)),
);

it.live(
  "hard reload on a restored form tab loads the saved URL instead of reloading about:blank",
  () =>
    Effect.gen(function* () {
      const first = yield* seedTabs;
      const formUrl = "https://shop.test/order";
      const tab = yield* first.open({ ...persisted, url: formUrl, manualReload: true });
      yield* Effect.gen(function* () {
        const serverBrowser = yield* ServerBrowser.ServerBrowser;
        const manager = yield* Manager.PreviewManager;
        yield* Effect.yieldNow;
        yield* serverBrowser.attachViewer({
          threadId: chat,
          tabId: tab.tabId,
          maxWidth: 800,
          maxHeight: 600,
          quality: 80,
          canOperate: true,
        });
        expect(contexts[0]!.page.goto).not.toHaveBeenCalled();
        yield* manager.adjust({ threadId: chat, tabId: tab.tabId, hardReload: true });
        yield* Effect.sleep("20 millis");
        expect(contexts[0]!.page.goto.mock.calls.map(([url]) => url)).toEqual([formUrl]);
      }).pipe(Effect.provide(restart), Effect.scoped);
    }).pipe(Effect.provide(restartFixture)),
);

it.live("a popup whose requests check throws synchronously frees its tab slot", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker } = yield* ready;
      for (let count = 1; count < 7; count += 1)
        yield* broker.invoke({
          scope,
          operation: "open",
          input: { reuseExistingTab: false, show: false },
        });
      const broken = makeContext();
      broken.page.requests = () => {
        throw new Error("popup destroyed");
      };
      yield* Effect.promise(() =>
        contexts[0]!.page.emitAsync("popup", broken.page).catch(() => undefined),
      );
      const eighth = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { reuseExistingTab: false, show: false },
      });
      expect(eighth.tabId).toBeTruthy();
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a failed browser launch does not leave an orphan session behind", () =>
  Effect.gen(function* () {
    yield* seedTabs;
    yield* Effect.gen(function* () {
      const broker = yield* Broker.PreviewAutomationBroker;
      const manager = yield* Manager.PreviewManager;
      yield* Effect.yieldNow;
      contextFailure = new Error("Launch failed");
      yield* Effect.flip(
        broker.invoke<PreviewAutomationStatus>({
          scope,
          operation: "open",
          input: { url: "https://orphan.test/", profileId: "default", show: false },
        }),
      );
      contextFailure = null;
      yield* Effect.yieldNow;
      expect((yield* manager.list({ threadId: chat })).sessions).toEqual([]);
    }).pipe(Effect.provide(restart));
  }).pipe(Effect.provide(restartFixture)),
);
