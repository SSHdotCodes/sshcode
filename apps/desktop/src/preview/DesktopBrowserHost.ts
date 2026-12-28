// @effect-diagnostics nodeBuiltinImport:off - Names download files on the shared disk.
/**
 * The desktop end of the desktop browser channel (see `DesktopBrowserEvent` in
 * contracts). The primary backend gets two file descriptors at spawn: this
 * service writes events for the desktop's tabs to one and reads commands from
 * the other. Each attached tab is reachable only through its `CdpRelay`.
 *
 * A tab is attached once its `<webview>` registers with a key the web app
 * gave it. The preview manager owns the tab's single debugger session and hands
 * it here; the relay shares it.
 */
import {
  DesktopBrowserCommand,
  DesktopBrowserEvent,
  type DesktopBrowserEvent as DesktopBrowserEventType,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { createCdpRelayConnection, type CdpRelayConnection } from "./CdpRelay.ts";
import { sendPageCommand } from "./GuestInput.ts";

const encodeEvent = Schema.encodeSync(Schema.fromJsonString(DesktopBrowserEvent));
const decodeCommand = Schema.decodeUnknownOption(Schema.fromJsonString(DesktopBrowserCommand));
const lineEncoder = new TextEncoder();
/**
 * CDP commands that click, type or navigate for an agent, or for someone on another device.
 * Scripts are not among them: the server also reads the page for its own needs, and says
 * when a script is an agent's (`acting`).
 */
const AGENT_INPUT_COMMAND = /"method":"(?:Input\.|Page\.navigate")/;
/** How long after an agent acted a download or file picker still counts as the agent's. */
const AGENT_ACTED_WINDOW_MS = 5_000;
const CATCH_FILE_PICKERS = "Page.setInterceptFileChooserDialog";
/**
 * A screenshot waits for the guest's next frame. Short of the server's 15 s
 * request deadline, so the agent hears why instead of a bare timeout.
 */
export const SCREENSHOT_TIMEOUT = Duration.seconds(10);
export const SCREENSHOT_TIMEOUT_MESSAGE =
  "No frame arrived for the screenshot within 10s; SSHCode's window is probably hidden, minimized or covered. Snapshots without an image still work.";

export interface DesktopBrowserTabKey {
  readonly awaitingNavigation?: true;
  readonly threadId: string;
  readonly tabId: string;
}

/** A tab's debugger, as the preview manager lends it to the relay. */
export interface DesktopBrowserTabDebugger {
  readonly webContents: Electron.WebContents;
  readonly debugger: Electron.Debugger;
}

const keyOf = ({ threadId, tabId }: DesktopBrowserTabKey) => `${threadId}\u0000${tabId}`;

/** Main-process `loadURL` bypasses guest navigation guards; allow only web origins. */
const isAllowedLoadUrl = (url: string): boolean => {
  const parsed = URL.parse(url);
  return parsed?.protocol === "http:" || parsed?.protocol === "https:";
};

interface AttachedTab {
  key: DesktopBrowserTabKey;
  readonly debuggee: DesktopBrowserTabDebugger;
  relay: CdpRelayConnection | null;
  screenshotTurn: object | null;
  readonly waitingScreenshots: Array<() => void>;
  /** Sent screenshots still awaiting a reply. Timed-out ones only keep their turn. */
  awaitedScreenshots: number;
  painting: boolean;
  activity: { pending: number; timer?: Fiber.Fiber<void> } | null;
  screencast: object | null;
  /** Where the server wants this tab's downloads; null keeps Electron's own handling. */
  downloadDirectory: string | null;
  /** The guid CDP gave the download that is about to start. */
  pendingDownloadGuid: string | null;
  /** The agent's downloads still arriving, by guid. The person's own go on without the tab. */
  readonly agentDownloads: Map<unknown, Electron.DownloadItem>;
  /** Gives the person and the server a file each once the person's download of that guid ends. */
  readonly personDownloads: Map<unknown, () => void>;
  /** When an agent, or someone on another device, last acted on the page; Infinity while it does. */
  agentActedAt: number;
  /** Overlapping agent actions in flight on this page. */
  actingDepth: number;
  /** Page sessions whose file pickers the server answers, while the page is the agent's. */
  readonly pickerSessions: Set<string | undefined>;
  /** Set while the page's file pickers go to the server instead of the Mac's own. */
  catchingPickers: Fiber.Fiber<void> | "acting" | null;
  readonly onMessage: (
    event: Electron.Event,
    method: string,
    params: unknown,
    sessionId: string,
  ) => void;
  readonly onNewDocument: () => void;
}

export class DesktopBrowserHost extends Context.Service<
  DesktopBrowserHost,
  {
    /**
     * Newline-delimited events for a backend's browser fd. Each run starts by
     * announcing the tabs already attached, so a restarted backend hears them.
     */
    readonly events: Stream.Stream<Uint8Array>;
    /** One line from the backend's browser control fd. */
    readonly handleCommandLine: (line: string) => Effect.Effect<void>;
    /** Tells the server a tab's `<webview>` is on its way, before it can be driven. */
    readonly announce: (key: DesktopBrowserTabKey) => void;
    /** Offers a server tab's `<webview>` to the server. */
    readonly attach: (key: DesktopBrowserTabKey, debuggee: DesktopBrowserTabDebugger) => void;
    /** Withdraws it: closed, swapped, crashed, or devtools needs the debugger. */
    readonly detach: (key: DesktopBrowserTabKey) => void;
    /**
     * Whether a server tab's download came from the person at this desktop:
     * the server sent the page no input just before it started.
     */
    readonly humanStartedDownload: (source: Electron.WebContents) => boolean;
    /**
     * Points a server tab's download at the server and says who started it; null for any other
     * download. A person's own is the caller's to keep and to remove.
     */
    readonly placeDownload: (
      source: Electron.WebContents,
      item: Electron.DownloadItem,
    ) => "person" | "agent" | null;
    /**
     * Whether a server tab needs frames. The web app keeps such a guest
     * composited behind the app, since an offscreen one can stop painting.
     */
    readonly captures: Stream.Stream<{
      readonly key: DesktopBrowserTabKey;
      readonly capturing: boolean;
    }>;
    /** The agent's cursor positions for attached tabs, keyed by their server tab. */
    readonly pointers: Stream.Stream<{
      readonly key: DesktopBrowserTabKey;
      readonly phase: "move" | "click";
      readonly x: number;
      readonly y: number;
    }>;
  }
>()("@t3tools/desktop/preview/DesktopBrowserHost") {}

export const make = Effect.gen(function* () {
  const outbox = yield* PubSub.unbounded<DesktopBrowserEventType>();
  const pointers = yield* PubSub.sliding<{
    readonly key: DesktopBrowserTabKey;
    readonly phase: "move" | "click";
    readonly x: number;
    readonly y: number;
  }>(16);
  const captures = yield* PubSub.unbounded<{
    readonly key: DesktopBrowserTabKey;
    readonly capturing: boolean;
  }>();
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  const tabs = new Map<string, AttachedTab>();
  let activeEventStreams = 0;
  const emit = (event: DesktopBrowserEventType) => runFork(PubSub.publish(outbox, event));

  const nextScreenshot = (tab: AttachedTab) => {
    tab.screenshotTurn = null;
    tab.waitingScreenshots.shift()?.();
  };

  /**
   * Chromium below 157 crashes the whole app when a guest's renderer exits with a
   * screenshot copy in flight (crbug.com/567321049). Overlapping screenshots make that
   * far likelier, and one the server gave up on stays pending in Chromium, so each guest
   * gets one at a time. One queued by a relay released since then is dropped unsent.
   * A caller gives up after SCREENSHOT_TIMEOUT; a capture already sent keeps the turn
   * until Chromium answers it.
   */
  const takeScreenshot = (
    tab: AttachedTab,
    relay: CdpRelayConnection,
    capture: () => Promise<unknown>,
  ) =>
    new Promise<unknown>((resolve, reject) => {
      let settled = false;
      let sent = false;
      let timeout: Fiber.Fiber<void> | undefined;
      const settle = (finish: () => void) => {
        if (settled) return;
        settled = true;
        timeout?.interruptUnsafe();
        if (sent) {
          tab.awaitedScreenshots--;
          updatePainting(tab);
        }
        finish();
      };
      const start = () => {
        if (settled) {
          nextScreenshot(tab);
          return;
        }
        if (tab.relay !== relay) {
          settle(() =>
            reject(new Error("The preview connection that asked for this screenshot closed.")),
          );
          nextScreenshot(tab);
          return;
        }
        const turn = {};
        tab.screenshotTurn = turn;
        sent = true;
        tab.awaitedScreenshots++;
        updatePainting(tab);
        capture()
          .finally(() => {
            if (tab.screenshotTurn === turn) nextScreenshot(tab);
          })
          .then(
            (value) => settle(() => resolve(value)),
            (cause: unknown) => settle(() => reject(cause)),
          );
      };
      timeout = runFork(
        Effect.sleep(SCREENSHOT_TIMEOUT).pipe(
          Effect.andThen(
            Effect.sync(() => {
              timeout = undefined;
              settle(() => reject(new Error(SCREENSHOT_TIMEOUT_MESSAGE)));
            }),
          ),
        ),
      );
      if (tab.screenshotTurn === null) start();
      else tab.waitingScreenshots.push(start);
    });

  const updatePainting = (tab: AttachedTab, detached = false) => {
    const capturing =
      !detached && (tab.awaitedScreenshots > 0 || tab.activity !== null || tab.screencast !== null);
    if (tab.painting === capturing || tabs.get(keyOf(tab.key)) !== tab) return;
    tab.painting = capturing;
    runFork(PubSub.publish(captures, { key: tab.key, capturing }));
  };

  // Calls overlap. Keep the guest painting through the last reply and briefly between calls.
  // A script that never returns loses its hold at the server's evaluation deadline.
  const whileActive = async (tab: AttachedTab, run: () => Promise<unknown>) => {
    const activity: NonNullable<AttachedTab["activity"]> = tab.activity ?? { pending: 0 };
    tab.activity = activity;
    const restAfter = (seconds: number) => {
      activity.timer?.interruptUnsafe();
      activity.timer = runFork(
        Effect.sleep(Duration.seconds(seconds)).pipe(
          Effect.andThen(
            Effect.sync(() => {
              if (tab.activity !== activity) return;
              tab.activity = null;
              updatePainting(tab);
            }),
          ),
        ),
      );
    };
    activity.pending++;
    restAfter(15);
    updatePainting(tab);
    try {
      return await run();
    } finally {
      if (tab.activity === activity && --activity.pending === 0) restAfter(5);
    }
  };

  const catchPickers = (tab: AttachedTab, enabled: boolean) => {
    for (const sessionId of tab.pickerSessions)
      void sendPageCommand(
        tab.debuggee.webContents,
        tab.debuggee.debugger,
        CATCH_FILE_PICKERS,
        { enabled },
        sessionId,
      ).catch(() => {});
  };

  /** An agent's work starts, ends, or sends the page input. The page is its own a little longer. */
  const agentActs = (tab: AttachedTab, phase: "start" | "end" | "input") => {
    if (phase === "start") {
      tab.actingDepth += 1;
      tab.agentActedAt = Number.POSITIVE_INFINITY;
      if (typeof tab.catchingPickers === "object") tab.catchingPickers?.interruptUnsafe();
      if (tab.catchingPickers === null) catchPickers(tab, true);
      tab.catchingPickers = "acting";
      return;
    }
    if (phase === "end") {
      if (tab.actingDepth === 0) return;
      tab.actingDepth -= 1;
      if (tab.actingDepth > 0) return;
    } else if (tab.actingDepth > 0) {
      return;
    }
    tab.agentActedAt = performance.now();
    if (typeof tab.catchingPickers === "object") tab.catchingPickers?.interruptUnsafe();
    if (tab.catchingPickers === null) catchPickers(tab, true);
    const timer: Fiber.Fiber<void> = runFork(
      Effect.sleep(Duration.millis(AGENT_ACTED_WINDOW_MS)).pipe(
        Effect.andThen(
          Effect.sync(() => {
            if (tab.catchingPickers === timer) giveBackPickers(tab);
          }),
        ),
      ),
    );
    tab.catchingPickers = timer;
  };

  const giveBackPickers = (tab: AttachedTab) => {
    if (tab.catchingPickers === null) return;
    tab.catchingPickers = null;
    catchPickers(tab, false);
  };

  const releaseRelay = (tab: AttachedTab, detached = false) => {
    if (typeof tab.catchingPickers === "object") tab.catchingPickers?.interruptUnsafe();
    giveBackPickers(tab);
    tab.pickerSessions.clear();
    tab.actingDepth = 0;
    tab.agentActedAt = Number.NEGATIVE_INFINITY;
    tab.downloadDirectory = null;
    tab.pendingDownloadGuid = null;
    tab.relay = null;
    tab.activity?.timer?.interruptUnsafe();
    tab.activity = null;
    if (tab.screencast !== null) {
      tab.screencast = null;
      void sendPageCommand(
        tab.debuggee.webContents,
        tab.debuggee.debugger,
        "Page.stopScreencast",
        {},
      ).catch(() => {});
    }
    updatePainting(tab, detached);
  };

  const relayFor = (tab: AttachedTab) => {
    if (tab.relay) return tab.relay;
    const { webContents, debugger: debuggee } = tab.debuggee;
    const send = (method: string, params: Record<string, unknown>, sessionId?: string) =>
      sendPageCommand(webContents, debuggee, method, params, sessionId);
    const relay: CdpRelayConnection = createCdpRelayConnection(
      {
        send: (method, params, sessionId) => {
          const run = () => send(method, params, sessionId);
          if (method === "Page.captureScreenshot") return takeScreenshot(tab, relay, run);
          if (method === CATCH_FILE_PICKERS) {
            // A caught picker opens nowhere on this Mac, so the person keeps the Mac's own.
            if (params?.["enabled"] === true) tab.pickerSessions.add(sessionId);
            else tab.pickerSessions.delete(sessionId);
            return tab.catchingPickers === null ? Promise.resolve({}) : run();
          }
          if (method === "Page.startScreencast") {
            const cast = {};
            tab.screencast = cast;
            updatePainting(tab);
            return run().catch((cause: unknown) => {
              if (tab.screencast === cast) tab.screencast = null;
              updatePainting(tab);
              throw cause;
            });
          }
          if (method === "Page.stopScreencast") {
            tab.screencast = null;
            updatePainting(tab);
          }
          if (
            method.startsWith("Input.") ||
            method === "Page.navigate" ||
            method === "Runtime.evaluate" ||
            method === "Runtime.callFunctionOn"
          )
            return whileActive(tab, run);
          return run();
        },
        targetId: () =>
          debuggee
            .sendCommand("Target.getTargetInfo")
            .then((result: { targetInfo: { targetId: string } }) => result.targetInfo.targetId),
        url: () => webContents.getURL(),
        title: () => webContents.getTitle(),
        userAgent: () => webContents.getUserAgent(),
        setDownloadDirectory: (directory) => {
          tab.downloadDirectory = directory;
        },
        cancelDownload: (guid) => tab.agentDownloads.get(guid)?.cancel(),
      },
      // A released relay's late replies belong to a connection that is gone.
      (message) => {
        if (tab.relay === relay && tabs.get(keyOf(tab.key)) === tab) {
          emit({ type: "cdp", ...tab.key, message });
        }
      },
      () => {
        if (tab.relay !== relay || tabs.get(keyOf(tab.key)) !== tab) return;
        // Release paused child sessions. Reannouncing this tab could replay the same oversized event.
        void debuggee
          .sendCommand("Target.setAutoAttach", {
            autoAttach: false,
            waitForDebuggerOnStart: false,
            flatten: true,
          })
          .catch(() => {});
        detach(tab.key);
      },
    );
    tab.relay = relay;
    return relay;
  };

  /**
   * Saves a download from a server tab where the server's Playwright expects
   * it. Without a path Electron would open its Save dialog over the app for a
   * file the agent asked for. CDP names the download just before this runs.
   */
  const placeDownload = (source: Electron.WebContents, item: Electron.DownloadItem) => {
    const tab = [...tabs.values()].find(
      (candidate) => candidate.debuggee.webContents === source && candidate.downloadDirectory,
    );
    if (!tab?.downloadDirectory || !tab.pendingDownloadGuid) return null;
    const guid = tab.pendingDownloadGuid;
    tab.pendingDownloadGuid = null;
    const serverPath = NodePath.join(tab.downloadDirectory, guid);
    if (humanStartedDownload(source)) {
      // Beside the server's folder, which goes with the tab while this may still arrive.
      const ownPath = `${tab.downloadDirectory}-${guid}`;
      item.setSavePath(ownPath);
      const share = () => {
        if (!tab.personDownloads.delete(guid)) return;
        // Chromium moves a finished file to the server's path itself while the server is attached.
        for (const [from, to] of [
          [serverPath, ownPath],
          [ownPath, serverPath],
        ] as const) {
          try {
            return NodeFS.linkSync(from, to);
          } catch {
            // Not there, or the server's folder is gone and nobody waits for the file.
          }
        }
      };
      tab.personDownloads.set(guid, share);
      item.once("done", share);
      return "person";
    }
    item.setSavePath(serverPath);
    tab.agentDownloads.set(guid, item);
    item.once("done", () => tab.agentDownloads.delete(guid));
    return "agent";
  };

  const detach = (key: DesktopBrowserTabKey) => {
    const id = keyOf(key);
    const tab = tabs.get(id);
    if (!tab) return;
    releaseRelay(tab, true);
    tabs.delete(id);
    // Electron would download on with nobody left to read the file.
    for (const item of tab.agentDownloads.values()) item.cancel();
    tab.debuggee.debugger.off("message", tab.onMessage);
    tab.debuggee.webContents.off("did-navigate", tab.onNewDocument);
    emit({ type: "detached", ...key });
  };

  const attach = (key: DesktopBrowserTabKey, debuggee: DesktopBrowserTabDebugger) => {
    const id = keyOf(key);
    if (tabs.get(id)?.debuggee.webContents === debuggee.webContents) return;
    detach(key);
    const tab: AttachedTab = {
      key,
      debuggee,
      relay: null,
      screenshotTurn: null,
      waitingScreenshots: [],
      awaitedScreenshots: 0,
      painting: false,
      activity: null,
      screencast: null,
      downloadDirectory: null,
      pendingDownloadGuid: null,
      agentDownloads: new Map(),
      personDownloads: new Map(),
      agentActedAt: Number.NEGATIVE_INFINITY,
      actingDepth: 0,
      pickerSessions: new Set(),
      catchingPickers: null,
      onMessage: (_event, method, params, sessionId) => {
        if (method === "Browser.downloadWillBegin") {
          const guid = (params as { guid?: unknown } | undefined)?.guid;
          tab.pendingDownloadGuid = typeof guid === "string" ? guid : null;
        } else if (method === "Browser.downloadProgress") {
          const progress = params as { guid?: unknown; state?: unknown } | undefined;
          if (progress?.state === "completed") tab.personDownloads.get(progress.guid)?.();
        }
        tab.relay?.event(method, params, sessionId);
      },
      // A screenshot pending when the page loads a new document, a reload included, can
      // stay unanswered. A crashed page lands here once it reloads, well after its renderer died.
      onNewDocument: () => {
        if (tab.screenshotTurn !== null) nextScreenshot(tab);
      },
    };
    tabs.set(id, tab);
    debuggee.debugger.on("message", tab.onMessage);
    debuggee.webContents.on("did-navigate", tab.onNewDocument);
    emit({ type: "attached", ...key });
  };

  const handleCommandLine = (line: string) =>
    Effect.sync(() => {
      const command = decodeCommand(line);
      if (Option.isNone(command)) return;
      const tab = tabs.get(keyOf(command.value));
      if (!tab) return;
      if (command.value.type === "pointer") {
        const { threadId, tabId, phase, x, y } = command.value;
        runFork(PubSub.publish(pointers, { key: { threadId, tabId }, phase, x, y }));
        return;
      }
      if (command.value.type === "acting") {
        agentActs(tab, command.value.phase);
        return;
      }
      if (command.value.type === "load") {
        const { webContents } = tab.debuggee;
        if (
          (webContents.getURL() === "" || webContents.getURL() === "about:blank") &&
          isAllowedLoadUrl(command.value.url)
        )
          void webContents.loadURL(command.value.url).catch(() => {});
        return;
      }
      if (command.value.type === "release") {
        // A new server connection starts with a fresh relay and fresh sessions.
        releaseRelay(tab);
        return;
      }
      // The first navigation also runs over CDP for a tab the person opened.
      // An agent's own open already sent "acting" before this command.
      if (
        tab.key.awaitingNavigation &&
        command.value.message.includes('"method":"Page.navigate"')
      ) {
        tab.key = { threadId: tab.key.threadId, tabId: tab.key.tabId };
      } else if (AGENT_INPUT_COMMAND.test(command.value.message)) agentActs(tab, "input");
      relayFor(tab).receive(command.value.message);
    });

  const humanStartedDownload = (source: Electron.WebContents) => {
    const tab = [...tabs.values()].find((candidate) => candidate.debuggee.webContents === source);
    return tab !== undefined && performance.now() - tab.agentActedAt > AGENT_ACTED_WINDOW_MS;
  };

  // Read when a backend starts, not when the host is built.
  const announceAll = Effect.suspend(() =>
    Effect.forEach(
      [...tabs.values()],
      (tab) => {
        releaseRelay(tab);
        return PubSub.publish(outbox, { type: "attached", ...tab.key });
      },
      { discard: true },
    ),
  );

  return DesktopBrowserHost.of({
    captures: Stream.fromPubSub(captures),
    pointers: Stream.fromPubSub(pointers),
    // Subscribes before announcing, so no attach falls between the two. When the
    // backend goes away, release every relay so no tab stays "acting" without it.
    events: Stream.unwrap(
      Effect.acquireRelease(
        Effect.gen(function* () {
          activeEventStreams += 1;
          const subscription = yield* PubSub.subscribe(outbox);
          yield* announceAll;
          return subscription;
        }),
        () =>
          Effect.sync(() => {
            activeEventStreams = Math.max(0, activeEventStreams - 1);
            if (activeEventStreams === 0) {
              for (const tab of tabs.values()) releaseRelay(tab);
            }
          }),
      ).pipe(Effect.map(Stream.fromSubscription)),
    ).pipe(Stream.map((event) => lineEncoder.encode(`${encodeEvent(event)}\n`))),
    handleCommandLine,
    announce: ({ threadId, tabId }) => emit({ type: "mounting", threadId, tabId }),
    attach,
    detach,
    placeDownload,
    humanStartedDownload,
  });
});

export const layer = Layer.effect(DesktopBrowserHost, make);
