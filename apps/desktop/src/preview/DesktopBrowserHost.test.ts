// @effect-diagnostics nodeBuiltinImport:off - Stands in for an Electron debugger.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import { DesktopBrowserEvent } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as NodeEvents from "node:events";

import * as DesktopBrowserHost from "./DesktopBrowserHost.ts";

const decodeEvent = Schema.decodeUnknownSync(Schema.fromJsonString(DesktopBrowserEvent));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeCdpReply = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ id: Schema.Number })),
);
const decodeCdpOutcomeReply = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.Number,
      error: Schema.optional(Schema.Struct({ message: Schema.String })),
    }),
  ),
);
const decodeCdpOutcome = (message: string) => {
  const reply = decodeCdpOutcomeReply(message);
  return reply.error ? { id: reply.id, error: reply.error.message } : { id: reply.id };
};
const key = { threadId: "thread-1", tabId: "tab-1" };
/** Sends a page command whose id the fake debugger records as it receives it. */
const command = (
  host: DesktopBrowserHost.DesktopBrowserHost["Service"],
  id: number,
  method: string,
) =>
  host.handleCommandLine(
    encodeJson({
      type: "cdp",
      ...key,
      message: encodeJson({ id, method, params: { id }, sessionId: "t3-preview-page" }),
    }),
  );

/** A tab's webContents and debugger, with the debugger's commands left pending until released. */
const makeDebuggee = () => {
  const emitter = new NodeEvents.EventEmitter();
  const pending: Array<() => void> = [];
  const sent: Array<unknown> = [];
  const sendWaiters: Array<() => void> = [];
  const pickers: Array<unknown> = [];
  const debuggee = Object.assign(emitter, {
    sendCommand: (method: string, params?: { id?: number; enabled?: boolean }) =>
      new Promise((resolve) => {
        if (method === "Page.setInterceptFileChooserDialog") {
          pickers.push(params?.enabled);
          resolve({});
          return;
        }
        if (method === "Target.getTargetInfo") {
          resolve({ targetInfo: { targetId: "GUEST" } });
          return;
        }
        sent.push(params?.id);
        pending.push(() => resolve({ method }));
        sendWaiters.shift()?.();
      }),
  });
  const webContents = Object.assign(new NodeEvents.EventEmitter(), {
    getURL: () => "http://localhost/",
    loadURL: vi.fn(async (_url: string) => {}),
    getTitle: () => "Page",
    getUserAgent: () => "Electron",
  });
  return {
    tab: {
      webContents: webContents as unknown as Electron.WebContents,
      debugger: debuggee as unknown as Electron.Debugger,
    },
    emit: (method: string, params: unknown) => emitter.emit("message", {}, method, params, ""),
    navigate: () => webContents.emit("did-navigate"),
    /** Ids of the commands the debugger received, in order. */
    sent,
    /** Each time the page's file pickers were taken from the Mac (true) or given back. */
    pickers,
    nextSend: () => new Promise<void>((resolve) => sendWaiters.push(resolve)),
    release: () => pending.splice(0).forEach((resolve) => resolve()),
    releaseFirst: () => pending.shift()?.(),
  };
};

/** Reads `count` events from one backend's subscription. */
const takeEvents = (host: DesktopBrowserHost.DesktopBrowserHost["Service"], count: number) =>
  host.events.pipe(
    Stream.take(count),
    Stream.runCollect,
    Effect.map((lines) => lines.map((line) => decodeEvent(new TextDecoder().decode(line)))),
  );

/**
 * Ids of the replies the host sends, in order. A screenshot's reply leaves after its turn
 * has passed on, so by then the next waiting screenshot, if any, has been sent. Subscribe
 * before sending commands: a new subscriber releases the tab's relay.
 */
const watchReplies = (host: DesktopBrowserHost.DesktopBrowserHost["Service"]) =>
  Effect.gen(function* () {
    const replies = yield* Queue.unbounded<number>();
    yield* host.events.pipe(
      Stream.map((line) => decodeEvent(new TextDecoder().decode(line))),
      Stream.runForEach((event) =>
        event.type === "cdp" ? Queue.offer(replies, decodeCdpReply(event.message).id) : Effect.void,
      ),
      Effect.forkScoped,
    );
    yield* Effect.yieldNow;
    return replies;
  });

const watchPainting = (host: DesktopBrowserHost.DesktopBrowserHost["Service"]) =>
  Effect.gen(function* () {
    const marks = yield* Queue.unbounded<boolean>();
    yield* host.captures.pipe(
      Stream.runForEach((capture) => Queue.offer(marks, capture.capturing)),
      Effect.forkScoped,
    );
    yield* Effect.yieldNow;
    return marks;
  });

describe("DesktopBrowserHost", () => {
  it.effect("detaches only the preview with an oversized event and releases child sessions", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make;
      const broken = makeDebuggee();
      const healthy = makeDebuggee();
      const cleanup: Array<{ method: string; params: unknown }> = [];
      broken.tab.debugger.sendCommand = (async (method: string, params: unknown) => {
        cleanup.push({ method, params });
        return method === "Target.getTargetInfo" ? { targetInfo: { targetId: "GUEST" } } : {};
      }) as Electron.Debugger["sendCommand"];
      host.attach(key, broken.tab);
      const otherKey = { ...key, tabId: "healthy" };
      host.attach(otherKey, healthy.tab);
      const events = yield* Queue.unbounded<ReturnType<typeof decodeEvent>>();
      yield* host.events.pipe(
        Stream.runForEach((line) =>
          Queue.offer(events, decodeEvent(new TextDecoder().decode(line))),
        ),
        Effect.forkScoped,
      );
      yield* Queue.take(events);
      yield* Queue.take(events);
      yield* host.handleCommandLine(
        encodeJson({
          type: "cdp",
          ...key,
          message: encodeJson({ id: 1, method: "Target.setAutoAttach" }),
        }),
      );
      yield* Queue.take(events);
      yield* Queue.take(events);
      broken.emit("Runtime.consoleAPICalled", { args: Array(2048).fill("x".repeat(40 * 1024)) });
      expect(cleanup).toContainEqual({
        method: "Target.setAutoAttach",
        params: { autoAttach: false, waitForDebuggerOnStart: false, flatten: true },
      });
      expect(yield* Queue.take(events)).toEqual({ type: "detached", ...key });
      expect(
        (broken.tab.debugger as unknown as NodeEvents.EventEmitter).listenerCount("message"),
      ).toBe(0);
      expect(
        (healthy.tab.debugger as unknown as NodeEvents.EventEmitter).listenerCount("message"),
      ).toBe(1);
      expect(yield* takeEvents(host, 1)).toEqual([{ type: "attached", ...otherKey }]);
    }).pipe(Effect.scoped),
  );

  it.effect("announces tabs already attached to a backend that starts later", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make;
      host.attach(key, makeDebuggee().tab);
      // A restarted backend subscribes after the attach and still hears it.
      expect(yield* takeEvents(host, 1)).toEqual([{ type: "attached", ...key }]);
      expect(yield* takeEvents(host, 1)).toEqual([{ type: "attached", ...key }]);
    }),
  );

  it.effect("drops replies from a relay the server released", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const reader = yield* takeEvents(host, 2).pipe(Effect.forkScoped);
      // Wait until the reader has received the announcement.
      yield* Effect.yieldNow;
      const command = (id: number, method: string) =>
        host.handleCommandLine(
          encodeJson({
            type: "cdp",
            ...key,
            message: encodeJson({ id, method, sessionId: "t3-preview-page" }),
          }),
        );
      yield* command(1, "Page.captureScreenshot");
      yield* host.handleCommandLine(encodeJson({ type: "release", ...key }));
      yield* command(2, "DOM.enable");
      debuggee.release();
      yield* Effect.promise(() => new Promise((resolve) => setImmediate(resolve)));
      const [, reply] = yield* Fiber.join(reader);
      // Only the new connection's reply arrives; the old one's id could collide.
      expect(reply).toMatchObject({ type: "cdp" });
      expect(decodeCdpReply((reply as { message: string }).message).id).toBe(2);
    }).pipe(Effect.scoped),
  );

  it.effect("sends a page one screenshot at a time", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const replies = yield* watchReplies(host);

      yield* command(host, 1, "Page.captureScreenshot");
      yield* command(host, 2, "Page.captureScreenshot");
      yield* command(host, 3, "DOM.enable");
      expect(debuggee.sent).toEqual([1, 3]);

      debuggee.releaseFirst();
      expect(yield* Queue.take(replies)).toBe(1);
      expect(debuggee.sent).toEqual([1, 3, 2]);
    }).pipe(Effect.scoped),
  );

  it.effect("stops waiting on a screenshot the page navigated away from", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const replies = yield* watchReplies(host);

      yield* command(host, 1, "Page.captureScreenshot");
      yield* command(host, 2, "Page.captureScreenshot");
      yield* command(host, 3, "Page.captureScreenshot");
      debuggee.navigate();
      expect(debuggee.sent).toEqual([1, 2]);

      // The superseded screenshot answering late must not start a third beside the second.
      debuggee.releaseFirst();
      expect(yield* Queue.take(replies)).toBe(1);
      expect(debuggee.sent).toEqual([1, 2]);

      debuggee.releaseFirst();
      expect(yield* Queue.take(replies)).toBe(2);
      expect(debuggee.sent).toEqual([1, 2, 3]);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps a tab painting across agent calls and lets it rest after the last one", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const marks = yield* watchPainting(host);
      const replies = yield* watchReplies(host);
      yield* command(host, 1, "Runtime.evaluate");
      yield* TestClock.adjust("6 seconds");
      expect(yield* Queue.clear(marks)).toEqual([true]);
      debuggee.releaseFirst();
      expect(yield* Queue.take(replies)).toBe(1);
      yield* TestClock.adjust("4 seconds");
      yield* command(host, 2, "Page.navigate");
      debuggee.releaseFirst();
      expect(yield* Queue.take(replies)).toBe(2);
      yield* TestClock.adjust("2 seconds");
      expect(yield* Queue.clear(marks)).toEqual([]);
      yield* command(host, 3, "Page.captureScreenshot");
      yield* TestClock.adjust("4 seconds");
      expect(yield* Queue.clear(marks)).toEqual([]);
      debuggee.releaseFirst();
      expect(yield* Queue.take(replies)).toBe(3);
      expect(yield* Queue.take(marks)).toBe(false);
      yield* command(host, 4, "Runtime.callFunctionOn");
      expect(yield* Queue.take(marks)).toBe(true);
      yield* host.handleCommandLine(encodeJson({ type: "release", ...key }));
      expect(yield* Queue.take(marks)).toBe(false);
      debuggee.release();
      yield* TestClock.adjust("20 seconds");
      expect(yield* Queue.clear(marks)).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps a recording painting past the last input and releases it on restart", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const marks = yield* watchPainting(host);
      const replies = yield* watchReplies(host);
      yield* command(host, 1, "Page.startScreencast");
      yield* command(host, 2, "Runtime.evaluate");
      debuggee.release();
      yield* Queue.take(replies);
      yield* Queue.take(replies);
      yield* TestClock.adjust("20 seconds");
      expect(yield* Queue.clear(marks)).toEqual([true]);
      yield* takeEvents(host, 1);
      expect(yield* Queue.take(marks)).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("marks a tab capturing while its screenshot is in flight", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const marks = yield* watchPainting(host);
      const replies = yield* watchReplies(host);

      yield* command(host, 1, "Page.captureScreenshot");
      expect(yield* Queue.take(marks)).toBe(true);
      debuggee.releaseFirst();
      expect(yield* Queue.take(replies)).toBe(1);
      expect(yield* Queue.take(marks)).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "returns an unanswered tab to rest without sending a second screenshot beside the first",
    () =>
      Effect.gen(function* () {
        const host = yield* DesktopBrowserHost.make;
        const debuggee = makeDebuggee();
        host.attach(key, debuggee.tab);
        const marks = yield* watchPainting(host);
        yield* command(host, 1, "Page.captureScreenshot");
        yield* TestClock.adjust(DesktopBrowserHost.SCREENSHOT_TIMEOUT);
        expect(yield* Queue.clear(marks)).toEqual([true, false]);
        yield* command(host, 2, "Page.captureScreenshot");
        expect(debuggee.sent).toEqual([1]);
        debuggee.releaseFirst();
        expect(yield* Queue.take(marks)).toBe(true);
        expect(debuggee.sent).toEqual([1, 2]);
        debuggee.releaseFirst();
        expect(yield* Queue.take(marks)).toBe(false);
      }).pipe(Effect.scoped),
  );

  it.effect("fails a screenshot the page never answers without sending another beside it", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const replies = yield* Queue.unbounded<{ id: number; error?: string }>();
      yield* host.events.pipe(
        Stream.map((line) => decodeEvent(new TextDecoder().decode(line))),
        Stream.runForEach((event) =>
          event.type === "cdp"
            ? Queue.offer(replies, decodeCdpOutcome(event.message))
            : Effect.void,
        ),
        Effect.forkScoped,
      );
      yield* Effect.yieldNow;

      yield* command(host, 1, "Page.captureScreenshot");
      yield* command(host, 2, "Page.captureScreenshot");
      yield* TestClock.adjust(DesktopBrowserHost.SCREENSHOT_TIMEOUT);
      const timedOut = [yield* Queue.take(replies), yield* Queue.take(replies)];
      expect(timedOut.map((reply) => reply.id).toSorted()).toEqual([1, 2]);
      for (const reply of timedOut) {
        expect(reply.error).toBe(DesktopBrowserHost.SCREENSHOT_TIMEOUT_MESSAGE);
      }
      // The first is still pending in Chromium, so the second was never sent.
      expect(debuggee.sent).toEqual([1]);

      // Once Chromium answers, the next screenshot goes out.
      const sent = debuggee.nextSend();
      debuggee.releaseFirst();
      yield* command(host, 3, "Page.captureScreenshot");
      yield* Effect.promise(() => sent);
      expect(debuggee.sent).toEqual([1, 3]);
    }).pipe(Effect.scoped),
  );

  it.effect("drops screenshots a released relay left waiting", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);

      yield* command(host, 1, "Page.captureScreenshot");
      yield* command(host, 2, "Page.captureScreenshot");
      yield* host.handleCommandLine(encodeJson({ type: "release", ...key }));
      yield* command(host, 3, "Page.captureScreenshot");
      expect(debuggee.sent).toEqual([1]);

      const sent = debuggee.nextSend();
      debuggee.release();
      yield* Effect.promise(() => sent);
      expect(debuggee.sent).toEqual([1, 3]);
    }),
  );

  it.effect("saves a server tab's download under its CDP guid where the server asked", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const paths: Array<string> = [];
      const item = Object.assign(new NodeEvents.EventEmitter(), {
        setSavePath: (path: string) => void paths.push(path),
      }) as unknown as Electron.DownloadItem;
      // Before the server sets a directory, Electron keeps its own handling.
      expect(host.placeDownload(debuggee.tab.webContents, item)).toBe(null);
      yield* host.handleCommandLine(
        encodeJson({
          type: "cdp",
          ...key,
          message: encodeJson({
            id: 1,
            method: "Browser.setDownloadBehavior",
            params: { behavior: "allowAndName", downloadPath: "/srv/downloads" },
          }),
        }),
      );
      yield* command(host, 2, "Input.dispatchMouseEvent");
      debuggee.emit("Browser.downloadWillBegin", { guid: "guid-1", suggestedFilename: "r.csv" });
      expect(host.placeDownload(debuggee.tab.webContents, item)).toBe("agent");
      expect(paths).toEqual(["/srv/downloads/guid-1"]);
    }),
  );

  it.effect("loads the address of a tab the server runs itself only in an empty page", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make;
      const { tab } = makeDebuggee();
      host.attach({ ...key, awaitingNavigation: true }, tab);
      const load = (url: string) =>
        host.handleCommandLine(encodeJson({ type: "load", ...key, url }));
      yield* load("http://localhost/late");
      expect(tab.webContents.loadURL).not.toHaveBeenCalled();
      tab.webContents.getURL = () => "about:blank";
      yield* load("http://localhost/late");
      expect(tab.webContents.loadURL).toHaveBeenCalledExactlyOnceWith("http://localhost/late");
      // The tab has no driver: the person's downloads there stay theirs.
      expect(host.humanStartedDownload(tab.webContents)).toBe(true);
    }),
  );

  it.effect("refuses non-http(s) URLs on load commands", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make;
      const { tab } = makeDebuggee();
      tab.webContents.getURL = () => "about:blank";
      host.attach({ ...key, awaitingNavigation: true }, tab);
      for (const url of [
        "file:///etc/passwd",
        "javascript:alert(1)",
        "t3code://app",
        "data:text/html,<script>alert(1)</script>",
        "chrome://settings",
      ]) {
        yield* host.handleCommandLine(encodeJson({ type: "load", ...key, url }));
      }
      expect(tab.webContents.loadURL).not.toHaveBeenCalled();
      yield* host.handleCommandLine(
        encodeJson({ type: "load", ...key, url: "https://example.com/app" }),
      );
      expect(tab.webContents.loadURL).toHaveBeenCalledExactlyOnceWith("https://example.com/app");
    }),
  );

  it.effect("a direct download in a new tab the person opened still belongs to them", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make;
      const debuggee = makeDebuggee();
      host.attach({ ...key, awaitingNavigation: true }, debuggee.tab);
      expect(yield* takeEvents(host, 1)).toEqual([
        { type: "attached", ...key, awaitingNavigation: true },
      ]);
      yield* command(host, 1, "Page.navigate");
      expect(host.humanStartedDownload(debuggee.tab.webContents)).toBe(true);
      yield* command(host, 2, "Page.navigate");
      expect(host.humanStartedDownload(debuggee.tab.webContents)).toBe(false);
    }),
  );

  it.effect("tells a download the person clicked from one the agent's input started", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      // Reading the page is not acting on it.
      yield* host.handleCommandLine(
        encodeJson({
          type: "cdp",
          ...key,
          message: encodeJson({ id: 1, method: "DOM.getDocument", params: {} }),
        }),
      );
      expect(host.humanStartedDownload(debuggee.tab.webContents)).toBe(true);
      yield* host.handleCommandLine(
        encodeJson({
          type: "cdp",
          ...key,
          message: encodeJson({
            id: 2,
            method: "Input.dispatchMouseEvent",
            params: { type: "mousePressed", x: 1, y: 1 },
          }),
        }),
      );
      expect(host.humanStartedDownload(debuggee.tab.webContents)).toBe(false);
    }),
  );

  it.effect("a download is the agent's only while the agent acts, not while the server looks", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const acting = (phase: "start" | "end") =>
        host.handleCommandLine(encodeJson({ type: "acting", ...key, phase }));
      // The server reads every page as it loads, and a file field as the person opens its picker.
      yield* command(host, 1, "Runtime.callFunctionOn");
      yield* command(host, 2, "Runtime.evaluate");
      expect(host.humanStartedDownload(debuggee.tab.webContents)).toBe(true);
      // An agent's script can start one as well, also a moment after it ended.
      yield* acting("start");
      expect(host.humanStartedDownload(debuggee.tab.webContents)).toBe(false);
      yield* acting("end");
      expect(host.humanStartedDownload(debuggee.tab.webContents)).toBe(false);
    }),
  );

  it.effect("the Mac's own file picker opens for the person, and the agent answers its own", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const replies = yield* watchReplies(host);
      yield* host.handleCommandLine(
        encodeJson({
          type: "cdp",
          ...key,
          message: encodeJson({
            id: 7,
            method: "Page.setInterceptFileChooserDialog",
            params: { enabled: true },
            sessionId: "t3-preview-page",
          }),
        }),
      );
      // The server hears that pickers are its to answer, but the page keeps the Mac's.
      expect(yield* Queue.take(replies)).toBe(7);
      expect(debuggee.pickers).toEqual([]);
      yield* host.handleCommandLine(encodeJson({ type: "acting", ...key, phase: "start" }));
      expect(debuggee.pickers).toEqual([true]);
      yield* host.handleCommandLine(encodeJson({ type: "acting", ...key, phase: "end" }));
      yield* TestClock.adjust("4 seconds");
      expect(debuggee.pickers).toEqual([true]);
      yield* TestClock.adjust("2 seconds");
      expect(debuggee.pickers).toEqual([true, false]);
      // Someone who drives the page from another device answers there as well.
      yield* command(host, 8, "Input.dispatchMouseEvent");
      expect(debuggee.pickers).toEqual([true, false, true]);
    }),
  );

  it.effect(
    "gives pickers and downloads back when the server disconnects while an agent acts",
    () =>
      Effect.gen(function* () {
        const host = yield* DesktopBrowserHost.make;
        const debuggee = makeDebuggee();
        host.attach(key, debuggee.tab);
        const serverScope = yield* Scope.make();
        yield* Stream.runDrain(host.events).pipe(Effect.forkIn(serverScope));
        yield* Effect.yieldNow;
        yield* host.handleCommandLine(
          encodeJson({
            type: "cdp",
            ...key,
            message: encodeJson({
              id: 1,
              method: "Page.setInterceptFileChooserDialog",
              params: { enabled: true },
              sessionId: "t3-preview-page",
            }),
          }),
        );
        yield* host.handleCommandLine(encodeJson({ type: "acting", ...key, phase: "start" }));
        expect(debuggee.pickers).toEqual([true]);
        expect(host.humanStartedDownload(debuggee.tab.webContents)).toBe(false);

        // The server goes away before sending phase: "end".
        yield* Scope.close(serverScope, Exit.void);
        expect(debuggee.pickers).toEqual([true, false]);
        expect(host.humanStartedDownload(debuggee.tab.webContents)).toBe(true);

        // A stray end after disconnect must not turn picker interception back on.
        yield* host.handleCommandLine(encodeJson({ type: "acting", ...key, phase: "end" }));
        expect(debuggee.pickers).toEqual([true, false]);
        expect(host.humanStartedDownload(debuggee.tab.webContents)).toBe(true);
      }),
  );

  it.effect("keeps acting through overlapping agent calls until the last one ends", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      yield* host.handleCommandLine(
        encodeJson({
          type: "cdp",
          ...key,
          message: encodeJson({
            id: 1,
            method: "Page.setInterceptFileChooserDialog",
            params: { enabled: true },
            sessionId: "t3-preview-page",
          }),
        }),
      );
      yield* host.handleCommandLine(encodeJson({ type: "acting", ...key, phase: "start" }));
      yield* host.handleCommandLine(encodeJson({ type: "acting", ...key, phase: "start" }));
      yield* host.handleCommandLine(encodeJson({ type: "acting", ...key, phase: "end" }));
      yield* TestClock.adjust("10 seconds");
      expect(debuggee.pickers).toEqual([true]);
      expect(host.humanStartedDownload(debuggee.tab.webContents)).toBe(false);

      yield* host.handleCommandLine(encodeJson({ type: "acting", ...key, phase: "end" }));
      yield* TestClock.adjust("6 seconds");
      expect(debuggee.pickers).toEqual([true, false]);
    }),
  );

  it.effect("an agent's download ends when the server cancels it and with its tab", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const browserCommand = (method: string, params: unknown) =>
        host.handleCommandLine(
          encodeJson({ type: "cdp", ...key, message: encodeJson({ id: 1, method, params }) }),
        );
      const ended: Array<string> = [];
      const start = (guid: string) => {
        const item = Object.assign(new NodeEvents.EventEmitter(), {
          setSavePath: () => {},
          cancel: () => {
            ended.push(guid);
            item.emit("done");
          },
        });
        debuggee.emit("Browser.downloadWillBegin", { guid });
        host.placeDownload(debuggee.tab.webContents, item as unknown as Electron.DownloadItem);
        return item;
      };
      yield* browserCommand("Browser.setDownloadBehavior", {
        behavior: "allowAndName",
        downloadPath: "/srv/downloads",
      });
      start("person");
      yield* browserCommand("Input.dispatchMouseEvent", { type: "mousePressed", x: 1, y: 1 });
      start("too big");
      start("finished").emit("done");
      start("endless");
      yield* browserCommand("Browser.cancelDownload", { guid: "person" });
      yield* browserCommand("Browser.cancelDownload", { guid: "too big" });
      expect(ended).toEqual(["too big"]);
      host.detach(key);
      // The person's download reaches their own folder without the tab.
      expect(ended).toEqual(["too big", "endless"]);
    }),
  );

  it.effect("a person's download outlives the server's folder, and the server gets its file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-desktop-download-" });
      const directory = `${root}/server`;
      yield* fs.makeDirectory(directory);
      const host = yield* DesktopBrowserHost.make;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      yield* host.handleCommandLine(
        encodeJson({
          type: "cdp",
          ...key,
          message: encodeJson({
            id: 1,
            method: "Browser.setDownloadBehavior",
            params: { behavior: "allowAndName", downloadPath: directory },
          }),
        }),
      );
      const start = (guid: string) => {
        let path = "";
        const item = Object.assign(new NodeEvents.EventEmitter(), {
          setSavePath: (chosen: string) => void (path = chosen),
        });
        debuggee.emit("Browser.downloadWillBegin", { guid });
        expect(
          host.placeDownload(debuggee.tab.webContents, item as unknown as Electron.DownloadItem),
        ).toBe("person");
        return { item, path };
      };
      // Chromium leaves a finished file at either path; both must have it by then.
      const kept = start("kept");
      yield* fs.writeFileString(kept.path, "kept");
      debuggee.emit("Browser.downloadProgress", { guid: "kept", state: "completed" });
      expect(yield* fs.readFileString(`${directory}/kept`)).toBe("kept");
      kept.item.emit("done", {}, "completed");
      const moved = start("moved");
      yield* fs.writeFileString(`${directory}/moved`, "moved");
      moved.item.emit("done", {}, "completed");
      expect(yield* fs.readFileString(moved.path)).toBe("moved");

      const late = start("late");
      host.detach(key);
      yield* fs.remove(directory, { recursive: true });
      yield* fs.writeFileString(late.path, "late");
      late.item.emit("done", {}, "completed");
      expect(yield* fs.readFileString(late.path)).toBe("late");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
