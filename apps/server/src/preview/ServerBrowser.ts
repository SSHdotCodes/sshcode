// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off - Playwright callbacks run outside the Effect runtime.
// Screencasts ignore emulated device scale; real 2x keeps captures sharp.
// --disable-gpu uses cheaper software compositing while preserving SwiftShader WebGL.
import {
  BUILT_IN_BROWSER_PROFILES,
  DEFAULT_BROWSER_PROFILE_ID,
  FILL_PREVIEW_VIEWPORT,
  findBrowserProfile,
  INCOGNITO_BROWSER_PROFILE_ID,
  resolveBrowserProfiles,
  type BrowserProfile,
  type PreviewReportProfilesInput,
  PREVIEW_AUTOMATION_SERVER_OPERATIONS,
  PREVIEW_STREAM_TEXT_MAX_CHARS,
  PreviewViewportSetting as PreviewViewportSettingSchema,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  type PreviewAutomationActionEvent,
  type PreviewAutomationClickInput,
  type PreviewAutomationDialogInput,
  type PreviewAutomationConsoleEntry,
  type PreviewAutomationDragInput,
  type PreviewAutomationEvaluateInput,
  type PreviewAutomationHoverInput,
  type PreviewAutomationNavigateInput,
  type PreviewAutomationNetworkEntry,
  type PreviewAutomationOpenInput,
  type PreviewAutomationPressInput,
  type PreviewAutomationRequest,
  type PreviewAutomationResizeInput,
  type PreviewAutomationScrollInput,
  type PreviewAutomationSelectInput,
  type PreviewAutomationSetColorSchemeInput,
  type PreviewAutomationStatus,
  type PreviewAutomationTypeInput,
  type PreviewAutomationUploadInput,
  type PreviewAutomationWaitForInput,
  PreviewClearProfileError,
  type PreviewEvent,
  type PreviewNavStatus,
  type PreviewSessionSnapshot,
  type PreviewViewportSetting,
  ThreadId,
  SERVER_BROWSER_AUTOMATION_CLIENT_ID,
  type PreviewAppearancePreference,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { normalizePreviewUrl } from "@t3tools/shared/preview";
import { resolvePreviewViewport } from "@t3tools/shared/previewViewport";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { constVoid } from "effect/Function";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ApiKeyStore from "../secrets/ApiKeyStore.ts";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type {
  BrowserContext,
  CDPSession,
  Dialog,
  Download,
  FileChooser,
  Frame,
  Page,
  Request,
} from "playwright-core";

import { PENDING_ATTACHMENT_THREAD_SEGMENT } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import { resolveRootCliCommand } from "../cli/invocation.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PreviewAutomationBroker from "../mcp/PreviewAutomationBroker.ts";
import * as DesktopBrowserChannel from "./DesktopBrowserChannel.ts";
import * as PreviewManager from "./Manager.ts";
import * as ServerBrowserPage from "./ServerBrowserPage.ts";
import { isEphemeralServerTabSnapshot, savedPage } from "./ServerBrowserTabs.ts";
import * as PreviewBrowser from "./PreviewBrowser.ts";
import * as PreviewBrowserHost from "./PreviewBrowserHost.ts";
import {
  createOsOwnerProfileKeyring,
  createSealedOwnerProfileStore,
} from "./SealedOwnerProfileStore.ts";
import { presentAsChrome, ServerBrowserContexts } from "./ServerBrowserContexts.ts";
import { BrowserControlInterrupted, SessionControl } from "./SessionControl.ts";
import { sweepCrashDownloads } from "./BrowserDownloadCleanup.ts";

const SERVER_HOST_CLIENT_ID = SERVER_BROWSER_AUTOMATION_CLIENT_ID;
const RENDER_SCALE = 2;
// Chromium allows three unacked frames, so 100 ms pacing caps viewers near 30 fps.
const SCREENCAST_ACK_PACE_MS = 100;
const SCREENCAST_SETTLE_MS = 200;
// Only scrolling triggers reduced-quality motion frames; animations stay sharp.
const SCREENCAST_MOTION_FRAMES = 4;
const SCREENCAST_MOTION_WINDOW_MS = 300;
const SCREENCAST_MOTION_QUALITY = 50;
const HOST_RECONNECT_DELAY = "1 second";
/** How long a new tab waits for the desktop app to mount it before running headless. */
const DESKTOP_ATTACH_TIMEOUT = "10 seconds";
const VIEWER_OUTPUT_LIMIT = 64;
/** Playwright refuses this much or more from memory; such files reach the page by path. */
const UPLOAD_BY_PATH_BYTES = 50 * 1024 * 1024;
const RECORDING_SCREENCAST = { format: "jpeg", quality: 90, everyNthFrame: 1 } as const;
const decodeViewportSetting = Schema.decodeUnknownSync(PreviewViewportSettingSchema);
/** The agent cursor glides to its target, then pulses just before the press, like desktop tabs. */
const AGENT_CURSOR_MOVE_MS = 160;
const AGENT_CURSOR_CLICK_LEAD_MS = 40;

const sleepUntil = (deadline: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, deadline - Date.now())));

// Touch viewers raise the keyboard for editable targets, including opaque frames.
const EDITABLE_AT_POINT_SCRIPT = `(x, y) => {
  let element = document.elementFromPoint(x, y);
  while (element && element.shadowRoot) {
    const inner = element.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === element) break;
    element = inner;
  }
  if (element && element.tagName === "LABEL" && element.control) element = element.control;
  if (!element) return false;
  if (element.tagName === "IFRAME" || element.tagName === "FRAME") return true;
  if (element.isContentEditable) return true;
  if (element.tagName === "TEXTAREA") return !element.disabled && !element.readOnly;
  if (element.tagName !== "INPUT") return false;
  const nonText = ["button", "checkbox", "color", "file", "hidden", "image", "radio", "range", "reset", "submit"];
  return !nonText.includes(element.type) && !element.disabled && !element.readOnly;
}`;
const UNATTACHED_FILL_VIEWPORT = { width: 1280, height: 800 } as const;
const NAVIGATION_TIMEOUT_MS = 15_000;
/** Past a request's own deadline, but inside the broker's one second of grace. */
const UNANSWERED_AFTER_MS = 500;
/** Operations whose page work takes its own `timeoutMs`. */
const PAGE_TIMED_OPERATIONS: ReadonlySet<string> = new Set([
  "click",
  "drag",
  "hover",
  "select",
  "type",
  "upload",
  "waitFor",
]);
/** A dialog someone answers this soon does not interrupt the call that met it. */
const DIALOG_ANSWER_MS = 1_000;
/** A page that answers nothing for this long is stuck in its own script. */
const FROZEN_PAGE_MS = 2_000;
/** How long a viewer that comes or leaves waits for a page that may be frozen. */
const VIEWER_PAGE_WAIT_MS = 1_000;
const RESIZE_ANSWER_WAIT_MS = 250;
const STILL_TIMEOUT_MS = 5_000;
const TITLE_TIMEOUT_MS = 1_000;
/** Many pages change their address first and name themselves a moment later, so look again. */
const TITLE_LOOKS_MS = [0, 1_000, 5_000] as const;
const PRESS_NOTICE_MS = 300;
/** A pointer step this old is skipped once a newer one is waiting. */
const STALE_MOVE_MS = 1_000;
/**
 * How often a tab's page may crash within the window and be loaded again. Nobody may be watching
 * this browser, so a page that takes a while to use up its memory must not go round for ever.
 */
const PAGE_CRASH_LIMIT = 3;
const PAGE_CRASH_WINDOW_MS = 10 * 60_000;
/** What a viewer asks of the browser rather than of the page. */
const LEAVES_PAGE: ReadonlySet<unknown> = new Set(["navigate", "history", "reload"]);
/** Actions that succeed once a dialog they opened holds the page. */
const ACTS_ON_PAGE: ReadonlySet<string> = new Set([
  "click",
  "drag",
  "hover",
  "press",
  "scroll",
  "select",
  "type",
  "upload",
]);
const VIEWER_NAVIGATION_OPTIONS = { waitUntil: "commit", timeout: NAVIGATION_TIMEOUT_MS } as const;
const ACTION_TIMELINE_LIMIT = 50;

export class ServerBrowserTabNotFoundError extends Schema.TaggedError<ServerBrowserTabNotFoundError>()(
  "ServerBrowserTabNotFoundError",
  { threadId: Schema.String, tabId: Schema.String },
) {
  override get message(): string {
    return "The server preview tab does not exist.";
  }
}

const isTabNotFound = Schema.is(ServerBrowserTabNotFoundError);
const isHostSetupError = Schema.is(
  Schema.Union([
    PreviewBrowserHost.PreviewBrowserSandboxError,
    PreviewBrowserHost.PreviewBrowserLibrariesError,
  ]),
);

/** Failures whose message names the reason and the way out, for a person and an agent alike. */
const isExplainedLaunchFailure = Schema.is(
  Schema.Union([
    PreviewBrowser.PreviewBrowserInstallError,
    PreviewBrowser.PreviewBrowserInstallingError,
    PreviewBrowser.PreviewBrowserUnsupportedError,
    PreviewBrowserHost.PreviewBrowserSandboxError,
    PreviewBrowserHost.PreviewBrowserLibrariesError,
    PreviewBrowserHost.PreviewBrowserStartError,
  ]),
);

export class ServerBrowserLaunchError extends Schema.TaggedError<ServerBrowserLaunchError>()(
  "ServerBrowserLaunchError",
  { cause: Schema.Defect() },
) {
  /** False when this one attempt failed, such as on a page that closed meanwhile. */
  get explained(): boolean {
    return isExplainedLaunchFailure(this.cause);
  }
  override get message(): string {
    return isExplainedLaunchFailure(this.cause)
      ? this.cause.message
      : "This browser tab could not open. Try again.";
  }
}

const isLaunchError = Schema.is(ServerBrowserLaunchError);
const isInstallingError = Schema.is(PreviewBrowser.PreviewBrowserInstallingError);

export type ServerBrowserViewerOutput =
  | {
      readonly _tag: "frame";
      readonly data: Uint8Array;
      readonly ack: Effect.Effect<void>;
    }
  | { readonly _tag: "viewport"; readonly width: number; readonly height: number }
  | {
      readonly _tag: "control";
      readonly canOperate: boolean;
      readonly controller: "agent" | "you" | "another-viewer" | "unclaimed";
      readonly generation: number;
      readonly dialog: {
        readonly dialogId: string;
        readonly type: string;
        readonly message: string;
        readonly defaultValue: string;
      } | null;
    }
  | {
      readonly _tag: "probe";
      readonly x: number;
      readonly y: number;
      readonly editable: boolean;
    }
  | { readonly _tag: "clipboard"; readonly text: string }
  | { readonly _tag: "find"; readonly sequence: number; readonly found: boolean | null }
  | {
      readonly _tag: "pointer";
      readonly phase: "move" | "click";
      readonly x: number;
      readonly y: number;
      readonly sequence: number;
    }
  | {
      readonly _tag: "fileChooser";
      readonly id: string;
      readonly multiple: boolean;
      readonly accept: string;
    }
  | { readonly _tag: "fileChooserClosed"; readonly id: string }
  /** The page this viewer controls opened a new tab; the viewer shows it, as a browser would. */
  | { readonly _tag: "popup"; readonly tabId: string }
  | {
      readonly _tag: "download";
      readonly id: string;
      readonly fileName: string;
      readonly sizeBytes: number;
    }
  | { readonly _tag: "gone" }
  /** The page is still open, but this connection to it ended; the viewer reconnects. */
  | { readonly _tag: "reconnect" };

export interface ServerBrowserViewer {
  readonly output: Queue.Dequeue<ServerBrowserViewerOutput>;
  readonly input: (message: unknown) => Effect.Effect<void>;
}

export class ServerBrowser extends Context.Service<
  ServerBrowser,
  {
    readonly attachViewer: (input: {
      readonly threadId: string;
      readonly tabId: string;
      readonly maxWidth: number;
      readonly maxHeight: number;
      readonly quality: number;
      readonly canOperate: boolean;
    }) => Effect.Effect<
      ServerBrowserViewer,
      ServerBrowserTabNotFoundError | ServerBrowserLaunchError,
      Scope.Scope
    >;
    /**
     * Gives a page's open file picker the files a viewer uploaded, by path, and
     * closes it. No files cancels the pick. False when that picker is gone.
     */
    readonly answerFileChooser: (input: {
      readonly threadId: string;
      readonly tabId: string;
      readonly chooserId: string;
      readonly files: ReadonlyArray<{
        readonly name: string;
        readonly mimeType: string;
        readonly buffer: Buffer;
      }>;
    }) => Effect.Effect<boolean>;
    /** A finished download of a live tab, for the authenticated download route. */
    readonly openDownload: (input: {
      readonly threadId: string;
      readonly tabId: string;
      readonly downloadId: string;
    }) => Effect.Effect<Option.Option<{ readonly path: string; readonly fileName: string }>>;
    /** Deletes a human profile's server-side storage, closing its open tabs first. */
    readonly clearProfile: (profileId: string) => Effect.Effect<void, PreviewClearProfileError>;
    /**
     * Records a client's browser profiles for agents' preview_open. In memory:
     * clients report again on connect and whenever the list changes.
     */
    readonly reportProfiles: (input: PreviewReportProfilesInput) => Effect.Effect<void>;
  }
>()("t3/preview/ServerBrowser") {}

interface ViewerState {
  readonly id: string;
  readonly canOperate: boolean;
  readonly pressedKeys: Map<
    string,
    { readonly key: string; readonly code: string; readonly windowsVirtualKeyCode: number }
  >;
  readonly pressedButtons: Map<"left" | "middle" | "right", { x: number; y: number }>;
  readonly push: (output: ServerBrowserViewerOutput) => void;
  readonly pause: () => Promise<void>;
  readonly resume: () => Promise<void>;
  scrolledAt: number;
  /** Panel bounds, retained in fixed mode; passive viewers never request a size. */
  requestedSize: { width: number; height: number; order: number } | null;
}

interface EncoderWindow {
  __t3Recorder: {
    cursor(x: number, y: number, click: boolean): void;
    frame(data: string, width: number): Promise<boolean>;
    stop(): Promise<{
      mimeType: string | null;
      count: number;
      bytes: number;
      /** How long the recording is when it reached its size limit and ended there. */
      fullAfterMs: number | null;
    }>;
    chunk(index: number): Promise<string>;
  };
}

interface Recording {
  readonly agentSessionId: string;
  readonly encoder: Page;
  readonly session: CDPSession;
  readonly startedAt: string;
  /** Frames still being handed to the encoder; stopping waits for them. */
  readonly framesInFlight: Set<Promise<void>>;
}

interface ServerTab {
  readonly threadId: ThreadId;
  readonly tabId: string;
  readonly page: Page;
  readonly cdp: CDPSession;
  /** Sessions of the page's frames that run in their own process. */
  readonly frameSessions: Map<Frame, CDPSession>;
  readonly createdAt: number;
  /** The agent's latest request on this tab; idle agent tabs close. */
  usedAt: number;
  readonly viewers: Set<ViewerState>;
  readonly consoleEntries: Array<PreviewAutomationConsoleEntry>;
  readonly networkEntries: Array<PreviewAutomationNetworkEntry>;
  readonly actionTimeline: Array<PreviewAutomationActionEvent>;
  readonly control: SessionControl;
  /** The tab's own storage context, closed with it. Popups share their opener's. */
  readonly isolatedContext: boolean;
  /** True when the tab (or its opener) runs in throwaway incognito storage, never an owner profile. */
  readonly ephemeralContext: boolean;
  /**
   * Set when the desktop app renders this tab. The server drives the desktop's
   * page; the desktop owns its size, storage, and window.
   */
  readonly desktop: { readonly close: () => Promise<void> } | null;
  readonly profileId: string | undefined;
  /** Set when a page in another tab opened this one with `window.open` or a link. */
  readonly openerTabId: string | undefined;
  /** Finished downloads, newest last; files live until the tab closes. */
  readonly downloads: Array<ServerDownload>;
  /** Of these, the ones a person started that arrived while nobody was driving the page. */
  notOffered: Array<ServerDownload>;
  /** Downloads still arriving or being kept; they end with the tab. */
  readonly saving: Set<Download>;
  /**
   * A page's open file picker, waiting for the controlling viewer's files. Its
   * id is reissued for each viewer it is offered to, so only that viewer can answer.
   */
  fileChooser: {
    readonly id: string;
    readonly chooser: FileChooser;
    readonly accept: string;
    readonly offeredTo: string | null;
  } | null;
  dialog: { readonly id: string; readonly handle: Dialog } | null;
  setting: PreviewViewportSetting;
  colorScheme: PreviewAppearancePreference;
  zoomFactor: number;
  loading: boolean;
  /** Counts the reports of what the page shows; only the newest goes on. */
  titleLook: number;
  closing: boolean;
  /** The page crashed and the tab goes on in a new one. */
  crashed: boolean;
  recording: Recording | null;
  initialNavigation: Promise<void> | null;
  /** The first agent request must see the restored document, never about:blank. */
  restoring: Promise<void> | null;
  /** The pre-restart URL when opened with replacePage, so navigating back to it still notifies. */
  restoredUrl: string | null;
  /** Each agent gets the reload notice on its own first successful use. */
  notifiedAfterReload: Set<string> | null;
  manualReloadUrl: string | null;
  /** The method follows the committed document across same-document navigations. */
  fromForm: boolean;
  /** Counts main-frame navigation requests, so late events can tell they were superseded. */
  navigationGeneration: number;
  /**
   * The latest main-frame navigation, when it aborted, to tell a navigation's
   * download from a page's. The timer settles it if no download follows.
   */
  abortedNavigation: {
    readonly url: string;
    readonly generation: number;
    readonly timer: ReturnType<typeof setTimeout>;
  } | null;
  /** Agent starts still queued or running, so a stop sent meanwhile waits its turn. */
  pendingRecordingStarts: number;
  /** Serializes captures and recording start/stop. */
  captureLock: Promise<void>;
  /** Scaled captures rendering now; screencasts stay stopped meanwhile. */
  capturing: number;
}

interface ServerDownload {
  readonly id: string;
  readonly fileName: string;
  readonly path: string;
  readonly sizeBytes: number;
  readonly url: string;
  readonly completedAt: string;
}

/** One agent session and the whole server; each tab holds a renderer process. */
/**
 * Operations an agent may run on any tab in its thread, even while a human
 * drives it. Evaluate is not one: page script can change anything, so it needs
 * the same control as clicking.
 */
const READ_OPERATIONS: ReadonlySet<PreviewAutomationRequest["operation"]> = new Set([
  "status",
  "snapshot",
  "waitFor",
]);

const AGENT_TAB_LIMIT = 8;
const SERVER_TAB_LIMIT = 32;
/** Concurrent popups an unclaimed human tab may still open when already at the server tab limit. */
const HUMAN_POPUP_RESERVE = 4;
/** Agent tabs nobody watches close after this long without an agent request. */
const AGENT_TAB_IDLE_MS = 30 * 60 * 1000;
const IDLE_SWEEP_INTERVAL = "1 minute";

const DOWNLOAD_LIMIT = 20;
/** How long an aborted navigation waits for the download that usually explains it. */
const ABORTED_NAVIGATION_DOWNLOAD_WAIT_MS = 5_000;
const DOWNLOAD_MAX_BYTES = 1024 * 1024 * 1024;

// A form response can redirect to a GET, or change its address with history.pushState.
const submittedForm = (navigation: Request) => {
  for (let request: Request | null = navigation; request; request = request.redirectedFrom?.()) {
    if (request.method?.() !== "GET") return true;
  }
  return false;
};

const tabKey = (threadId: string, tabId: string) => `${threadId}\u0000${tabId}`;

/**
 * Whether a restricted caller may list or close a preview session snapshot: an ephemeral
 * server tab owned by the caller's own agent session.
 */
export const isOwnRestrictedServerTab = (
  snapshot: Pick<PreviewSessionSnapshot, "runtime" | "automationOwner" | "profileId">,
  agentSessionId: string,
): boolean => isEphemeralServerTabSnapshot(snapshot) && snapshot.automationOwner === agentSessionId;

const pushBounded = <A>(
  buffer: Array<A>,
  entry: A,
  limit = ServerBrowserPage.DIAGNOSTIC_BUFFER_LIMIT,
) => {
  buffer.push(entry);
  if (buffer.length > limit) buffer.splice(0, buffer.length - limit);
};

const viewportSettingsEqual = (left: PreviewViewportSetting, right: PreviewViewportSetting) =>
  left._tag === right._tag &&
  (left._tag === "fill" ||
    (right._tag !== "fill" && left.width === right.width && left.height === right.height));

const fixedViewportSize = (setting: PreviewViewportSetting) =>
  setting._tag === "fill" ? null : { width: setting.width, height: setting.height };

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;

const num = (value: unknown, fallback = 0) =>
  typeof value === "number" && Number.isFinite(value) ? value : fallback;

const modifiersOf = (message: Record<string, unknown>) => {
  const value = num(message.modifiers);
  return Number.isInteger(value) && value >= 0 && value < 16 ? value : 0;
};

/** What a Mac's text fields do on Option and on Cmd with these keys. */
const MAC_TEXT_KEYS: Readonly<Record<string, Partial<Record<1 | 4, string>>>> = {
  ArrowLeft: { 1: "moveWordLeft", 4: "moveToLeftEndOfLine" },
  ArrowRight: { 1: "moveWordRight", 4: "moveToRightEndOfLine" },
  ArrowUp: { 4: "moveToBeginningOfDocument" },
  ArrowDown: { 4: "moveToEndOfDocument" },
  Backspace: { 1: "deleteWordBackward", 4: "deleteToBeginningOfLine" },
  Delete: { 1: "deleteWordForward" },
};

// Cmd shortcuts from Apple viewers are no editing shortcut for Linux or headless
// Chromium, so they carry the command. Ctrl already works natively on Linux,
// except copy and cut, which headless Chromium only runs as commands.
const editingCommand = (key: string, modifiers: number) => {
  const modifier = modifiers & 0b0111;
  const text = modifier === 1 || modifier === 4 ? MAC_TEXT_KEYS[key]?.[modifier] : undefined;
  if (text !== undefined) {
    const selects = (modifiers & 8) !== 0 && text.startsWith("move");
    return { commands: [selects ? `${text}AndModifySelection` : text] };
  }
  if (modifier !== 2 && modifier !== 4) return null;
  const lower = key.toLowerCase();
  const command =
    lower === "c"
      ? "copy"
      : lower === "x"
        ? "cut"
        : modifier !== 4
          ? null
          : lower === "a"
            ? "selectAll"
            : lower === "z"
              ? modifiers & 8
                ? "redo"
                : "undo"
              : null;
  return command ? { commands: [command] } : null;
};

/**
 * A paste in pieces, none of which ends inside a character: Chrome takes longer and longer over
 * one long insertion, and none at all over a much longer one. Clients send pieces themselves now;
 * older ones sent the whole text at once.
 */
const pastePieces = (text: string): ReadonlyArray<string> => {
  const pieces: Array<string> = [];
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + PREVIEW_STREAM_TEXT_MAX_CHARS, text.length);
    if (/[\ud800-\udbff]/.test(text.charAt(end - 1)) && end < text.length) end -= 1;
    pieces.push(text.slice(start, end));
    start = end;
  }
  return pieces;
};

const CLIPBOARD_TEXT_LIMIT = 1024 * 1024;
const CLIPBOARD_WORLD = "t3-preview-clipboard";
// Headless Chromium shares one clipboard between every context, so the copy
// a viewer's copy or cut key makes is read from this world instead of the
// clipboard. Page scripts cannot see the world, and only a copy made while a
// real key is handled counts.
export const CLIPBOARD_SCRIPT = `(() => {
  let keying = false;
  let copied = "";
  // The same Ctrl or Cmd + C or X that editingCommand sends as copy or cut.
  addEventListener("keydown", (event) => {
    if (!event.isTrusted || event.altKey || event.ctrlKey === event.metaKey) return;
    const key = event.key.toLowerCase();
    if (key !== "c" && key !== "x") return;
    keying = true;
    copied = "";
    setTimeout(() => { keying = false; });
  }, true);
  const selection = () => {
    let field = document.activeElement;
    while (field?.shadowRoot?.activeElement) field = field.shadowRoot.activeElement;
    if (field instanceof HTMLInputElement && field.type.toLowerCase() === "password") return "";
    if ((field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) && field.selectionStart !== null)
      return field.value.slice(field.selectionStart, field.selectionEnd ?? field.selectionStart);
    return String(document.getSelection() ?? "");
  };
  const record = (text) => {
    copied = String(text ?? "").slice(0, ${CLIPBOARD_TEXT_LIMIT});
  };
  // Capturing at window runs before page handlers can stop the event, and
  // before cut removes the selection.
  const snapshot = (event) => {
    if (keying && event.isTrusted) record(selection());
  };
  // Bubbling back to window picks up text a page handler set instead.
  const replace = (event) => {
    if (keying && event.isTrusted && event.defaultPrevented) record(event.clipboardData?.getData("text/plain"));
  };
  for (const type of ["copy", "cut"]) {
    addEventListener(type, snapshot, true);
    addEventListener(type, replace);
  }
  globalThis.takeCopy = () => {
    const text = copied;
    copied = "";
    return text;
  };
})();`;

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const downloadsRoot = NodePath.join(config.stateDir, "server-browser", "downloads");
  // Run before accepting tabs: no file from this runtime exists yet.
  yield* Effect.tryPromise(() => sweepCrashDownloads(downloadsRoot)).pipe(
    Effect.catch((cause) =>
      Effect.logWarning("Could not clean previous browser downloads", { cause }),
    ),
  );
  const host = { platform: yield* HostProcess.Platform, arch: yield* HostProcess.Architecture };
  const manager = yield* PreviewManager.PreviewManager;
  const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const previewBrowser = yield* PreviewBrowser.PreviewBrowser;
  const desktopChannel = yield* DesktopBrowserChannel.DesktopBrowserChannel;
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  const launchServices = yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner>();
  // The fix every host error names, rendered for how this server was launched.
  const setupCommand = yield* resolveRootCliCommand(PreviewBrowserHost.SETUP_SUBCOMMAND);

  const tabs = new Map<string, ServerTab>();
  // Keep the original order when a later tab is viewed first. No page exists until first use.
  type RestoredTab = PreviewSessionSnapshot & { usedAt: number };
  type KnownTab = ServerTab | RestoredTab;
  const startedAt = yield* Clock.currentTimeMillis;
  const restored = new Map<string, RestoredTab>();
  for (const snapshot of yield* manager.serverSessions) {
    restored.set(tabKey(snapshot.threadId, snapshot.tabId), { ...snapshot, usedAt: startedAt });
  }
  const knownTabs = (): Iterable<KnownTab> => {
    if (restored.size === 0) return tabs.values();
    const all = new Map<string, KnownTab>(restored);
    for (const [key, tab] of tabs) all.set(key, tab);
    return all.values();
  };
  const agentOf = (tab: KnownTab) =>
    "page" in tab ? tab.control.agentId : (tab.automationOwner ?? null);
  const visible = (tab: KnownTab) => "page" in tab && tab.viewers.size > 0;
  let stopping = false;
  const pendingTabs = new Map<
    string | symbol,
    {
      owner: string | undefined;
      popup?: boolean;
      opening?: Promise<ServerTab>;
    }
  >();
  /** Recording starts still finding their tab, which takes a while when its page is reopening. */
  const startsFindingTab = new Set<{
    readonly request: PreviewAutomationRequest;
    readonly found: Promise<ServerTab | null>;
  }>();
  /** Sessions closed while their tab was still opening; the open discards its page. */
  const closedPendingTabs = new Set<string>();
  /** Popup pages waiting for the tab their `opened` event creates. */
  const adoptedPages = new Map<
    string,
    {
      readonly page: Page;
      readonly openerTabId: string;
      readonly ephemeralContext: boolean;
      readonly fromForm: boolean;
    }
  >();
  /** Tabs opened by a restricted caller: never attach to the desktop host, always isolated headless. */
  const forceIsolatedTabs = new Set<string>();
  /** When each tab's page crashed lately. */
  const pageCrashes = new Map<string, ReadonlyArray<number>>();
  /** Sessions the manager closed, so their tabs end for good. Pruned once dropped. */
  const closedSessions = new Set<string>();
  let hostConnectionId: string | null = null;
  let viewerResizeOrder = 0;

  const profilesDir = NodePath.join(config.stateDir, "server-browser", "profiles");
  const pairedStore = yield* Effect.serviceOption(ApiKeyStore.ApiKeyStore);
  const pairedBrowserPeer = Option.isSome(pairedStore) ? pairedStore.value.browserPeer : undefined;
  const browserImports = Option.isSome(pairedStore) ? pairedStore.value.browserImports : undefined;
  const contexts = new ServerBrowserContexts({
    platform: host.platform,
    ...(browserImports ? { browserImports } : {}),
    onStorageWarning: (message, details) => {
      runFork(Effect.logWarning(message, details));
    },
    ...(pairedBrowserPeer ? { peer: pairedBrowserPeer } : {}),
    ...(pairedBrowserPeer || browserImports
      ? {
          sealedProfiles: createSealedOwnerProfileStore({
            profilesDir,
            keyring: createOsOwnerProfileKeyring(config.stateDir),
          }),
        }
      : {}),
    profilesDir,
    executable: () => Effect.runPromise(previewBrowser.executable),
    // Playwright's launch error drops Chrome's own output; its sandbox note survives.
    diagnose: async (executable, cause) =>
      (await Effect.runPromiseWith(launchServices)(
        PreviewBrowserHost.diagnoseLaunchFailure({
          executable,
          setupCommand,
          output: /sandboxing failed/i.test(String(cause))
            ? PreviewBrowserHost.NO_SANDBOX_SIGNATURE
            : "",
        }),
      )) ?? PreviewBrowserHost.startFailure(cause),
    onContextClose: (context) => {
      for (const tab of tabs.values()) {
        if (tab.page.context() === context) pageClosed(tab);
      }
    },
  });

  const dialogStatus = (tab: ServerTab) =>
    tab.dialog
      ? {
          dialogId: tab.dialog.id,
          type: tab.dialog.handle.type(),
          message: tab.dialog.handle.message().slice(0, 4000),
          defaultValue: tab.dialog.handle.defaultValue().slice(0, 4000),
        }
      : null;

  const broadcastControl = (tab: ServerTab) => {
    for (const viewer of tab.viewers)
      viewer.push({
        _tag: "control",
        canOperate: viewer.canOperate,
        controller:
          tab.control.controller === viewer.id
            ? "you"
            : tab.control.controller !== null
              ? "another-viewer"
              : tab.control.agentId !== null
                ? "agent"
                : "unclaimed",
        generation: tab.control.generation,
        dialog: dialogStatus(tab),
      });
  };

  const resolveDialog = async (tab: ServerTab, input: PreviewAutomationDialogInput) => {
    const dialog = tab.dialog;
    if (!dialog) throw new Error("No dialog is pending.");
    // Older clients omit the id. A delayed answer must never apply to a replacement dialog.
    if (input.dialogId !== undefined && dialog.id !== input.dialogId) {
      throw new BrowserControlInterrupted(
        "The browser dialog changed. Read preview_status again.",
        "dialogPending",
      );
    }
    try {
      if (input.accept) await dialog.handle.accept(input.promptText);
      else await dialog.handle.dismiss();
    } finally {
      // Playwright answers a dialog once, so one that failed cannot be asked again.
      if (tab.dialog === dialog) tab.dialog = null;
      ServerBrowserPage.invalidateRefs(tab.page);
      broadcastControl(tab);
    }
  };

  /** A dialog closes without us when the tab leaves its page or someone answers it on the Mac. */
  const dialogClosed = (tab: ServerTab) => {
    const { dialog } = tab;
    if (!dialog) return;
    tab.dialog = null;
    // Until it is answered here too, Playwright takes the page for held.
    void dialog.handle.dismiss().catch(constVoid);
    broadcastControl(tab);
  };

  // A tab's page starts on about:blank; going back there shows a blank page under the old URL.
  const canGoBack = (history: { currentIndex: number; entries: Array<{ url: string }> } | null) =>
    history !== null &&
    history.currentIndex > 0 &&
    !(history.currentIndex === 1 && history.entries[0]?.url === "about:blank");

  const report = (tab: ServerTab, navStatus: PreviewNavStatus, shownUrl?: string) => {
    const shownPage =
      shownUrl !== undefined
        ? savedPage(shownUrl, tab.fromForm)
        : navStatus._tag === "Idle"
          ? null
          : undefined;
    void tab.cdp
      .send("Page.getNavigationHistory")
      .catch(() => null)
      .then((history) => {
        if (stopping || tab.closing) return;
        const index = history?.currentIndex ?? 0;
        const count = history?.entries.length ?? 0;
        runFork(
          manager
            .reportStatus({
              threadId: tab.threadId,
              tabId: tab.tabId,
              serverControlled: true,
              ...(shownPage === undefined ? {} : { shownPage }),
              navStatus,
              canGoBack: canGoBack(history),
              canGoForward: index < count - 1,
            })
            .pipe(Effect.ignore),
        );
      });
  };

  /** A frozen page never says its title. */
  const readTitle = (tab: ServerTab) =>
    ServerBrowserPage.withDeadline(
      tab.page.title(),
      TITLE_TIMEOUT_MS,
      () => new Error("The page did not say its title."),
    ).catch(() => "");

  /** Tells clients the address and title of the page in the tab, also while parts of it still load. */
  const reportShown = async (tab: ServerTab) => {
    const url = tab.page.url();
    // Chromium's error page loads after `requestfailed` and must not clear LoadFailed.
    if (url === "about:blank" || url.startsWith("chrome-error://")) return;
    const { loading } = tab;
    const look = ++tab.titleLook;
    let shown: string | undefined;
    for (const wait of TITLE_LOOKS_MS) {
      if (wait > 0) await sleepUntil(Date.now() + wait);
      const title = (await readTitle(tab)).slice(0, 512);
      // A navigation that started meanwhile, or the end of this one, owns the status now.
      if (
        tab.closing ||
        tab.titleLook !== look ||
        tab.loading !== loading ||
        tab.page.url() !== url
      )
        return;
      // No answer the second time, such as from a page with an open dialog, takes no title away.
      if (title === shown || (title === "" && shown !== undefined)) continue;
      shown = title;
      report(tab, { _tag: loading ? "Loading" : "Success", url: url.slice(0, 2048), title }, url);
    }
  };

  const reportLiveTabs = () => {
    const connectionId = hostConnectionId;
    if (connectionId === null) return;
    runFork(
      environment.getEnvironmentId.pipe(
        Effect.flatMap((environmentId) =>
          broker.focusHost({
            clientId: SERVER_HOST_CLIENT_ID,
            environmentId,
            connectionId,
            focused: true,
            liveTabs: [...knownTabs()].map((tab) => ({
              threadId: ThreadId.make(tab.threadId),
              tabId: tab.tabId,
              visible: visible(tab),
            })),
          }),
        ),
      ),
    );
  };

  /** The CSS size the page lays out in: the viewport shrunk by the tab's zoom, as Chrome zooms. */
  const layoutSize = (tab: ServerTab) => {
    const size = tab.page.viewportSize();
    if (!size || tab.desktop) return size;
    return {
      width: Math.max(1, Math.round(size.width / tab.zoomFactor)),
      height: Math.max(1, Math.round(size.height / tab.zoomFactor)),
    };
  };

  /**
   * Zooms a headless page as Chrome's zoom does: it lays out in fewer CSS
   * pixels and draws each one larger, so frames keep their size. The desktop
   * zooms the pages it renders itself.
   */
  const applyZoom = async (tab: ServerTab) => {
    if (tab.desktop) return;
    const size = tab.page.viewportSize();
    if (!size) return;
    if (tab.zoomFactor === 1) {
      // Playwright's own override carries the plain viewport.
      await tab.page.setViewportSize(size);
      return;
    }
    const layout = layoutSize(tab)!;
    await tab.cdp.send("Emulation.setDeviceMetricsOverride", {
      width: layout.width,
      height: layout.height,
      deviceScaleFactor: RENDER_SCALE * tab.zoomFactor,
      mobile: false,
    });
  };

  const broadcastViewport = (tab: ServerTab) => {
    const size = layoutSize(tab);
    if (!size) return;
    for (const viewer of tab.viewers) viewer.push({ _tag: "viewport", ...size });
  };

  const applySetting = async (tab: ServerTab, setting: PreviewViewportSetting) => {
    tab.setting = setting;
    // The desktop lays its webview out at the published setting itself.
    if (tab.desktop) return;
    const size =
      fixedViewportSize(setting) ??
      [...tab.viewers]
        .map((viewer) => viewer.requestedSize)
        .filter((requested) => requested !== null)
        .sort((left, right) => right.order - left.order)[0] ??
      UNATTACHED_FILL_VIEWPORT;
    await tab.page.setViewportSize({ width: size.width, height: size.height });
    await applyZoom(tab);
    broadcastViewport(tab);
  };

  /** Applies a tab's published appearance and, for headless tabs, zoom. */
  const applyRendering = async (tab: ServerTab, snapshot: PreviewSessionSnapshot) => {
    const colorScheme = snapshot.colorScheme ?? "system";
    if (colorScheme !== tab.colorScheme) {
      tab.colorScheme = colorScheme;
      await tab.page.emulateMedia({ colorScheme: colorScheme === "system" ? null : colorScheme });
    }
    const zoomFactor = snapshot.zoomFactor ?? 1;
    if (zoomFactor !== tab.zoomFactor && !tab.desktop) {
      tab.zoomFactor = zoomFactor;
      await applyZoom(tab);
      broadcastViewport(tab);
    }
  };

  /** Whether the preview session for a tab still exists. */
  const sessionOpen = (tab: ServerTab) => !closedSessions.has(tabKey(tab.threadId, tab.tabId));

  const reportRecording = (tab: ServerTab, agentRecording: boolean) =>
    runFork(
      manager
        .adjust({ threadId: tab.threadId, tabId: tab.tabId, agentRecording })
        .pipe(Effect.ignore),
    );

  const dropTab = (
    tab: ServerTab,
    closeSession: boolean,
    /** Why the page went while its tab goes on in a new one, which the viewers then connect to. */
    replaced?: Error,
  ) => {
    const key = tabKey(tab.threadId, tab.tabId);
    if (tabs.get(key) !== tab) return;
    tabs.delete(key);
    tab.closing = true;
    clearAbortedNavigation(tab);
    // A desktop page outlives the connection unless its session closed with it.
    const continues = !closeSession && sessionOpen(tab) && (tab.desktop || replaced);
    if (continues && tab.recording) reportRecording(tab, false);
    const end = continues ? "reconnect" : "gone";
    for (const viewer of tab.viewers) viewer.push({ _tag: end });
    void tab.control.close(replaced).catch(constVoid);
    // The desktop owns its page; letting go only ends this connection.
    if (tab.desktop) void tab.desktop.close().catch(constVoid);
    else void tab.page.close().catch(constVoid);
    // A tab that goes on keeps its private storage.
    if (tab.isolatedContext && !replaced) void tab.page.context().close().catch(constVoid);
    void tab.recording?.encoder.close().catch(constVoid);
    for (const download of tab.saving) void download.cancel().catch(constVoid);
    void NodeFSP.rm(downloadDir(tab), { recursive: true, force: true }).catch(constVoid);
    reportLiveTabs();
    if (closeSession) {
      runFork(manager.close({ threadId: tab.threadId, tabId: tab.tabId }).pipe(Effect.ignore));
    }
  };

  const pageCrashed = () =>
    new ServerBrowserPage.ServerBrowserOperationError(
      "PreviewAutomationExecutionError",
      "the page crashed and its tab loads it again; take a new preview_snapshot",
    );

  /**
   * Playwright cannot reload a crashed page, so the tab goes on in a new one at the same address,
   * as the desktop app reloads its own. A page that keeps crashing closes its tab.
   */
  const replaceCrashedPage = async (tab: ServerTab) => {
    const { threadId, tabId } = tab;
    const key = tabKey(threadId, tabId);
    const now = Date.now();
    const crashes = (pageCrashes.get(key) ?? []).filter((at) => at > now - PAGE_CRASH_WINDOW_MS);
    // A popup of a private tab shares storage that only its opener's page can hand on.
    const sharesPrivateStorage = tab.ephemeralContext && !tab.isolatedContext;
    tab.crashed = !tab.desktop && !sharesPrivateStorage && crashes.length < PAGE_CRASH_LIMIT;
    if (!tab.crashed) return dropTab(tab, true);
    const { sessions } = await Effect.runPromise(manager.list({ threadId }));
    const session = sessions.find((candidate) => candidate.tabId === tabId);
    const webUrl = (candidate: string | undefined) => {
      if (candidate === undefined || !/^https?:\/\//i.test(candidate)) return null;
      return URL.canParse(candidate) ? candidate : null;
    };
    const shown = tab.page.url();
    // Chrome shows a page that failed to load at an address of its own.
    const failed = shown.startsWith("chrome-error://");
    const meant = session?.navStatus;
    // A page that crashed before it arrived anywhere was on its way to the session's address.
    // Never pass a non-web scheme (file:, data:, chrome-error:) to Playwright's page.goto.
    const url =
      webUrl(shown) ??
      (meant?._tag === "Loading" || (failed && meant?._tag === "LoadFailed")
        ? webUrl(meant.url)
        : null);
    if (!session || url === null) return dropTab(tab, true);
    if (tabs.get(key) !== tab) return;
    pageCrashes.set(key, [...crashes, now]);
    dropTab(tab, false, pageCrashed());
    if (tab.isolatedContext) forceIsolatedTabs.add(key);
    await ensureTab({ ...session, navStatus: { _tag: "Loading", url, title: "" } }).catch(() =>
      Effect.runPromise(manager.close({ threadId, tabId }).pipe(Effect.ignore)),
    );
  };

  /** Whether a page went because Chrome itself died, which takes every tab with it. */
  const browserDied = (tab: ServerTab) => !tab.desktop && contexts.browserDied(tab.page.context());

  /** A dying Chrome closes its pages first and is known to be gone a moment later. */
  const pageClosed = (tab: ServerTab) =>
    void setImmediate(() => {
      if (stopping) return;
      if (browserDied(tab)) void replaceCrashedPage(tab);
      else dropTab(tab, true);
    });

  /**
   * With a desktop app attached, a tab of a chat open there renders there, so a
   * new tab waits for its `<webview>` instead of launching headless.
   */
  const desktopRenders = (snapshot: PreviewSessionSnapshot) =>
    desktopChannel.available
      ? Effect.runPromise(
          desktopChannel.awaitAttached(
            { threadId: snapshot.threadId, tabId: snapshot.tabId },
            DESKTOP_ATTACH_TIMEOUT,
          ),
        )
      : Promise.resolve(false);

  /** Connects to the desktop's page for a tab, which it renders and the server drives. */
  const connectDesktop = async (snapshot: PreviewSessionSnapshot) => {
    const scope = await Effect.runPromise(Scope.make());
    try {
      const endpoint = await Effect.runPromise(
        desktopChannel
          .endpoint({ threadId: snapshot.threadId, tabId: snapshot.tabId })
          .pipe(Scope.provide(scope)),
      );
      const connected = await contexts.connectDesktopPage(endpoint);
      return {
        page: connected.page,
        close: async () => {
          await connected.browser.close().catch(constVoid);
          await Effect.runPromise(Scope.close(scope, Exit.void));
        },
      };
    } catch (cause) {
      await Effect.runPromise(Scope.close(scope, Exit.void));
      throw cause;
    }
  };

  const createTab = async (
    snapshot: PreviewSessionSnapshot,
    /** What the tab holds so far, for `ensureTab` to let go of when it does not open. */
    held: Array<{ readonly close: () => Promise<unknown> }>,
  ): Promise<ServerTab> => {
    const tabIdKey = tabKey(snapshot.threadId, snapshot.tabId);
    const adopted = adoptedPages.get(tabIdKey);
    adoptedPages.delete(tabIdKey);
    const forceIsolated = forceIsolatedTabs.delete(tabIdKey);
    const attached = adopted === undefined && !forceIsolated && (await desktopRenders(snapshot));
    const desktop = attached ? await connectDesktop(snapshot) : null;
    if (desktop ?? adopted) held.push(desktop ?? adopted!.page);
    // An agent tab without a profile (no client reported one) keeps throwaway storage.
    const isolatedContext =
      adopted === undefined &&
      desktop === null &&
      (forceIsolated || isEphemeralServerTabSnapshot(snapshot));
    const ephemeralContext =
      desktop === null && (isolatedContext || adopted?.ephemeralContext === true);
    const context =
      adopted?.page.context() ??
      desktop?.page.context() ??
      (await contexts.contextFor(
        snapshot.profileId ?? "default",
        isolatedContext ? tabKey(snapshot.threadId, snapshot.tabId) : undefined,
      ));
    if (isolatedContext) held.push(context);
    if (adopted?.page.isClosed()) throw new Error("The popup closed before it opened.");
    // The desktop page already has its own clipboard.
    if (!desktop) await prepareContext(context);
    const page = adopted?.page ?? desktop?.page ?? (await context.newPage());
    if (!adopted && !desktop) held.unshift(page);
    page.on("crash", () => {
      const tab = tabs.get(tabIdKey);
      if (tab?.page === page) void replaceCrashedPage(tab);
      // It never answers what opening it still asks; letting it go ends those waits.
      else void (desktop ?? page).close().catch(constVoid);
    });
    const cdp = await context.newCDPSession(page);
    // The desktop's page is already a normal browser. A popup's first request
    // went out before it became a tab; everything after presents as Chrome.
    if (!desktop) await presentAsChrome(cdp, host);
    if (!desktop) await recordCopies(cdp);
    page.setDefaultTimeout(NAVIGATION_TIMEOUT_MS);
    page.setDefaultNavigationTimeout(NAVIGATION_TIMEOUT_MS);
    const control = new SessionControl(snapshot.automationOwner ?? null, () =>
      ServerBrowserPage.invalidateRefs(page),
    );
    const savedRestored = restored.get(tabIdKey);
    const tab: ServerTab = {
      threadId: ThreadId.make(snapshot.threadId),
      tabId: snapshot.tabId,
      page,
      cdp,
      frameSessions: new Map(),
      createdAt: Date.now(),
      usedAt: Date.now(),
      viewers: new Set(),
      consoleEntries: [],
      networkEntries: [],
      actionTimeline: [],
      control,
      isolatedContext,
      ephemeralContext,
      desktop: desktop === null ? null : { close: desktop.close },
      profileId: snapshot.profileId,
      openerTabId: adopted?.openerTabId,
      downloads: [],
      notOffered: [],
      saving: new Set(),
      fileChooser: null,
      dialog: null,
      setting: snapshot.viewport ?? FILL_PREVIEW_VIEWPORT,
      colorScheme: "system",
      zoomFactor: 1,
      loading: false,
      titleLook: 0,
      closing: false,
      crashed: false,
      recording: null,
      pendingRecordingStarts: 0,
      initialNavigation: null,
      restoring: null,
      restoredUrl:
        savedRestored?.navStatus._tag === "Success" && snapshot.navStatus._tag === "Idle"
          ? savedRestored.navStatus.url
          : null,
      notifiedAfterReload: null,
      manualReloadUrl:
        savedRestored !== undefined && snapshot.navStatus._tag === "LoadFailed"
          ? snapshot.navStatus.url
          : null,
      fromForm: adopted?.fromForm ?? false,
      navigationGeneration: 0,
      abortedNavigation: null,
      captureLock: Promise.resolve(),
      capturing: 0,
    };
    if (!desktop) {
      await page.setViewportSize(fixedViewportSize(tab.setting) ?? UNATTACHED_FILL_VIEWPORT);
    }
    await applyRendering(tab, snapshot);
    const isMainNavigation = (request: { isNavigationRequest(): boolean; frame(): unknown }) =>
      request.isNavigationRequest() && request.frame() === page.mainFrame();
    const navigationGenerations = new WeakMap<object, number>();
    let pendingForm: boolean | undefined;
    /**
     * The desktop loads its tab's address itself, and one that is refused, such as a dev server
     * that is not up yet, can fail before the server listens. Asking once more tells the person
     * and the agent why, or shows the page if it answers by now.
     */
    const askAgainAfterUnseenFailure = () => {
      if (
        !desktop ||
        tab.initialNavigation !== null ||
        tab.navigationGeneration > 0 ||
        snapshot.navStatus._tag !== "Loading" ||
        !page.url().startsWith("chrome-error://")
      )
        return;
      tab.initialNavigation = page
        .goto(snapshot.navStatus.url, { waitUntil: "commit", timeout: NAVIGATION_TIMEOUT_MS })
        .then(constVoid);
      void tab.initialNavigation.catch(constVoid);
    };
    page.on("request", (request) => {
      if (!isMainNavigation(request)) return;
      navigationGenerations.set(request, ++tab.navigationGeneration);
      pendingForm = submittedForm(request);
      clearAbortedNavigation(tab);
      tab.loading = true;
      report(tab, { _tag: "Loading", url: request.url().slice(0, 2048), title: "" });
    });
    page.on("load", () => {
      tab.loading = false;
      void reportShown(tab);
    });
    page.on("framenavigated", (frame) => {
      // Same-document navigations (SPA routes) fire no load event, and one endless picture keeps
      // that event from ever coming.
      if (frame === page.mainFrame()) {
        if (pendingForm !== undefined) tab.fromForm = pendingForm;
        pendingForm = undefined;
        void reportShown(tab);
        askAgainAfterUnseenFailure();
      }
      if (!desktop) void recordFrameCopies(tab, frame);
      void closeLeftFileChooser(tab);
    });
    // An adopted popup's frames may have loaded before the tab listened.
    if (adopted) for (const frame of page.frames()) void recordFrameCopies(tab, frame);
    page.on("requestfailed", (request) => {
      const errorText = request.failure()?.errorText ?? "";
      pushBounded(tab.networkEntries, {
        url: request.url(),
        method: request.method(),
        status: null,
        failed: true,
        errorText,
        timestamp: new Date().toISOString(),
      });
      if (!isMainNavigation(request)) return;
      // A navigation a newer one replaced leaves the status to the newer one. A
      // popup's first request can predate the listener, so it is untracked and
      // superseded by any tracked one.
      const generation = navigationGenerations.get(request) ?? 0;
      if (generation !== tab.navigationGeneration) return;
      pendingForm = undefined;
      // An aborted navigation is usually a download; its `download` event settles the status.
      if (errorText.includes("ERR_ABORTED")) {
        const url = request.url();
        const navigationGeneration = tab.navigationGeneration;
        clearAbortedNavigation(tab);
        tab.abortedNavigation = {
          url,
          generation: navigationGeneration,
          timer: setTimeout(() => {
            if (tab.abortedNavigation?.generation !== navigationGeneration) return;
            tab.abortedNavigation = null;
            if (!tab.closing) settleAbortedNavigation(tab, navigationGeneration, url, undefined);
          }, ABORTED_NAVIGATION_DOWNLOAD_WAIT_MS),
        };
        return;
      }
      tab.loading = false;
      // Chrome reports the failure before committing its error page. An immediate
      // retry can then report "interrupted" even though the new site loads.
      // Report the error now, but let the outstanding navigation finish first.
      control.track(
        page.waitForEvent("framenavigated", {
          predicate: (frame) => frame === page.mainFrame(),
          timeout: 500,
        }),
      );
      const { code, description } = ServerBrowserPage.parseNetError(errorText);
      report(tab, {
        _tag: "LoadFailed",
        url: request.url().slice(0, 2048),
        title: "",
        code,
        description,
      });
    });
    page.on("response", (response) => {
      pushBounded(tab.networkEntries, {
        url: response.url(),
        method: response.request().method(),
        status: response.status(),
        failed: false,
        timestamp: new Date().toISOString(),
      });
    });
    page.on("console", (message) => {
      pushBounded(tab.consoleEntries, {
        level: message.type(),
        text: message.text().slice(0, 2_000),
        timestamp: new Date().toISOString(),
      });
    });
    page.on("dialog", (dialog) => {
      tab.dialog = { id: NodeCrypto.randomUUID(), handle: dialog };
      broadcastControl(tab);
    });
    cdp.on("Page.javascriptDialogClosed", () => dialogClosed(tab));
    page.on("download", (download) => void saveDownload(tab, download));
    limitDownloads(tab);
    page.on("filechooser", (chooser) => void offerFileChooser(tab, chooser));
    // Popups become tabs and keep `window.opener`, so sign-in popups can report back.
    page.on("popup", (popup) => void adoptPopup(tab, popup));
    const key = tabKey(tab.threadId, tab.tabId);
    if (closedPendingTabs.delete(key)) {
      await control.close().catch(constVoid);
      throw new ServerBrowserTabNotFoundError({ threadId: tab.threadId, tabId: tab.tabId });
    }
    page.on("close", () => pageClosed(tab));
    tabs.set(key, tab);
    restored.delete(key);
    reportLiveTabs();
    // A fast popup has loaded before the tab listened; this resolves at once for it.
    if (adopted) void page.waitForLoadState("load").then(() => reportShown(tab), constVoid);
    // A popup or an older desktop already started loading. A fresh guest waits until
    // Playwright is listening for the first response, which may itself be a download.
    const restoring = savedRestored !== undefined && snapshot.navStatus._tag === "Success";
    // Connected early, Playwright can know no address yet for a page that is at about:blank.
    const waiting =
      attached === "navigate" &&
      (page.url() === "" || page.url() === "about:blank") &&
      snapshot.navStatus._tag === "Loading";
    if (!adopted && (!desktop || waiting) && (snapshot.navStatus._tag === "Loading" || restoring)) {
      const url = snapshot.navStatus.url;
      tab.initialNavigation = (async () => {
        await using _acting = waiting && snapshot.automationOwner ? await agentActs(tab) : null;
        await page.goto(url, {
          // A committed address can still have an empty document while the body arrives.
          waitUntil: restoring ? "domcontentloaded" : "commit",
          timeout: NAVIGATION_TIMEOUT_MS,
        });
      })();
      if (restoring) {
        tab.restoring = tab.initialNavigation
          .then(() => {
            tab.notifiedAfterReload = new Set();
          })
          .finally(() => {
            tab.restoring = null;
          });
        void tab.restoring.catch(constVoid);
      }
      // Background creation keeps the failed tab; automation awaits the original error.
      void tab.initialNavigation.catch(constVoid);
    } else askAgainAfterUnseenFailure();
    return tab;
  };

  // Tab ids are opaque server strings; hashing keeps them out of the path.
  const downloadDir = (tab: ServerTab) =>
    NodePath.join(
      downloadsRoot,
      NodeCrypto.createHash("sha256").update(tabKey(tab.threadId, tab.tabId)).digest("hex"),
    );

  const clearAbortedNavigation = (tab: ServerTab) => {
    if (tab.abortedNavigation !== null) clearTimeout(tab.abortedNavigation.timer);
    tab.abortedNavigation = null;
  };

  /** Stop must reach Chrome while goto is still waiting for the first byte. */
  const stopLoading = async (tab: ServerTab) => {
    if (!tab.loading) return;
    const generation = tab.navigationGeneration;
    await tab.cdp.send("Page.stopLoading");
    if (!tab.loading || generation !== tab.navigationGeneration) return;
    // A late ERR_ABORTED belongs to this stop, not a pending download.
    tab.navigationGeneration++;
    clearAbortedNavigation(tab);
    tab.loading = false;
    const url = tab.page.url();
    if (url === "about:blank" || url.startsWith("chrome-error://")) report(tab, { _tag: "Idle" });
    else void reportShown(tab);
  };

  /**
   * Settles the status of a navigation that aborted, usually into a download.
   * A tab opened straight to the file has no page to show, so it reports the
   * file with its download; a page that linked to it keeps showing itself.
   */
  const settleAbortedNavigation = (
    tab: ServerTab,
    generation: number,
    url: string,
    offered: { readonly id: string; readonly fileName: string } | undefined,
  ) => {
    // A newer navigation owns the status.
    if (tab.navigationGeneration !== generation) return;
    tab.loading = false;
    if (tab.page.url() !== "about:blank") {
      void reportShown(tab);
      return;
    }
    report(tab, {
      _tag: "LoadFailed",
      url: url.slice(0, 2048),
      title: "",
      code: -3,
      description: "ERR_ABORTED",
      ...(offered === undefined ? {} : { download: offered }),
    });
  };

  /** Ends a download past the limit while it arrives, before it fills the disk. */
  const limitDownloads = (tab: ServerTab) => {
    const urls = new Map<string, string>();
    tab.cdp.on("Page.downloadWillBegin", ({ guid, url }) => urls.set(guid, url));
    tab.cdp.on("Page.downloadProgress", ({ guid, receivedBytes, totalBytes, state }) => {
      if (state !== "inProgress") return void urls.delete(guid);
      if (Math.max(receivedBytes, totalBytes) <= DOWNLOAD_MAX_BYTES) return;
      for (const download of tab.saving)
        if (download.url() === urls.get(guid)) void download.cancel().catch(constVoid);
    });
  };

  const saveDownload = async (tab: ServerTab, download: Download) => {
    tab.saving.add(download);
    const startedByPerson = tab.control.controller !== null;
    const id = NodeCrypto.randomUUID();
    const path = NodePath.join(downloadDir(tab), id);
    const navigation =
      download.url() === tab.abortedNavigation?.url ? tab.abortedNavigation.generation : null;
    if (navigation !== null) clearAbortedNavigation(tab);
    let offered: { readonly id: string; readonly fileName: string } | undefined;
    try {
      if (await download.failure()) return;
      await NodeFSP.mkdir(downloadDir(tab), { recursive: true });
      await download.saveAs(path);
      const { size } = await NodeFSP.stat(path);
      if (tab.closing || size > DOWNLOAD_MAX_BYTES) {
        await NodeFSP.rm(path, { force: true });
        return;
      }
      const saved: ServerDownload = {
        id,
        fileName: download.suggestedFilename().slice(0, 255) || "download",
        path,
        sizeBytes: size,
        url: download.url().slice(0, 2048),
        completedAt: new Date().toISOString(),
      };
      tab.downloads.push(saved);
      for (const evicted of tab.downloads.splice(0, tab.downloads.length - DOWNLOAD_LIMIT)) {
        tab.notOffered = tab.notOffered.filter((left) => left !== evicted);
        await NodeFSP.rm(evicted.path, { force: true }).catch(constVoid);
      }
      offered = { id, fileName: saved.fileName };
      // A tab whose own address was the file shows it in place (see
      // settleAbortedNavigation), unless it navigated on while the file saved.
      const shownInTab =
        navigation === tab.navigationGeneration && tab.page.url() === "about:blank";
      if (shownInTab) return;
      if (startedByPerson || tab.control.controller !== null) tab.notOffered.push(saved);
      offerDownloads(tab);
    } catch (cause) {
      await NodeFSP.rm(path, { force: true }).catch(constVoid);
      runFork(Effect.logWarning("server preview download failed", { cause }));
    } finally {
      tab.saving.delete(download);
      // Chrome's own copy would otherwise stay until the whole profile closes. The desktop still
      // copies its one to the person's Downloads folder.
      if (!tab.desktop) void download.delete().catch(constVoid);
      if (navigation !== null && !tab.closing) {
        settleAbortedNavigation(tab, navigation, download.url(), offered);
      }
    }
  };

  /** Only the person driving the page gets a file offered; agents read it from status. */
  const offerDownloads = (tab: ServerTab) => {
    const controller = [...tab.viewers].find((viewer) => viewer.id === tab.control.controller);
    if (!controller) return;
    for (const { id, fileName, sizeBytes } of tab.notOffered.splice(0))
      controller.push({ _tag: "download", id, fileName, sizeBytes });
  };

  const fileChooserMessage = (tab: ServerTab): ServerBrowserViewerOutput | null =>
    tab.fileChooser
      ? {
          _tag: "fileChooser",
          id: tab.fileChooser.id,
          multiple: tab.fileChooser.chooser.isMultiple(),
          accept: tab.fileChooser.accept,
        }
      : null;

  const offerFileChooser = async (tab: ServerTab, chooser: FileChooser) => {
    const previous = tab.fileChooser;
    const accept =
      (await chooser
        .element()
        .getAttribute("accept")
        .catch(() => null)) ?? "";
    // A newer picker replaces an unanswered one, as a real browser allows only one.
    if (previous) closeFileChooser(tab);
    tab.fileChooser = {
      id: NodeCrypto.randomUUID(),
      chooser,
      accept: accept.slice(0, 1024),
      offeredTo: null,
    };
    pushFileChooser(tab);
  };

  const pushFileChooser = (tab: ServerTab) => {
    const open = tab.fileChooser;
    const controller = [...tab.viewers].find((viewer) => viewer.id === tab.control.controller);
    if (!open || !controller) return;
    if (open.offeredTo !== controller.id) {
      // A new controller gets a fresh id; the previous one can no longer answer.
      tab.fileChooser = { ...open, id: NodeCrypto.randomUUID(), offeredTo: controller.id };
      if (open.offeredTo !== null)
        for (const viewer of tab.viewers) viewer.push({ _tag: "fileChooserClosed", id: open.id });
    }
    const message = fileChooserMessage(tab);
    if (message) controller.push(message);
  };

  const closeFileChooser = (tab: ServerTab) => {
    const open = tab.fileChooser;
    if (!open) return;
    tab.fileChooser = null;
    for (const viewer of tab.viewers) viewer.push({ _tag: "fileChooserClosed", id: open.id });
  };

  /** A picker whose document the tab left can take no files any more. */
  const closeLeftFileChooser = async (tab: ServerTab) => {
    const open = tab.fileChooser;
    if (!open) return;
    const left = await open.chooser
      .element()
      .evaluate((element) => !element.isConnected)
      .catch(() => true);
    if (left && tab.fileChooser?.chooser === open.chooser) closeFileChooser(tab);
  };

  /** Large files go beside the tab's downloads: the page may read them until the tab closes. */
  const saveUploads = async (
    tab: ServerTab,
    files: Parameters<ServerBrowser["Service"]["answerFileChooser"]>[0]["files"],
  ) => {
    const directory = NodePath.join(downloadDir(tab), `upload-${NodeCrypto.randomUUID()}`);
    const paths: Array<string> = [];
    for (const [index, file] of files.entries()) {
      // A folder each: two picked files may share a name, which the page shows.
      const folder = NodePath.join(directory, String(index));
      await NodeFSP.mkdir(folder, { recursive: true });
      const path = NodePath.join(folder, NodePath.basename(file.name));
      await NodeFSP.writeFile(path, file.buffer);
      paths.push(path);
    }
    if (tab.closing) await NodeFSP.rm(downloadDir(tab), { recursive: true, force: true });
    return paths;
  };

  /** Hands uploaded files to the page's open picker; an empty list cancels it. */
  const setChooserFiles = async (
    input: Parameters<ServerBrowser["Service"]["answerFileChooser"]>[0],
  ) => {
    const tab = tabs.get(tabKey(input.threadId, input.tabId));
    const open = tab?.fileChooser;
    if (
      !tab ||
      !open ||
      open.id !== input.chooserId ||
      open.offeredTo === null ||
      open.offeredTo !== tab.control.controller
    )
      return false;
    if (input.files.length > 0) {
      const files = open.chooser.isMultiple() ? [...input.files] : input.files.slice(0, 1);
      const bytes = files.reduce((total, file) => total + file.buffer.byteLength, 0);
      await open.chooser.setFiles(
        bytes < UPLOAD_BY_PATH_BYTES ? files : await saveUploads(tab, files),
      );
    }
    if (tab.fileChooser?.chooser === open.chooser) closeFileChooser(tab);
    return true;
  };
  /** The agent's files go to a named file input, or else to the page's open picker. */
  const uploadFiles = async (tab: ServerTab, input: PreviewAutomationUploadInput) => {
    const relative = input.paths.find((path) => !NodePath.isAbsolute(path));
    if (relative !== undefined)
      throw new ServerBrowserPage.ServerBrowserOperationError(
        "PreviewAutomationExecutionError",
        `Upload paths must be absolute: ${relative}`,
      );
    if (await ServerBrowserPage.setInputFiles(tab.page, input)) return undefined;
    const open = tab.fileChooser;
    if (!open)
      throw new ServerBrowserPage.ServerBrowserOperationError(
        "PreviewAutomationExecutionError",
        "No file picker is open. Click the page's upload control first, or pass the file input's locator.",
      );
    if (input.paths.length > 1 && !open.chooser.isMultiple())
      throw new ServerBrowserPage.ServerBrowserOperationError(
        "PreviewAutomationExecutionError",
        "This file picker accepts one file.",
      );
    if (input.paths.length > 0)
      await open.chooser.setFiles([...input.paths], {
        timeout: input.timeoutMs ?? NAVIGATION_TIMEOUT_MS,
      });
    if (tab.fileChooser?.chooser === open.chooser) closeFileChooser(tab);
    return undefined;
  };

  const answerFileChooser: ServerBrowser["Service"]["answerFileChooser"] = (input) =>
    Effect.promise(() => setChooserFiles(input).catch(() => false));

  const openDownload: ServerBrowser["Service"]["openDownload"] = (input) =>
    Effect.sync(() => {
      const download = tabs
        .get(tabKey(input.threadId, input.tabId))
        ?.downloads.find((candidate) => candidate.id === input.downloadId);
      return download === undefined
        ? Option.none()
        : Option.some({ path: download.path, fileName: download.fileName });
    });

  const preparedContexts = new WeakSet<BrowserContext>();
  const prepareContext = async (context: BrowserContext) => {
    if (preparedContexts.has(context)) return;
    preparedContexts.add(context);
    await context.grantPermissions(["clipboard-write"]);
  };

  /** Records the copies made in each frame a session reaches. */
  const recordCopies = async (cdp: CDPSession) => {
    // Scripts for new documents run only while this session's Page domain is on.
    await cdp.send("Page.enable");
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: CLIPBOARD_SCRIPT + ServerBrowserPage.LIST_SCRIPT,
      worldName: CLIPBOARD_WORLD,
      runImmediately: true,
    });
  };

  /**
   * A frame in its own process, such as one with an `Origin-Agent-Cluster`
   * header, is out of the page session's reach, so it records copies through
   * its own session until that target closes.
   */
  const recordFrameCopies = async (tab: ServerTab, frame: Frame) => {
    if (frame === tab.page.mainFrame() || tab.frameSessions.has(frame)) return;
    // A frame in its parent's process has no session of its own.
    const cdp = await tab.page
      .context()
      .newCDPSession(frame)
      .catch(() => null);
    if (!cdp) return;
    if (tab.frameSessions.has(frame) || frame.isDetached()) {
      await cdp.detach().catch(constVoid);
      return;
    }
    tab.frameSessions.set(frame, cdp);
    cdp.on("close", () => {
      if (tab.frameSessions.get(frame) !== cdp) return;
      tab.frameSessions.delete(frame);
      // A frame that moved to another process records through its new target.
      if (!frame.isDetached()) void recordFrameCopies(tab, frame);
    });
    await recordCopies(cdp).catch(constVoid);
  };

  /** Runs one of our own functions in each frame a session reaches. */
  const runInSessionFrames = async (cdp: CDPSession, expression: string) => {
    // An out-of-process frame that closed meanwhile has nothing to run it in.
    const tree = await cdp.send("Page.getFrameTree").catch(() => null);
    if (!tree) return [];
    const frameIds = (node: typeof tree.frameTree): Array<string> => [
      node.frame.id,
      ...(node.childFrames ?? []).flatMap(frameIds),
    ];
    return Promise.all(
      frameIds(tree.frameTree).map((frameId) =>
        cdp
          .send("Page.createIsolatedWorld", { frameId, worldName: CLIPBOARD_WORLD })
          .then(({ executionContextId }) =>
            cdp.send("Runtime.evaluate", {
              contextId: executionContextId,
              expression,
              returnByValue: true,
            }),
          )
          .then(
            ({ result }) => (typeof result.value === "string" ? result.value : ""),
            // As does a frame that detached meanwhile.
            () => "",
          ),
      ),
    );
  };

  /**
   * Runs it in every frame of a tab and returns the texts it gave. A part of the page that hangs, such as
   * an advertisement, is left out after `waitMs`: the person's input waits for this.
   */
  const runInFrames = async (tab: ServerTab, expression: string, waitMs: number) => {
    const texts = await Promise.all(
      [tab.cdp, ...tab.frameSessions.values()].map((cdp) =>
        ServerBrowserPage.withDeadline(
          runInSessionFrames(cdp, expression),
          waitMs,
          () => new Error("This part of the page is busy."),
        ).catch(() => []),
      ),
    );
    return texts.flat();
  };

  /** Clears every frame's copy and returns what the key just handled copied or cut. */
  const takeCopiedText = async (tab: ServerTab) =>
    (await runInFrames(tab, "globalThis.takeCopy?.()", VIEWER_PAGE_WAIT_MS)).find(
      (text) => text.length > 0,
    );

  // Reserve before the first await, including while the manager is assigning a tab id.
  // The opened event and the caller can both reach ensureTab first.
  const reserveTab = (owner: string | undefined, popup = false) => {
    const reservation = Symbol();
    pendingTabs.set(reservation, { owner, ...(popup ? { popup: true } : {}) });
    const release = () => void pendingTabs.delete(reservation);
    const open = (input: Parameters<typeof manager.open>[0]) =>
      Effect.runPromise(
        manager.open({
          ...input,
          beforePublish: (snapshot) => {
            input.beforePublish?.(snapshot);
            release();
            pendingTabs.set(tabKey(snapshot.threadId, snapshot.tabId), {
              owner,
              ...(popup ? { popup: true } : {}),
            });
          },
        }),
      ).finally(release);
    return { open, release };
  };
  const openTab = (input: Parameters<typeof manager.open>[0]) =>
    reserveTab(input.automationOwner).open(input);

  const adoptPopup = async (opener: ServerTab, popup: Page) => {
    const agentId = opener.control.agentId;
    closeIdleAgentTabs();
    // A popup past the server or agent tab limit closes; its page sees window.open return a closed window.
    if (opener.closing || atTabLimit(agentId, true)) {
      await popup.close().catch(constVoid);
      return;
    }
    // Captured now: the person whose click opened the popup gets switched to it.
    const controller = [...opener.viewers].find(
      (viewer) => viewer.id === opener.control.controller,
    );
    // Hold the place now: the next popup must count this one while its requests are read.
    const place = reserveTab(agentId ?? undefined, true);
    try {
      // A popup's first request predates the event. Playwright can lack its frame.
      const fromForm = await popup
        .requests()
        .then((requests) => {
          const main = requests.findLast(
            (request) => request.isNavigationRequest() && request.frame() === popup.mainFrame(),
          );
          return !main || submittedForm(main);
        })
        .catch(() => true);
      if (opener.closing || stopping || popup.isClosed()) {
        await popup.close().catch(constVoid);
        return;
      }
      const url = popup.url();
      await place
        .open({
          threadId: opener.threadId,
          manualReload: fromForm,
          ...(/^https?:/i.test(url) ? { url } : {}),
          runtime: "server",
          ...(opener.profileId === undefined ? {} : { profileId: opener.profileId }),
          // Agent popups stay with the agent and only float when it asks, like its own opens.
          ...(agentId === null ? {} : { automationOwner: agentId, reveal: false }),
          beforePublish: (snapshot) =>
            adoptedPages.set(tabKey(snapshot.threadId, snapshot.tabId), {
              page: popup,
              fromForm,
              openerTabId: opener.tabId,
              ephemeralContext: opener.ephemeralContext && opener.desktop === null,
            }),
        })
        .then(
          (snapshot) => {
            // The opener stays open behind it, so `window.opener` can still report back.
            if (opener.control.agentId === null)
              controller?.push({ _tag: "popup", tabId: snapshot.tabId });
          },
          async () => {
            await popup.close().catch(constVoid);
          },
        );
    } catch {
      await popup.close().catch(constVoid);
    } finally {
      place.release();
    }
  };

  const ensureTab = (snapshot: PreviewSessionSnapshot): Promise<ServerTab> => {
    const key = tabKey(snapshot.threadId, snapshot.tabId);
    const pending = pendingTabs.get(key)?.opening;
    if (pending) return pending;
    const existing = tabs.get(key);
    if (existing) return Promise.resolve(existing);
    const held: Parameters<typeof createTab>[1] = [];
    const opening = createTab(snapshot, held)
      .catch(async (cause: unknown) => {
        for (const part of held) await part.close().catch(constVoid);
        runFork(
          Effect.logWarning(
            isHostSetupError(cause) ? cause.message : "server preview tab failed to start",
            { cause },
          ),
        );
        // Creating the profile or page can run out of space outside the installer and launcher.
        if (!isExplainedLaunchFailure(cause) && PreviewBrowserHost.isDiskFull(cause))
          throw PreviewBrowserHost.startFailure(cause);
        throw cause;
      })
      .finally(() => {
        pendingTabs.delete(key);
        closedPendingTabs.delete(key);
      });
    const isPopup = adoptedPages.has(key) || pendingTabs.get(key)?.popup === true;
    pendingTabs.set(key, {
      owner: snapshot.automationOwner,
      ...(isPopup ? { popup: true } : {}),
      opening,
    });
    return opening;
  };

  const findTab = (threadId: string, tabId: string, replacePage = false) =>
    Effect.gen(function* () {
      const existing = tabs.get(tabKey(threadId, tabId));
      if (existing) return existing;
      const { sessions } = yield* manager.list({ threadId: ThreadId.make(threadId) });
      const snapshot = sessions.find(
        (session) => session.tabId === tabId && session.runtime === "server",
      );
      if (!snapshot) return yield* new ServerBrowserTabNotFoundError({ threadId, tabId });
      return yield* Effect.tryPromise({
        // An explicit new destination replaces the saved page without visiting it first.
        try: () =>
          ensureTab(
            replacePage && restored.has(tabKey(threadId, tabId))
              ? { ...snapshot, navStatus: { _tag: "Idle" } }
              : snapshot,
          ),
        catch: (cause) => (isTabNotFound(cause) ? cause : new ServerBrowserLaunchError({ cause })),
      });
    });

  const atTabLimit = (agentSessionId: string | null, popup = false) => {
    if (agentSessionId === null) {
      let liveTotal = 0;
      let unclaimedPopups = 0;
      for (const tab of tabs.values()) {
        liveTotal++;
        if (tab.control.agentId === null && tab.openerTabId !== undefined) unclaimedPopups++;
      }
      for (const [key, pending] of pendingTabs) {
        if (typeof key === "string" && tabs.has(key)) continue;
        liveTotal++;
        if (pending.owner === undefined && pending.popup === true) unclaimedPopups++;
      }
      return liveTotal >= SERVER_TAB_LIMIT && (!popup || unclaimedPopups >= HUMAN_POPUP_RESERVE);
    }
    let total = 0;
    let owned = 0;
    for (const tab of knownTabs()) {
      total++;
      if (agentOf(tab) === agentSessionId) owned++;
    }
    for (const [key, pending] of pendingTabs) {
      // Already counted: a live page whose opening promise is settling, or a saved tab loading again.
      if (typeof key === "string" && (tabs.has(key) || restored.has(key))) continue;
      total++;
      if (pending.owner === agentSessionId) owned++;
    }
    return total >= SERVER_TAB_LIMIT || owned >= AGENT_TAB_LIMIT;
  };

  const assertTabCapacity = (agentSessionId: string) => {
    if (atTabLimit(agentSessionId))
      throw new BrowserControlInterrupted(
        `Too many server browser tabs are open (${AGENT_TAB_LIMIT} per agent session, ${SERVER_TAB_LIMIT} per server). Close one with t3_preview_close or reuse a tabId from preview_status.`,
        "tabLimit",
      );
  };

  /** Closes agent tabs that no one watches and the agent stopped using. */
  const closeIdleAgentTabs = () => {
    const cutoff = Date.now() - AGENT_TAB_IDLE_MS;
    for (const tab of knownTabs()) {
      if (agentOf(tab) === null || visible(tab) || tab.usedAt >= cutoff) continue;
      // Retire the entry before counting capacity for a new tab in the same turn.
      const key = tabKey(tab.threadId, tab.tabId);
      if (pendingTabs.has(key)) continue;
      restored.delete(key);
      if ("page" in tab) dropTab(tab, true);
      else
        runFork(
          manager
            .close({ threadId: ThreadId.make(tab.threadId), tabId: tab.tabId })
            .pipe(Effect.ignore),
        );
    }
  };

  const isTabAllowedForRequest = (
    tab: ServerTab,
    request: Pick<PreviewAutomationRequest, "threadId" | "agentSessionId" | "restrictedCaller">,
  ): boolean => {
    if (!request.restrictedCaller) return true;
    return (
      tab.threadId === request.threadId &&
      request.agentSessionId !== undefined &&
      tab.control.agentId === request.agentSessionId &&
      tab.ephemeralContext &&
      tab.desktop === null
    );
  };

  const tabOwner = (tab: KnownTab) =>
    "page" in tab && tab.control.controller !== null
      ? ("human" as const)
      : agentOf(tab) !== null
        ? ("agent" as const)
        : ("unclaimed" as const);
  const tabUrl = (tab: KnownTab) => {
    const url =
      "page" in tab
        ? (tab.manualReloadUrl ?? tab.page.url())
        : tab.navStatus._tag === "Idle"
          ? null
          : tab.navStatus.url;
    return url === "about:blank" ? null : url;
  };
  const allowed = (
    tab: KnownTab,
    request: Pick<PreviewAutomationRequest, "threadId" | "agentSessionId" | "restrictedCaller">,
  ) =>
    tab.threadId === request.threadId &&
    (!request.restrictedCaller || ("page" in tab && isTabAllowedForRequest(tab, request)));
  const ownedTabs = (request: PreviewAutomationRequest) =>
    [...knownTabs()].filter(
      (tab) => allowed(tab, request) && agentOf(tab) === request.agentSessionId,
    );

  /** The caller's newest tab, then the one visible or last used in this chat. */
  const latestThreadTab = (request: PreviewAutomationRequest) => {
    const candidates = [...knownTabs()].filter((tab) => allowed(tab, request));
    const time = (tab: KnownTab, own: boolean) =>
      "page" in tab ? (own ? tab.createdAt : tab.usedAt) : Date.parse(tab.updatedAt);
    return (
      candidates
        .filter((tab) => agentOf(tab) === request.agentSessionId)
        .sort((a, b) => time(b, true) - time(a, true))[0] ??
      candidates.sort(
        (a, b) => Number(visible(b)) - Number(visible(a)) || time(b, false) - time(a, false),
      )[0]
    );
  };

  /** The latest profile list a client reported; agents choose from it. */
  let reportedProfiles: {
    readonly profiles: ReadonlyArray<BrowserProfile>;
    readonly defaultProfileId: string;
  } | null = null;

  const reportProfiles: ServerBrowser["Service"]["reportProfiles"] = (input) =>
    Effect.sync(() => {
      const profiles = resolveBrowserProfiles(input.profiles);
      reportedProfiles = {
        profiles,
        defaultProfileId:
          findBrowserProfile(profiles, input.defaultProfileId)?.id ?? DEFAULT_BROWSER_PROFILE_ID,
      };
    });

  const profileStatus = (restrictedCaller = false) => {
    if (restrictedCaller) {
      return {
        profiles: [{ id: INCOGNITO_BROWSER_PROFILE_ID, name: "Incognito", incognito: true }],
        defaultProfileId: INCOGNITO_BROWSER_PROFILE_ID,
      };
    }
    const profiles = reportedProfiles?.profiles ?? BUILT_IN_BROWSER_PROFILES;
    return {
      profiles: profiles.map((profile) => ({
        id: profile.id,
        name: profile.name,
        ...(profile.kind === "incognito" ? { incognito: true } : {}),
      })),
      ...(reportedProfiles ? { defaultProfileId: reportedProfiles.defaultProfileId } : {}),
    };
  };

  /** Matches an id, then a case-insensitive name. Omitted means the reported default. */
  const resolveOpenProfile = (requested: string | undefined): string | undefined => {
    if (requested === undefined) return reportedProfiles?.defaultProfileId;
    const profiles = reportedProfiles?.profiles ?? BUILT_IN_BROWSER_PROFILES;
    const wanted = requested.toLowerCase();
    const match =
      findBrowserProfile(profiles, requested) ??
      profiles.find((profile) => profile.name.toLowerCase() === wanted);
    if (match) return match.id;
    throw new ServerBrowserPage.ServerBrowserOperationError(
      "PreviewAutomationUnknownProfileError",
      `No browser profile is named "${requested}". Use one of: ${profiles
        .map((profile) => `${profile.name} (id ${profile.id})`)
        .join(", ")}.`,
    );
  };

  const statusWithTitle = async (
    tab: KnownTab | undefined,
    agentSessionId?: string,
    restrictedCaller = false,
  ): Promise<PreviewAutomationStatus> => {
    if (!tab) {
      const systemChrome = previewBrowser.systemChrome;
      const available =
        systemChrome !== undefined && Option.isSome(await Effect.runPromise(systemChrome));
      return {
        available,
        ...(systemChrome && !available
          ? { unavailableReason: PreviewBrowser.MISSING_SYSTEM_CHROME }
          : {}),
        visible: false,
        tabId: null,
        url: null,
        title: null,
        loading: false,
        ...profileStatus(restrictedCaller),
      };
    }
    const live = "page" in tab ? tab : undefined;
    const viewport = live && layoutSize(live);
    const actor = {
      threadId: ThreadId.make(tab.threadId),
      ...(agentSessionId === undefined ? {} : { agentSessionId }),
      restrictedCaller,
    };
    const status = {
      available: true,
      visible: visible(tab),
      tabId: tab.tabId,
      url: tabUrl(tab),
      title: null,
      loading: live?.loading ?? false,
      control: {
        owner: tabOwner(tab),
        ownedByCaller: agentOf(tab) === agentSessionId,
        generation: live?.control.generation ?? 0,
      },
      dialog: live ? dialogStatus(live) : null,
      fileChooser: live?.fileChooser
        ? { multiple: live.fileChooser.chooser.isMultiple(), accept: live.fileChooser.accept }
        : null,
      viewportSetting: "page" in tab ? tab.setting : tab.viewport,
      ...(viewport ? { viewport } : {}),
      tabs: [...knownTabs()]
        .filter((candidate) => allowed(candidate, actor))
        .map((candidate) => ({
          tabId: candidate.tabId,
          url: tabUrl(candidate),
          ...("page" in candidate && candidate.openerTabId !== undefined
            ? { openerTabId: candidate.openerTabId }
            : {}),
          owner: tabOwner(candidate),
          ownedByCaller: agentOf(candidate) === agentSessionId,
          visible: visible(candidate),
          ...(candidate.profileId === undefined ? {} : { profileId: candidate.profileId }),
        })),
      ...profileStatus(restrictedCaller),
      downloads: (live?.downloads ?? []).map(({ fileName, path, sizeBytes, url, completedAt }) => ({
        fileName,
        path,
        sizeBytes,
        url,
        completedAt,
      })),
    };
    if (!live || status.url === null || live.dialog) return status;
    return { ...status, title: (await readTitle(live)) || null };
  };

  /** Whether the page's own script lets anything else run. Its open dialog holds everything too. */
  const pageAnswers = (tab: ServerTab) =>
    ServerBrowserPage.withDeadline(
      tab.cdp.send("Runtime.evaluate", { expression: "0" }).then(constVoid, constVoid),
      FROZEN_PAGE_MS,
      () => new Error("The page did not answer."),
    ).then(
      () => true,
      () => tab.dialog !== null,
    );

  /**
   * A page stuck in its own script holds up every way out of it. Leaving stops that script, as a
   * browser offers for a page that stopped responding; the next page's scripts are left alone.
   */
  const leavingPage = async <A>(tab: ServerTab, navigation: Promise<A>): Promise<A> => {
    const left = new AbortController();
    const onNavigated = (frame: Frame) => {
      if (frame === tab.page.mainFrame()) left.abort();
    };
    const free = async () => {
      while (!left.signal.aborted && !tab.closing) {
        if (await pageAnswers(tab)) await sleepUntil(Date.now() + FROZEN_PAGE_MS / 2);
        else if (!left.signal.aborted)
          await tab.cdp.send("Runtime.terminateExecution").catch(constVoid);
      }
    };
    tab.page.on("framenavigated", onNavigated);
    void free();
    try {
      return await navigation;
    } finally {
      left.abort();
      tab.page.off("framenavigated", onNavigated);
    }
  };

  /**
   * Runs an agent's work on a page, and answers as soon as the page cannot go on. An open dialog
   * holds the page until it is answered: the call ends then, with the dialog in the tab's status,
   * and the rest of the work follows the answer. A page frozen by its own script is named as such.
   */
  const runPageWork = async (
    tab: ServerTab,
    request: PreviewAutomationRequest,
    signal: AbortSignal,
  ) => {
    const { timeoutMs } = request;
    const leftOpen = Promise.withResolvers<"dialog">();
    let dialogTimer: ReturnType<typeof setTimeout> | undefined;
    const onDialog = () => {
      clearTimeout(dialogTimer);
      dialogTimer = setTimeout(() => {
        if (tab.dialog) leftOpen.resolve("dialog");
      }, DIALOG_ANSWER_MS);
    };
    tab.page.on("dialog", onDialog);
    const workTimeout = new AbortController();
    const workSignal = AbortSignal.any([signal, workTimeout.signal]);
    // The caller stops waiting at its timeout. Free the queue then too, so
    // work that never settles cannot hold up every request behind it.
    const work = ServerBrowserPage.withDeadline(
      executeTabOperation(tab, request, workSignal),
      timeoutMs,
      () => {
        workTimeout.abort();
        return new ServerBrowserPage.ServerBrowserOperationError(
          "PreviewAutomationTimeoutError",
          `${request.operation} did not finish within ${timeoutMs}ms.`,
        );
      },
    );
    let frozenSince: number | null = null;
    const frozenTimer = setTimeout(() => {
      frozenSince = Date.now();
      void tab.cdp
        .send("Runtime.evaluate", { expression: "0" })
        .catch(constVoid)
        .then(() => {
          frozenSince = null;
        });
    }, timeoutMs / 2);
    try {
      const first = await Promise.race([work.then((result) => ({ result })), leftOpen.promise]);
      if (first !== "dialog") {
        if (!tab.dialog && ACTS_ON_PAGE.has(request.operation))
          await ServerBrowserPage.waitForActionPaint(tab.page);
        return first.result;
      }
      tab.control.track(work);
      if (request.operation === "navigate")
        return await statusWithTitle(tab, request.agentSessionId, request.restrictedCaller);
      if (ACTS_ON_PAGE.has(request.operation)) return undefined;
      throw new BrowserControlInterrupted(
        "A browser dialog is pending. Read preview_status and use preview_dialog first.",
        "dialogPending",
      );
    } catch (cause) {
      if (tab.crashed || browserDied(tab)) throw pageCrashed();
      const frozenMs = frozenSince === null || tab.dialog ? 0 : Date.now() - frozenSince;
      // Evaluate stops its own script at its timeout and says so.
      if (
        frozenMs < FROZEN_PAGE_MS ||
        request.operation === "evaluate" ||
        cause instanceof BrowserControlInterrupted
      )
        throw cause;
      throw new ServerBrowserPage.ServerBrowserOperationError(
        "PreviewAutomationExecutionError",
        `the page's own script has frozen it for over ${Math.floor(frozenMs / 1_000)}s; preview_navigate stops the script and loads a page`,
      );
    } finally {
      clearTimeout(dialogTimer);
      clearTimeout(frozenTimer);
      tab.page.off("dialog", onDialog);
    }
  };

  const resolveNavigationUrl = (input: PreviewAutomationNavigateInput) => {
    if (input.url !== undefined) return normalizePreviewUrl(input.url);
    const target = input.target!;
    if (target.kind === "url") return normalizePreviewUrl(target.url);
    // The browser runs inside the environment, so its ports are loopback.
    const path = target.path ?? "";
    return `${target.protocol ?? "http"}://localhost:${target.port}${path.startsWith("/") || path === "" ? path : `/${path}`}`;
  };

  const navigate = async (
    tab: ServerTab,
    url: string,
    readiness: "load" | "domContentLoaded" | "none",
    timeout: number,
  ) => {
    if (!tab.desktop && !tab.ephemeralContext) await contexts.refreshProfile(tab.page.context());
    // Opening or navigating directly to the saved address is itself the reload.
    const restoring = tab.restoredUrl === url && tab.page.url() === "about:blank";
    tab.restoredUrl = null;
    const navigation = leavingPage(
      tab,
      tab.page.goto(url, {
        timeout,
        waitUntil:
          readiness === "domContentLoaded"
            ? "domcontentloaded"
            : readiness === "none"
              ? "commit"
              : "load",
      }),
    ).then(() => {
      if (restoring) tab.notifiedAfterReload = new Set();
    });
    if (readiness === "none") {
      tab.control.track(navigation);
      return;
    }
    await navigation.catch((cause: unknown) => {
      const message = cause instanceof Error ? cause.message : String(cause);
      if (message.includes("Download is starting")) {
        throw new ServerBrowserPage.ServerBrowserOperationError(
          "PreviewAutomationExecutionError",
          `${url} is a file this browser cannot show, so it was downloaded instead. preview_status lists it under downloads.`,
        );
      }
      if (/ERR_[A-Z_]+/.test(message)) {
        throw new ServerBrowserPage.ServerBrowserOperationError(
          "PreviewAutomationExecutionError",
          `Navigation to ${url} failed: ${ServerBrowserPage.parseNetError(message).description}`,
        );
      }
      throw cause;
    });
  };

  const withCaptureLock = <A>(tab: ServerTab, operation: () => Promise<A>): Promise<A> => {
    const run = tab.captureLock.then(() => {
      if (tab.closing) throw new Error("The preview tab closed.");
      return operation();
    });
    tab.captureLock = run.then(constVoid, constVoid);
    return run;
  };

  const startRecording = (
    tab: ServerTab,
    agentSessionId: string,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<Recording> =>
    withCaptureLock(tab, async () => {
      signal.throwIfAborted();
      if (tab.recording) return tab.recording;
      const encoder = await contexts.scratchPage();
      let session: CDPSession | null = null;
      try {
        await encoder.evaluate(ServerBrowserPage.recordingEncoderScript());
        // Seed idle pages before returning so an immediate stop has a frame to encode.
        // A page that is not being painted never gives one, and must not hold the capture lock.
        const firstFrame = await ServerBrowserPage.withDeadline(
          ServerBrowserPage.captureViewport(tab.page, tab.cdp, {
            format: "jpeg",
            quality: RECORDING_SCREENCAST.quality,
            scale: 1,
          }),
          timeoutMs,
          () => new Error("The page sent no frame to record."),
        );
        signal.throwIfAborted();
        await encoder.evaluate(
          ([data, width]) =>
            (globalThis as unknown as EncoderWindow).__t3Recorder.frame(data, width),
          [firstFrame, layoutSize(tab)?.width ?? UNATTACHED_FILL_VIEWPORT.width] as const,
        );
        const opened = await tab.page.context().newCDPSession(tab.page);
        session = opened;
        const framesInFlight = new Set<Promise<void>>();
        opened.on("Page.screencastFrame", (frame) => {
          const cssWidth = layoutSize(tab)?.width ?? frame.metadata.deviceWidth;
          const delivered: Promise<void> = encoder
            .evaluate(
              ([data, width]) =>
                (globalThis as unknown as EncoderWindow).__t3Recorder.frame(data, width),
              [frame.data, cssWidth] as const,
            )
            .then(async (accepted) => {
              if (!accepted) {
                // The encoder reached its size limit. The agent can still collect the file.
                if (!tab.closing && tab.recording?.session === opened) reportRecording(tab, false);
                await opened.send("Page.stopScreencast");
              }
            })
            .catch(constVoid)
            .finally(() => {
              framesInFlight.delete(delivered);
              void opened
                .send("Page.screencastFrameAck", { sessionId: frame.sessionId })
                .catch(constVoid);
            });
          framesInFlight.add(delivered);
        });
        await opened.send("Page.startScreencast", RECORDING_SCREENCAST);
        if (tab.closing) throw new Error("The tab closed while the recording started.");
        signal.throwIfAborted();
        const recording: Recording = {
          agentSessionId,
          encoder,
          session: opened,
          startedAt: new Date().toISOString(),
          framesInFlight,
        };
        tab.recording = recording;
        reportRecording(tab, true);
        return recording;
      } catch (cause) {
        // A start that fails partway must not leave its encoder page behind.
        await encoder.close().catch(constVoid);
        await session?.detach().catch(constVoid);
        throw cause;
      }
    });

  // Scaled captures repaint every screencast; pause them to avoid leaking that frame.
  const withScreencastsPaused = <A>(tab: ServerTab, capture: () => Promise<A>): Promise<A> =>
    withCaptureLock(tab, async () => {
      tab.capturing += 1;
      const recording = tab.recording;
      try {
        await Promise.all([
          ...[...tab.viewers].map((viewer) => viewer.pause()),
          recording?.session.send("Page.stopScreencast").catch(constVoid),
        ]);
        return await capture();
      } finally {
        tab.capturing -= 1;
        // Viewers that attached during the capture start here too.
        await Promise.all([
          ...[...tab.viewers].map((viewer) => viewer.resume()),
          recording && tab.recording === recording
            ? recording.session.send("Page.startScreencast", RECORDING_SCREENCAST).catch(constVoid)
            : undefined,
        ]);
      }
    });

  const stopRecording = (tab: ServerTab) =>
    withCaptureLock(tab, async () => {
      const recording = tab.recording;
      if (!recording) {
        throw new ServerBrowserPage.ServerBrowserOperationError(
          "PreviewAutomationRecordingNotActiveError",
          "No recording is active for this tab.",
        );
      }
      let mimeType: string | null;
      let fullAfterMs: number | null;
      const chunks: Array<Buffer> = [];
      try {
        await recording.session.send("Page.stopScreencast").catch(constVoid);
        // The last frames may still be on their way into the encoder.
        await Promise.all(recording.framesInFlight);
        await recording.session.detach().catch(constVoid);
        const stopped = await recording.encoder.evaluate(() =>
          (globalThis as unknown as EncoderWindow).__t3Recorder.stop(),
        );
        ({ mimeType, fullAfterMs } = stopped);
        // Checked before the transfer so an oversized video never lands in this process.
        if (stopped.bytes > PROVIDER_SEND_TURN_MAX_FILE_BYTES) {
          throw new ServerBrowserPage.ServerBrowserOperationError(
            "PreviewAutomationRecordingTooLargeError",
            "The recording is larger than the attachment limit.",
          );
        }
        for (let index = 0; index < stopped.count; index += 1) {
          const chunk = await recording.encoder.evaluate(
            (chunkIndex) => (globalThis as unknown as EncoderWindow).__t3Recorder.chunk(chunkIndex),
            index,
          );
          chunks.push(Buffer.from(chunk, "base64"));
        }
      } finally {
        await recording.encoder.close().catch(constVoid);
        tab.recording = null;
        if (!tab.closing) reportRecording(tab, false);
      }
      const data = Buffer.concat(chunks);
      if (!mimeType || data.byteLength === 0) {
        throw new ServerBrowserPage.ServerBrowserOperationError(
          "PreviewAutomationExecutionError",
          "The recording captured no frames.",
        );
      }
      // Use the desktop upload location so the MCP handler can claim the recording.
      const extension = mimeType.startsWith("video/mp4") ? "mp4" : "webm";
      const pendingId = `${PENDING_ATTACHMENT_THREAD_SEGMENT}-${NodeCrypto.randomUUID()}-${extension}`;
      const path = NodePath.join(config.attachmentsDir, `${pendingId}.${extension}`);
      await NodeFSP.mkdir(config.attachmentsDir, { recursive: true });
      await NodeFSP.writeFile(path, data);
      return {
        id: pendingId,
        tabId: tab.tabId,
        path,
        mimeType: mimeType.split(";")[0]!,
        sizeBytes: data.byteLength,
        createdAt: new Date().toISOString(),
        uploadedAttachmentId: pendingId,
        ...(fullAfterMs === null
          ? {}
          : {
              note: `The recording reached its size limit and ended after ${Math.round(fullAfterMs / 1_000)}s; nothing later is on it.`,
            }),
      };
    });

  /** Until disposed, what the page starts is the agent's: the desktop must not give it to the person. */
  const agentActs = async (tab: ServerTab) => {
    if (!tab.desktop) return null;
    const say = (phase: "start" | "end") =>
      Effect.runPromise(desktopChannel.acting({ threadId: tab.threadId, tabId: tab.tabId }, phase));
    await say("start");
    return { [Symbol.asyncDispose]: () => say("end") };
  };

  let pointerSequence = 0;
  /**
   * Shows viewers and recordings where the agent is about to act. Nobody is
   * watching a headless agent tab, so it pays no glide delay.
   */
  const pointerFor =
    (tab: ServerTab): ServerBrowserPage.PointerReporter =>
    async ({ x, y }, phase) => {
      const encoder = tab.recording?.encoder;
      // A desktop-rendered tab is always on screen in the desktop app.
      if (tab.viewers.size === 0 && !encoder && !tab.desktop) return;
      const show = (next: "move" | "click") => {
        const sequence = ++pointerSequence;
        for (const viewer of tab.viewers)
          viewer.push({ _tag: "pointer", phase: next, x, y, sequence });
        if (tab.desktop)
          runFork(
            desktopChannel.pointer(
              { threadId: tab.threadId, tabId: tab.tabId },
              { phase: next, x, y },
            ),
          );
        void encoder
          ?.evaluate(
            ([px, py, click]) =>
              (globalThis as unknown as EncoderWindow).__t3Recorder?.cursor(px, py, click),
            [x, y, next === "click"] as const,
          )
          .catch(constVoid);
      };
      show("move");
      await sleepUntil(Date.now() + AGENT_CURSOR_MOVE_MS);
      if (phase !== "click") return;
      show("click");
      await sleepUntil(Date.now() + AGENT_CURSOR_CLICK_LEAD_MS);
    };

  const recordAction = <A>(tab: ServerTab, action: string, run: () => Promise<A>): Promise<A> => {
    const event: {
      -readonly [K in keyof PreviewAutomationActionEvent]: PreviewAutomationActionEvent[K];
    } = {
      id: NodeCrypto.randomUUID(),
      action,
      status: "running",
      startedAt: new Date().toISOString(),
    };
    pushBounded(tab.actionTimeline, event, ACTION_TIMELINE_LIMIT);
    return run().then(
      (result) => {
        event.status = "succeeded";
        event.completedAt = new Date().toISOString();
        return result;
      },
      (cause: unknown) => {
        event.status = "failed";
        event.completedAt = new Date().toISOString();
        event.error = cause instanceof Error ? cause.message.split("\n")[0] : String(cause);
        throw cause;
      },
    );
  };

  const reloadRequired = () =>
    new ServerBrowserPage.ServerBrowserOperationError(
      "PreviewAutomationExecutionError",
      "A person must reload this tab. It showed the result of a form submission.",
    );

  /** Check ownership before finding a dormant page: finding it can issue a GET. */
  const dormantTab = (request: PreviewAutomationRequest, tabId: string) => {
    const key = tabKey(request.threadId, tabId);
    const saved = !tabs.has(key) && restored.get(key);
    if (!saved) return undefined;
    if (
      !allowed(saved, request) ||
      (!READ_OPERATIONS.has(request.operation) &&
        saved.automationOwner !== undefined &&
        saved.automationOwner !== request.agentSessionId)
    )
      throw new BrowserControlInterrupted("This tab belongs to another session.", "agentMismatch");
    if (saved.navStatus._tag === "LoadFailed" && request.operation !== "close")
      throw reloadRequired();
    return saved;
  };

  const requireTab = async (request: PreviewAutomationRequest) => {
    if (!request.agentSessionId)
      throw new BrowserControlInterrupted("The agent session is missing. Reconnect the provider.");
    const owned = ownedTabs(request);
    if (!request.tabIdExplicit && owned.length > 1)
      throw new BrowserControlInterrupted(
        "Multiple tabs belong to this agent session. Pass a tabId from preview_open or preview_status.",
        "tabRequired",
      );
    const target = request.tabId ?? latestThreadTab(request)?.tabId;
    const saved = target !== undefined && dormantTab(request, target);
    if (saved && request.operation === "close") {
      if (saved.automationOwner !== request.agentSessionId)
        throw new BrowserControlInterrupted(
          "Only the agent session that opened this tab can close it.",
          "agentMismatch",
        );
      await Effect.runPromise(manager.close({ threadId: request.threadId, tabId: saved.tabId }));
      return null;
    }
    const tab =
      target === undefined
        ? undefined
        : await Effect.runPromise(
            findTab(request.threadId, target, request.operation === "navigate").pipe(
              Effect.catchTags({ ServerBrowserTabNotFoundError: () => Effect.succeed(undefined) }),
            ),
          );
    if (!tab) {
      throw new ServerBrowserPage.ServerBrowserOperationError(
        "PreviewAutomationTabNotFoundError",
        "No server preview tab is open for this thread. Call preview_open first.",
      );
    }
    if (request.restrictedCaller && !isTabAllowedForRequest(tab, request))
      throw new BrowserControlInterrupted(
        "A linked chat can only use browser tabs it opened itself.",
        "agentMismatch",
      );
    if (request.restrictedCaller && tab.control.controller !== null)
      throw new BrowserControlInterrupted("A human controls this tab.", "humanControl");
    // Any tab in the thread can be read; acting is checked by its control.
    if (!READ_OPERATIONS.has(request.operation) && !tab.control.agentMayAct(request.agentSessionId))
      throw new BrowserControlInterrupted(
        "This tab belongs to another agent session. You can read it, but open your own tab to act.",
        "agentMismatch",
      );
    if (request.operation !== "close") {
      if (tab.manualReloadUrl !== null) throw reloadRequired();
      if (tab.restoring && request.operation !== "dialog" && !tab.dialog) await tab.restoring;
    }
    return tab;
  };

  /**
   * Any request, even a failed one, keeps the agent's tabs on the thread from
   * idling out. The tab it targeted becomes the thread's most recently used.
   */
  const markUsed = (request: PreviewAutomationRequest) => {
    const now = Date.now();
    for (const tab of knownTabs()) {
      if (
        tab.threadId === request.threadId &&
        (agentOf(tab) === request.agentSessionId || tab.tabId === request.tabId)
      )
        tab.usedAt = now;
    }
  };

  /** The request's caller may have timed out, been stopped, or read the user's new message. */
  const stillAwaited = (request: PreviewAutomationRequest) =>
    Effect.runPromise(broker.awaits(request.requestId));

  const runOperation = async (
    request: PreviewAutomationRequest,
    line: { waiting: boolean; tab?: ServerTab },
    signal: AbortSignal,
  ): Promise<unknown> => {
    const arrivedAt = Date.now();
    const input = request.input;
    switch (request.operation) {
      case "status": {
        const key = request.tabId && tabKey(request.threadId, request.tabId);
        // A tab that loads again after a crash would read as gone, so wait until it is back.
        const requested = key
          ? (tabs.get(key) ??
            restored.get(key) ??
            (await pendingTabs.get(key)?.opening?.catch(() => undefined)))
          : undefined;
        // Without this the reply reads as if the browser itself were unavailable.
        if (request.tabIdExplicit && requested === undefined)
          throw new ServerBrowserPage.ServerBrowserOperationError(
            "PreviewAutomationTabNotFoundError",
            "No preview tab has this id.",
          );
        // The broker's last pick may since have closed outside the agent's control.
        const candidate = requested ?? latestThreadTab(request);
        return statusWithTitle(
          candidate !== undefined && allowed(candidate, request) ? candidate : undefined,
          request.agentSessionId,
          request.restrictedCaller,
        );
      }
      case "open": {
        if (
          previewBrowser.systemChrome &&
          Option.isNone(await Effect.runPromise(previewBrowser.systemChrome))
        ) {
          throw new ServerBrowserPage.ServerBrowserOperationError(
            "PreviewAutomationOperationError",
            PreviewBrowser.MISSING_SYSTEM_CHROME,
          );
        }
        if (!request.agentSessionId)
          throw new BrowserControlInterrupted(
            "The agent session is missing. Reconnect the provider.",
          );
        const open = input as PreviewAutomationOpenInput;
        if (
          request.restrictedCaller &&
          open.profileId !== undefined &&
          open.profileId.trim().toLowerCase() !== INCOGNITO_BROWSER_PROFILE_ID
        ) {
          throw new ServerBrowserPage.ServerBrowserOperationError(
            "PreviewAutomationExecutionError",
            "Browser profiles are not available in a linked chat; use an isolated incognito tab.",
          );
        }
        const url = open.url === undefined ? undefined : normalizePreviewUrl(open.url);
        const reuse = open.reuseExistingTab ?? true;
        const owned = ownedTabs(request);
        if (reuse && !request.tabIdExplicit && owned.length > 1)
          throw new BrowserControlInterrupted(
            "Multiple tabs are open. Pass tabId or reuseExistingTab=false.",
            "tabRequired",
          );
        // The broker knows a tab from an answer only, and an open whose page did not load gave none.
        const reuseTabId = request.tabIdExplicit
          ? request.tabId
          : (owned[0]?.tabId ?? request.tabId);
        // Resolve a dormant tab's profile and owner before launching its browser.
        const saved =
          reuse && reuseTabId !== undefined
            ? restored.get(tabKey(request.threadId, reuseTabId))
            : undefined;
        const skip =
          saved && !request.tabIdExplicit && saved.automationOwner !== request.agentSessionId;
        const found =
          reuse && reuseTabId !== undefined && !skip
            ? (dormantTab(request, reuseTabId) ??
              (await Effect.runPromise(
                findTab(request.threadId, reuseTabId).pipe(
                  Effect.catchTags({
                    ServerBrowserTabNotFoundError: () => Effect.succeed(undefined),
                  }),
                ),
              )))
            : undefined;
        if (
          request.restrictedCaller &&
          request.tabIdExplicit &&
          reuse &&
          found !== undefined &&
          !allowed(found, request)
        ) {
          throw new BrowserControlInterrupted(
            "A linked chat can only use browser tabs it opened itself.",
            "agentMismatch",
          );
        }
        if (request.restrictedCaller && request.tabIdExplicit && reuse && found === undefined) {
          throw new ServerBrowserPage.ServerBrowserOperationError(
            "PreviewAutomationTabNotFoundError",
            "No server preview tab is open for this thread. Call preview_open first.",
          );
        }
        // Only an explicit tabId reuses a tab this session did not open; a tab
        // it last read (such as the user's) is not taken over implicitly.
        const requestedProfile = request.restrictedCaller
          ? INCOGNITO_BROWSER_PROFILE_ID
          : found && open.profileId !== undefined && saved?.profileId === open.profileId
            ? saved.profileId
            : resolveOpenProfile(open.profileId);
        // A tab never switches storage. An explicit profile may need a fresh
        // tab even when the broker remembers a prior isolated session.
        const differentProfile =
          found &&
          !request.restrictedCaller &&
          open.profileId !== undefined &&
          (found.profileId ??
            ("page" in found && found.ephemeralContext
              ? INCOGNITO_BROWSER_PROFILE_ID
              : DEFAULT_BROWSER_PROFILE_ID)) !== requestedProfile;
        if (differentProfile && request.tabIdExplicit) {
          throw new ServerBrowserPage.ServerBrowserOperationError(
            "PreviewAutomationExecutionError",
            "That tab uses a different browser profile. Omit tabId and pass reuseExistingTab=false to open a new tab.",
          );
        }
        const existing =
          found &&
          !differentProfile &&
          allowed(found, request) &&
          (request.tabIdExplicit || agentOf(found) === request.agentSessionId)
            ? "page" in found
              ? found
              : await Effect.runPromise(findTab(request.threadId, found.tabId, url !== undefined))
            : undefined;
        const navigationTimeout = Math.min(request.timeoutMs, NAVIGATION_TIMEOUT_MS);
        const profileId = existing ? undefined : requestedProfile;
        if (!existing) {
          closeIdleAgentTabs();
          assertTabCapacity(request.agentSessionId);
        }
        const opened = existing
          ? undefined
          : await openTab({
              threadId: request.threadId,
              ...(url ? { url } : {}),
              ...(profileId === undefined ? {} : { profileId }),
              runtime: "server",
              reveal: false,
              automationOwner: request.agentSessionId,
              ...(request.restrictedCaller
                ? {
                    beforePublish: (snapshot) => {
                      forceIsolatedTabs.add(tabKey(snapshot.threadId, snapshot.tabId));
                    },
                  }
                : {}),
            });
        const tab =
          existing ??
          (await ensureTab(opened!).catch(async (cause) => {
            await Effect.runPromise(
              manager
                .close({ threadId: request.threadId, tabId: opened!.tabId })
                .pipe(Effect.ignore),
            );
            throw request.restrictedCaller ? new ServerBrowserLaunchError({ cause }) : cause;
          }));
        line.tab = tab;
        if (existing?.manualReloadUrl) throw reloadRequired();
        if (existing?.restoring) await existing.restoring;
        if (existing?.dialog)
          throw new BrowserControlInterrupted(
            "A browser dialog is pending. Read preview_status and use preview_dialog first.",
            "dialogPending",
          );
        return tab.control.agent(request.agentSessionId, async () => {
          if (tab.dialog)
            throw new BrowserControlInterrupted(
              "A browser dialog is pending. Read preview_status and use preview_dialog first.",
              "dialogPending",
            );
          await using _acting = await agentActs(tab);
          try {
            // Await the original navigation failure even though background creation keeps the tab.
            if (!existing) await tab.initialNavigation;
            else if (url) await navigate(tab, url, "load", navigationTimeout);
          } catch (cause) {
            // A slow page, such as one a dev server still builds, goes on loading in its open tab.
            if (!(cause instanceof Error && cause.name === "TimeoutError")) throw cause;
          }
          const reveal = open.open ?? open.show;
          if (reveal !== false) {
            await Effect.runPromise(
              manager.requestReveal({
                threadId: tab.threadId,
                tabId: tab.tabId,
                force: reveal === true,
              }),
            );
          }
          if (!existing && url) {
            await tab.page
              .waitForLoadState("load", { timeout: navigationTimeout })
              .catch(constVoid);
          }
          return statusWithTitle(tab, request.agentSessionId, request.restrictedCaller);
        });
      }
      case "recordingStop": {
        if (!request.tabIdExplicit && ownedTabs(request).length > 1)
          throw new BrowserControlInterrupted(
            "Multiple tabs belong to this agent session. Pass a tabId from preview_open or preview_status.",
            "tabRequired",
          );
        // A start that came first joins its tab's queue before this stop looks for it.
        const earlierStarts = [...startsFindingTab].filter(
          (start) =>
            start.request.agentSessionId === request.agentSessionId &&
            (!request.tabIdExplicit || start.request.tabId === request.tabId),
        );
        for (const start of earlierStarts) await start.found.catch(constVoid);
        const recordings = [...tabs.values()].filter(
          (candidate) =>
            candidate.threadId === request.threadId &&
            isTabAllowedForRequest(candidate, request) &&
            candidate.control.agentMayAct(request.agentSessionId ?? "") &&
            (candidate.recording || candidate.pendingRecordingStarts > 0),
        );
        const targetTabId = request.tabId ?? latestThreadTab(request)?.tabId;
        const tab =
          recordings.find((candidate) => candidate.tabId === targetTabId) ??
          (!request.tabIdExplicit && recordings.length === 1 ? recordings[0] : undefined);
        if (!tab) {
          throw new ServerBrowserPage.ServerBrowserOperationError(
            "PreviewAutomationRecordingNotActiveError",
            "No recording is active for this thread.",
          );
        }
        // Saving uses only the capture lock and the encoder. The viewer keeps
        // control, even on a human-opened tab with no assigned agent.
        if (
          tab.control.controller !== null &&
          !request.restrictedCaller &&
          request.agentSessionId &&
          tab.recording?.agentSessionId === request.agentSessionId
        ) {
          return stopRecording(tab);
        }
        return tab.control.agent(request.agentSessionId ?? "", () => stopRecording(tab));
      }
    }
    const found = requireTab(request);
    const start = { request, found };
    if (request.operation === "recordingStart") startsFindingTab.add(start);
    let tab: ServerTab | null;
    try {
      tab = await found;
    } finally {
      startsFindingTab.delete(start);
    }
    if (tab === null) return {};
    line.tab = tab;
    // Closing must unblock an action waiting on a dialog, without queueing behind it.
    if (request.operation === "close") {
      if (tab.control.agentId !== request.agentSessionId)
        throw new BrowserControlInterrupted(
          "Only the agent session that opened this tab can close it.",
          "agentMismatch",
        );
      if (tab.control.controller !== null)
        throw new BrowserControlInterrupted("A human controls this tab.", "humanControl");
      void tab.control.close().catch(constVoid);
      await Effect.runPromise(manager.close({ threadId: tab.threadId, tabId: tab.tabId }));
      dropTab(tab, false);
      return {};
    }
    // A click can be waiting for its dialog. Resolve it outside the serial queue,
    // with the same owner check, so the operation can finish and control can drain.
    if (request.operation === "dialog") {
      if (tab.control.controller !== null)
        throw new BrowserControlInterrupted("A human controls this tab.", "humanControl");
      await using _acting = await agentActs(tab);
      await resolveDialog(tab, input as PreviewAutomationDialogInput);
      return statusWithTitle(tab, request.agentSessionId, request.restrictedCaller);
    }
    const agentSessionId = request.agentSessionId!;
    // A tab this session did not open, while it cannot act there (another
    // agent's, or the user's while they drive): read it in place, without
    // queueing behind the human's input. Its own tabs keep the takeover
    // contract: a human taking control interrupts every agent call.
    if (
      READ_OPERATIONS.has(request.operation) &&
      tab.control.agentId !== agentSessionId &&
      !tab.control.agentCanActNow(agentSessionId)
    ) {
      return tab.control.observe(async () => {
        if (tab.dialog)
          throw new BrowserControlInterrupted(
            "A browser dialog is pending. Read preview_status.",
            "dialogPending",
          );
        return runPageWork(tab, request, signal);
      });
    }
    // In line it would wait for the dialog, which only the agent's next call can answer.
    if (tab.dialog)
      throw new BrowserControlInterrupted(
        "A browser dialog is pending. Read preview_status and use preview_dialog first.",
        "dialogPending",
      );
    line.waiting = true;
    const acting = tab.control.agent(agentSessionId, async () => {
      const generation = tab.control.generation;
      // An action whose caller gave up in line must not happen later: the agent may have repeated it.
      const timeoutMs = request.timeoutMs - (Date.now() - arrivedAt);
      if (timeoutMs <= 0 || !(await stillAwaited(request))) throw timedOutInLine(request);
      line.waiting = false;
      if (generation !== tab.control.generation) throw new BrowserControlInterrupted();
      if (tab.dialog)
        throw new BrowserControlInterrupted(
          "A browser dialog is pending. Read preview_status and use preview_dialog first.",
          "dialogPending",
        );
      await using _acting = READ_OPERATIONS.has(request.operation) ? null : await agentActs(tab);
      try {
        return await runPageWork(tab, { ...request, timeoutMs }, signal);
      } finally {
        if (generation !== tab.control.generation) ServerBrowserPage.invalidateRefs(tab.page);
      }
    });
    if (request.operation !== "recordingStart") return acting;
    tab.pendingRecordingStarts += 1;
    return acting.finally(() => {
      tab.pendingRecordingStarts -= 1;
    });
  };

  const executeTabOperation = async (
    tab: ServerTab,
    request: PreviewAutomationRequest,
    signal: AbortSignal,
  ) => {
    // Page work ends before the request does, or the request's bare timeout wins the race and
    // the reason (covered, absent, disabled) never reaches the agent.
    const input: unknown = PAGE_TIMED_OPERATIONS.has(request.operation)
      ? {
          ...(request.input as object),
          timeoutMs: Math.floor(Math.max(request.timeoutMs / 2, request.timeoutMs - 1_000)),
        }
      : request.input;
    switch (request.operation) {
      case "navigate": {
        const navigateInput = input as PreviewAutomationNavigateInput;
        await recordAction(tab, "navigate", () =>
          navigate(
            tab,
            resolveNavigationUrl(navigateInput),
            navigateInput.readiness ?? "load",
            Math.min(navigateInput.timeoutMs ?? request.timeoutMs, request.timeoutMs),
          ),
        );
        return statusWithTitle(tab, request.agentSessionId, request.restrictedCaller);
      }
      case "resize": {
        const setting = resolvePreviewViewport(input as PreviewAutomationResizeInput);
        await Effect.runPromise(
          manager.resize({ threadId: tab.threadId, tabId: tab.tabId, viewport: setting }),
        );
        await applySetting(tab, setting);
        return {
          tabId: tab.tabId,
          setting,
          viewport: layoutSize(tab) ?? UNATTACHED_FILL_VIEWPORT,
        };
      }
      case "setColorScheme": {
        const { colorScheme } = input as PreviewAutomationSetColorSchemeInput;
        const snapshot = await Effect.runPromise(
          manager.adjust({ threadId: tab.threadId, tabId: tab.tabId, colorScheme }),
        );
        await applyRendering(tab, snapshot);
        return { tabId: tab.tabId, colorScheme };
      }
      case "snapshot": {
        const options = (input ?? {}) as {
          captureScreenshot?: boolean;
          mode?: "compact" | "interactive" | "full";
        };
        const capture = () =>
          ServerBrowserPage.snapshot({
            ...tab,
            captureScreenshot: options.captureScreenshot !== false,
            // Short of the request's own deadline, so the screenshot's reason reaches the agent.
            screenshotTimeoutMs: Math.floor(request.timeoutMs * 0.8),
            compact: options.mode !== "full",
          });
        return options.captureScreenshot === false
          ? withCaptureLock(tab, capture)
          : withScreencastsPaused(tab, capture);
      }
      case "click": {
        const clickInput = input as PreviewAutomationClickInput;
        await recordAction(tab, "click", () =>
          ServerBrowserPage.click(tab.page, clickInput, pointerFor(tab)),
        );
        return undefined;
      }
      case "hover":
        return recordAction(tab, "hover", () =>
          ServerBrowserPage.hover(tab.page, input as PreviewAutomationHoverInput, pointerFor(tab)),
        );
      case "select":
        return recordAction(tab, "select", () =>
          ServerBrowserPage.select(tab.page, input as PreviewAutomationSelectInput),
        );
      case "drag":
        return recordAction(tab, "drag", () =>
          ServerBrowserPage.drag(tab.page, input as PreviewAutomationDragInput, pointerFor(tab)),
        );
      case "upload":
        return recordAction(tab, "upload", () =>
          uploadFiles(tab, input as PreviewAutomationUploadInput),
        );
      case "type":
        return recordAction(tab, "type", () =>
          ServerBrowserPage.type(tab.page, input as PreviewAutomationTypeInput),
        );
      case "press":
        return recordAction(tab, "press", () =>
          ServerBrowserPage.press(tab.page, input as PreviewAutomationPressInput),
        );
      case "scroll":
        return recordAction(tab, "scroll", () =>
          ServerBrowserPage.scroll(tab.page, input as PreviewAutomationScrollInput),
        );
      case "evaluate":
        return ServerBrowserPage.evaluate(
          tab.cdp,
          input as PreviewAutomationEvaluateInput,
          request.timeoutMs,
          tab.loading ? { page: tab.page, signal } : undefined,
        );
      case "waitFor": {
        // A queued wait must let the new controller type or click to make the very change
        // it awaits. Observers already run outside the queue and can keep watching.
        const queued = tab.control.agentCanActNow(request.agentSessionId!);
        const generation = tab.control.generation;
        return ServerBrowserPage.waitFor(tab.page, input as PreviewAutomationWaitForInput, () => {
          if (queued && generation !== tab.control.generation)
            throw new BrowserControlInterrupted();
          return stillAwaited(request);
        });
      }
      case "recordingStart": {
        const recording = await startRecording(
          tab,
          request.agentSessionId!,
          request.timeoutMs,
          signal,
        );
        return { tabId: tab.tabId, recording: true, startedAt: recording.startedAt };
      }
    }
  };

  const timedOutInLine = (request: PreviewAutomationRequest) =>
    new ServerBrowserPage.ServerBrowserOperationError(
      "PreviewAutomationTimeoutError",
      `${request.operation} did not start within ${request.timeoutMs}ms.`,
      { reason: "queued" },
    );

  const handleRequest = (connectionId: string, request: PreviewAutomationRequest) => {
    let answer: unknown;
    const line: { waiting: boolean; tab?: ServerTab } = { waiting: false };
    const perform = Effect.tryPromise({
      // A call can wait in line behind another on its tab. Answer within the broker's grace even
      // then: an unanswered call disconnects this host and fails every other agent's call too.
      try: async (signal) => {
        const deadlineAbort = new AbortController();
        const combinedSignal = AbortSignal.any([signal, deadlineAbort.signal]);
        answer = await ServerBrowserPage.withDeadline(
          runOperation(request, line, combinedSignal).finally(() => markUsed(request)),
          request.timeoutMs + UNANSWERED_AFTER_MS,
          () => {
            deadlineAbort.abort();
            return line.waiting
              ? timedOutInLine(request)
              : new ServerBrowserPage.ServerBrowserOperationError(
                  "PreviewAutomationTimeoutError",
                  `${request.operation} did not finish within ${request.timeoutMs}ms.`,
                );
          },
        );
        return answer;
      },
      catch: (cause) => {
        // Chrome output and setup commands can name files or hosts on the owner's computer.
        if (request.restrictedCaller && isLaunchError(cause) && !isInstallingError(cause.cause))
          return new ServerBrowserPage.ServerBrowserOperationError(
            "PreviewAutomationExecutionError",
            "The browser could not start. Ask the owner to check browser setup.",
          );
        return ServerBrowserPage.toOperationError(cause);
      },
    });
    const outcome =
      request.operation === "recordingStart"
        ? perform.pipe(
            // Running out of time aborts the start's signal, so it cannot record later.
            Effect.timeoutOrElse({
              duration: request.timeoutMs,
              orElse: () =>
                answer === undefined
                  ? Effect.fail(
                      new ServerBrowserPage.ServerBrowserOperationError(
                        "PreviewAutomationTimeoutError",
                        "The recording start timed out.",
                        { reason: "The start was cancelled and will not record." },
                      ),
                    )
                  : Effect.succeed(answer),
            }),
          )
        : perform;
    return outcome.pipe(
      Effect.match({
        onSuccess: (result) => {
          const notified = line.tab?.notifiedAfterReload;
          const agent = request.agentSessionId;
          const reloaded =
            notified && agent && !notified.has(agent) && request.operation !== "close";
          if (reloaded) notified.add(agent);
          return { ok: true as const, result, ...(reloaded ? { reloaded: true as const } : {}) };
        },
        onFailure: (error) => ({
          ok: false as const,
          error: {
            _tag: error.tag,
            message: error.message,
            ...(error.detail === undefined ? {} : { detail: error.detail }),
          },
        }),
      }),
      Effect.flatMap((outcome) =>
        broker.respond({
          clientId: SERVER_HOST_CLIENT_ID,
          connectionId,
          requestId: request.requestId,
          ...outcome,
        }),
      ),
      Effect.ignore,
    );
  };

  /** Any client or agent may change these; the page follows what was published. */
  const applyPublished = (tab: ServerTab, event: Extract<PreviewEvent, { type: "resized" }>) =>
    tab.control.system(async () => {
      if (!viewportSettingsEqual(event.snapshot.viewport ?? FILL_PREVIEW_VIEWPORT, tab.setting)) {
        await applySetting(tab, event.snapshot.viewport ?? FILL_PREVIEW_VIEWPORT);
      }
      await applyRendering(tab, event.snapshot);
      const request = event.request;
      if (request?.clear === "cookies") {
        await tab.cdp.send("Network.clearBrowserCookies");
        await contexts.clearedCookies(tab.page.context());
      }
      if (request?.clear === "cache") await tab.cdp.send("Network.clearBrowserCache");
      if (request?.hardReload) {
        if (tab.manualReloadUrl !== null) {
          await tab.page.goto(tab.manualReloadUrl, VIEWER_NAVIGATION_OPTIONS);
          tab.manualReloadUrl = null;
          tab.notifiedAfterReload = new Set();
        } else {
          await tab.cdp.send("Page.reload", { ignoreCache: true });
        }
      }
    });

  /** Never waits: a tab that is starting, busy or frozen must not hold up any other tab's events. */
  const mirrorManagerEvent = (event: PreviewEvent) => {
    const key = tabKey(event.threadId, event.tabId);
    if (event.type === "opened") {
      if (event.snapshot.runtime === "server") void ensureTab(event.snapshot).catch(constVoid);
      return;
    }
    const tab = tabs.get(key);
    const pending = pendingTabs.get(key);
    if (event.type === "closed") {
      if (restored.delete(key) && !tab) reportLiveTabs();
      pageCrashes.delete(key);
      if (!tab && pending) closedPendingTabs.add(key);
      if (!tab) return;
      closedSessions.add(key);
      dropTab(tab, false);
      closedSessions.delete(key);
      return;
    }
    if (event.type !== "resized") return;
    const saved = restored.get(key);
    if (!tab && saved) restored.set(key, { ...event.snapshot, usedAt: saved.usedAt });
    const opened = pending?.opening?.catch(constVoid) ?? Promise.resolve(tab);
    void opened
      .then((open) => (open ? applyPublished(open, event) : undefined))
      .catch((cause: unknown) =>
        runFork(Effect.logWarning("server preview could not apply a tab setting", { cause })),
      );
  };

  const releaseViewerInput = async (viewer: ViewerState, session: CDPSession) => {
    for (const pressed of viewer.pressedKeys.values()) {
      await session.send("Input.dispatchKeyEvent", { type: "keyUp", ...pressed }).catch(constVoid);
    }
    viewer.pressedKeys.clear();
    for (const [button, point] of viewer.pressedButtons) {
      await session
        .send("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          button,
          ...point,
          buttons: 0,
          clickCount: 1,
        })
        .catch(constVoid);
    }
    viewer.pressedButtons.clear();
    viewer.requestedSize = null;
  };

  /** After a viewer had control. An agent's page then takes its own size back. */
  const endViewerControl = async (tab: ServerTab, viewer: ViewerState, session: CDPSession) => {
    const sized = viewer.requestedSize !== null;
    await releaseViewerInput(viewer, session);
    // Without an agent a viewer that returns has control at once, and would only resize it again.
    if (!sized || tab.desktop || tab.closing || tab.control.agentId === null) return;
    // Beside an open dialog Chrome applies the size but does not answer, so do not wait for it.
    await ServerBrowserPage.withDeadline(
      applySetting(tab, tab.setting),
      RESIZE_ANSWER_WAIT_MS,
      () => new Error("The page did not answer the resize."),
    ).catch(constVoid);
  };

  const dispatchViewerInput = async (
    tab: ServerTab,
    session: CDPSession,
    viewer: ViewerState,
    raw: unknown,
  ) => {
    const message = asRecord(raw);
    if (!message) return;
    const modifiers = modifiersOf(message);
    switch (message.type) {
      case "mouse": {
        const action = message.action;
        const type =
          action === "down" ? "mousePressed" : action === "up" ? "mouseReleased" : "mouseMoved";
        const button = ["none", "left", "middle", "right"].includes(String(message.button))
          ? (message.button as "none" | "left" | "middle" | "right")
          : "none";
        if (action === "down" && button === "left" && !tab.desktop)
          await runInFrames(tab, "globalThis.personPresses?.()", PRESS_NOTICE_MS);
        await session.send("Input.dispatchMouseEvent", {
          type,
          x: num(message.x),
          y: num(message.y),
          button,
          buttons: num(message.buttons),
          clickCount: num(message.clickCount, type === "mouseMoved" ? 0 : 1),
          modifiers,
        });
        if (button !== "none") {
          if (action === "down")
            viewer.pressedButtons.set(button, { x: num(message.x), y: num(message.y) });
          else if (action === "up") viewer.pressedButtons.delete(button);
        }
        return;
      }
      case "wheel":
        viewer.scrolledAt = Date.now();
        await session.send("Input.dispatchMouseEvent", {
          type: "mouseWheel",
          x: num(message.x),
          y: num(message.y),
          deltaX: num(message.deltaX),
          deltaY: num(message.deltaY),
          modifiers,
        });
        return;
      case "find": {
        const { text, sequence } = message;
        if (
          typeof text !== "string" ||
          !text ||
          typeof sequence !== "number" ||
          !Number.isSafeInteger(sequence)
        )
          return;
        const found = await ServerBrowserPage.withDeadline(
          ServerBrowserPage.findInPage(session, text, message.backwards === true),
          VIEWER_PAGE_WAIT_MS,
          () => new Error("This page is busy."),
        ).catch(() => null);
        viewer.push({ _tag: "find", sequence, found });
        return;
      }
      case "key": {
        const key = typeof message.key === "string" ? message.key : "";
        const code = typeof message.code === "string" ? message.code : "";
        const text = typeof message.text === "string" ? message.text : undefined;
        const windowsVirtualKeyCode = num(
          message.keyCode,
          key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0,
        );
        if (message.action === "up") {
          if (key === "Escape" && !viewer.pressedKeys.has(code || key)) return;
          await session.send("Input.dispatchKeyEvent", {
            type: "keyUp",
            key,
            code,
            modifiers,
            windowsVirtualKeyCode,
          });
          viewer.pressedKeys.delete(code || key);
          return;
        }
        if (
          key === "Escape" &&
          modifiers === 0 &&
          (await ServerBrowserPage.exitFullscreen(tab.page))
        )
          return;
        const command = editingCommand(key, modifiers);
        // Only the controlling viewer's own copy and cut reach its clipboard.
        const copying =
          !tab.desktop && (command?.commands[0] === "copy" || command?.commands[0] === "cut");
        // Clear what any frame kept from an earlier key, so only this key's copy is read.
        if (copying) await takeCopiedText(tab);
        await session.send("Input.dispatchKeyEvent", {
          type: text ? "keyDown" : "rawKeyDown",
          key,
          code,
          modifiers,
          ...(text ? { text, unmodifiedText: text } : {}),
          ...(message.repeat === true ? { autoRepeat: true } : {}),
          ...command,
          windowsVirtualKeyCode,
        });
        viewer.pressedKeys.set(code || key, { key, code, windowsVirtualKeyCode });
        if (copying) {
          const copied = await takeCopiedText(tab);
          if (copied) viewer.push({ _tag: "clipboard", text: copied });
        }
        return;
      }
      case "text":
        if (typeof message.text === "string" && message.text.length > 0) {
          for (const text of pastePieces(message.text))
            await session.send("Input.insertText", { text });
        }
        return;
      case "resize": {
        const width = Math.min(Math.round(num(message.width)), 3840);
        const height = Math.min(Math.round(num(message.height)), 2160);
        if (width < 100 || height < 100) return;
        viewer.requestedSize = { width, height, order: ++viewerResizeOrder };
        if (tab.setting._tag !== "fill" || tab.desktop) return;
        const current = tab.page.viewportSize();
        if (current?.width === width && current.height === height) return;
        await tab.page.setViewportSize({ width, height });
        // The new size alone puts the page back to 100%.
        if (tab.zoomFactor !== 1) await applyZoom(tab);
        broadcastViewport(tab);
        return;
      }
      case "viewport": {
        const setting = decodeViewportSetting(message.setting);
        await Effect.runPromise(
          manager.resize({ threadId: tab.threadId, tabId: tab.tabId, viewport: setting }),
        );
        await applySetting(tab, setting);
        return;
      }
      case "navigate":
        if (typeof message.url === "string") {
          const url = normalizePreviewUrl(message.url);
          await tab.page.goto(url, VIEWER_NAVIGATION_OPTIONS);
          tab.manualReloadUrl = null;
        }
        return;
      case "history":
        if (
          num(message.delta) < 0 &&
          !canGoBack(await tab.cdp.send("Page.getNavigationHistory").catch(() => null))
        )
          return;
        await (num(message.delta) < 0
          ? tab.page.goBack(VIEWER_NAVIGATION_OPTIONS)
          : tab.page.goForward(VIEWER_NAVIGATION_OPTIONS));
        return;
      case "reload":
        if (tab.manualReloadUrl !== null) {
          await tab.page.goto(tab.manualReloadUrl, VIEWER_NAVIGATION_OPTIONS);
          tab.manualReloadUrl = null;
          tab.notifiedAfterReload = new Set();
          return;
        }
        // A hard reload fetches everything again, as Chrome's Shift+Reload does.
        if (message.ignoreCache === true) {
          await session.send("Page.reload", { ignoreCache: true });
          return;
        }
        await tab.page.reload(VIEWER_NAVIGATION_OPTIONS);
        return;
      case "probe": {
        const x = num(message.x);
        const y = num(message.y);
        const result = await session.send("Runtime.evaluate", {
          expression: `(${EDITABLE_AT_POINT_SCRIPT})(${x}, ${y})`,
          returnByValue: true,
        });
        viewer.push({ _tag: "probe", x, y, editable: result.result.value === true });
        return;
      }
    }
  };

  const attachViewer: ServerBrowser["Service"]["attachViewer"] = (input) =>
    Effect.gen(function* () {
      const tab = yield* findTab(input.threadId, input.tabId);
      const output = yield* Queue.make<ServerBrowserViewerOutput>({
        capacity: VIEWER_OUTPUT_LIMIT,
        strategy: "dropping",
      });
      const session = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () => tab.page.context().newCDPSession(tab.page),
          catch: (cause) => new ServerBrowserLaunchError({ cause }),
        }),
        (session) =>
          Effect.promise(() =>
            session
              .send("Page.stopScreencast")
              .catch(constVoid)
              .then(() => session.detach())
              .catch(constVoid),
          ),
      );
      const quality = Math.min(100, Math.max(1, Math.round(input.quality)));
      // Chromium may drop the final frame during a burst; send a still when it settles.
      let framesInFlight = 0;
      let mayHaveDropped = false;
      let motion = false;
      const recentFrames: Array<number> = [];
      let screencastParams = Promise.resolve();
      let screencastScale = 1;
      const startScreencast = (scale: number) => {
        screencastScale = scale;
        screencastParams = screencastParams.then(async () => {
          // A scaled capture is rendering; its resume starts the stream.
          if (tab.capturing > 0) return;
          await session.send("Page.stopScreencast").catch(constVoid);
          await session
            .send("Page.startScreencast", {
              format: "jpeg",
              quality: screencastScale < 1 ? Math.min(quality, SCREENCAST_MOTION_QUALITY) : quality,
              maxWidth: Math.max(1, Math.round(input.maxWidth * screencastScale)),
              maxHeight: Math.max(1, Math.round(input.maxHeight * screencastScale)),
            })
            .catch(constVoid);
        });
        return screencastParams;
      };
      const viewer: ViewerState = {
        id: NodeCrypto.randomUUID(),
        canOperate: input.canOperate,
        pressedKeys: new Map(),
        pressedButtons: new Map(),
        push: (next) => {
          // Dropped frames must still release Chromium.
          if (Queue.offerUnsafe(output, next)) return;
          if (next._tag === "frame") runFork(next.ack);
          // State a stalled viewer cannot miss replaces its backlog. It runs
          // synchronously so an older replacement can never land after a newer one.
          else if (
            next._tag === "gone" ||
            next._tag === "reconnect" ||
            next._tag === "control" ||
            next._tag === "fileChooser"
          ) {
            const dropped = Effect.runSyncExit(Queue.clear(output));
            if (dropped._tag === "Failure") return;
            Queue.offerUnsafe(output, next);
            // The controller's open picker may have been in the dropped backlog.
            const chooser = next._tag === "control" ? fileChooserMessage(tab) : null;
            if (chooser && tab.control.controller === viewer.id) Queue.offerUnsafe(output, chooser);
            for (const item of dropped.value) if (item._tag === "frame") runFork(item.ack);
          }
        },
        pause: () => {
          screencastParams = screencastParams.then(() =>
            session.send("Page.stopScreencast").then(constVoid, constVoid),
          );
          return screencastParams;
        },
        resume: () => startScreencast(screencastScale),
        scrolledAt: 0,
        requestedSize: null,
      };
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          tab.viewers.add(viewer);
          reportLiveTabs();
        }),
        () =>
          Effect.promise(async () => {
            // Control is free at once; letting go of held keys waits for the page, which may be frozen.
            await ServerBrowserPage.withDeadline(
              tab.control.disconnect(viewer.id, () => endViewerControl(tab, viewer, tab.cdp)),
              VIEWER_PAGE_WAIT_MS,
              () => new Error("The page is still busy."),
            ).catch(constVoid);
            tab.viewers.delete(viewer);
            broadcastControl(tab);
            reportLiveTabs();
          }),
      );
      // The page went while this viewer connected to it, so nobody told it.
      if (tab.closing) viewer.push({ _tag: "reconnect" });
      if (input.canOperate && tab.control.agentId === null && tab.control.controller === null) {
        // Input waits its turn behind work already running; watching does not.
        void tab.control.take(viewer.id).catch(constVoid);
      }
      broadcastControl(tab);
      pushFileChooser(tab);
      offerDownloads(tab);
      // Full scale: a scaled capture would flash in every other viewer.
      const pushStill = async () => {
        const data = await withCaptureLock(tab, () =>
          ServerBrowserPage.withDeadline(
            ServerBrowserPage.captureViewport(tab.page, session, {
              format: "jpeg",
              quality,
              scale: 1,
            }),
            STILL_TIMEOUT_MS,
            () => new Error("The page sent no frame."),
          ),
        ).catch(() => null);
        if (data)
          viewer.push({ _tag: "frame", data: Buffer.from(data, "base64"), ack: Effect.void });
      };
      let settleTimer: ReturnType<typeof setTimeout> | null = null;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (settleTimer !== null) clearTimeout(settleTimer);
        }),
      );
      let screencastStarted = false;
      session.on("Page.screencastFrame", (frame) => {
        screencastStarted = true;
        if (framesInFlight > 0) mayHaveDropped = true;
        framesInFlight += 1;
        const arrivedAt = Date.now();
        recentFrames.push(arrivedAt);
        while (recentFrames[0]! < arrivedAt - SCREENCAST_MOTION_WINDOW_MS) recentFrames.shift();
        if (
          !motion &&
          recentFrames.length >= SCREENCAST_MOTION_FRAMES &&
          arrivedAt - viewer.scrolledAt < SCREENCAST_MOTION_WINDOW_MS
        ) {
          motion = true;
          void startScreencast(0.5);
        } else if (motion && arrivedAt - viewer.scrolledAt > SCREENCAST_SETTLE_MS) {
          // The page keeps animating after the scroll; its own frames are sharp again.
          motion = false;
          recentFrames.length = 0;
          void startScreencast(1);
        }
        if (settleTimer !== null) clearTimeout(settleTimer);
        settleTimer = setTimeout(() => {
          settleTimer = null;
          if (!motion && !mayHaveDropped) return;
          mayHaveDropped = false;
          if (motion) {
            motion = false;
            recentFrames.length = 0;
            void startScreencast(1);
          }
          void pushStill();
        }, SCREENCAST_SETTLE_MS);
        viewer.push({
          _tag: "frame",
          data: Buffer.from(frame.data, "base64"),
          ack: Effect.promise(() =>
            sleepUntil(arrivedAt + SCREENCAST_ACK_PACE_MS).then(() => {
              framesInFlight -= 1;
              return session
                .send("Page.screencastFrameAck", { sessionId: frame.sessionId })
                .catch(constVoid);
            }),
          ),
        });
      });
      let latestMove = 0;
      const actOnPage = (message: Record<string, unknown>) => {
        const arrivedAt = Date.now();
        const move =
          message.type === "mouse" && message.action === "move" ? ++latestMove : undefined;
        const acting = tab.control.human(viewer.id, async () => {
          // A page that was busy catches up with the pointer, not with its every step.
          if (move !== undefined && move !== latestMove && Date.now() - arrivedAt > STALE_MOVE_MS)
            return;
          await dispatchViewerInput(tab, session, viewer, message);
        });
        return LEAVES_PAGE.has(message.type) ? leavingPage(tab, acting) : acting;
      };
      broadcastViewport(tab);
      yield* Effect.promise(() => startScreencast(1));
      // An idle page does not repaint for a new screencast, so the viewer
      // starts from a still unless a live frame beat it.
      // A frozen page has none to give, and must not keep its viewer from reloading it.
      if (!screencastStarted)
        yield* Effect.promise(() =>
          ServerBrowserPage.withDeadline(
            pushStill(),
            VIEWER_PAGE_WAIT_MS,
            () => new Error("The page sent no frame yet."),
          ).catch(constVoid),
        );
      return {
        output,
        input: (raw: unknown) =>
          Effect.promise(async () => {
            if (!viewer.canOperate) return;
            const message = asRecord(raw);
            if (!message) return;
            try {
              if (message.type === "takeControl") {
                const taking = tab.control.take(viewer.id);
                broadcastControl(tab);
                await taking;
                pushFileChooser(tab);
                offerDownloads(tab);
              } else if (message.type === "releaseControl") {
                const releasing = tab.control.release(viewer.id, () =>
                  endViewerControl(tab, viewer, session),
                );
                broadcastControl(tab);
                await releasing;
              } else if (message.type === "stopLoading") {
                if (tab.control.controller === viewer.id) await stopLoading(tab);
              } else if (
                message.type === "dialog" &&
                tab.control.controller === viewer.id &&
                (message.dialogId === undefined || typeof message.dialogId === "string") &&
                typeof message.accept === "boolean"
              ) {
                await resolveDialog(tab, {
                  accept: message.accept,
                  dialogId: message.dialogId,
                  ...(typeof message.promptText === "string"
                    ? { promptText: message.promptText }
                    : {}),
                });
              } else {
                await actOnPage(message);
              }
            } catch {
              // Rejected ownership cannot mutate the page; refresh the viewer's controls.
              broadcastControl(tab);
            }
          }),
      } satisfies ServerBrowserViewer;
    });

  yield* manager.events.pipe(
    Stream.runForEach((event) => Effect.sync(() => mirrorManagerEvent(event))),
    Effect.forkScoped,
  );
  // Whoever runs the server learns the fix before anyone opens a tab.
  if (
    !PreviewBrowserHost.sandboxDisabled(yield* HostProcess.Environment) &&
    (yield* PreviewBrowserHost.setupAdvised(previewBrowser.systemChrome !== undefined))
  ) {
    yield* Effect.logWarning(
      `This host blocks the sandbox SSHCode's browser runs in, so browser tabs and HTML previews will not start. Run \`${setupCommand}\` once to allow it.`,
    );
  }
  // The desktop took its page back (closed, swapped, crashed, or devtools opened).
  // The session stays; the next viewer or agent reconnects when it re-attaches.
  yield* desktopChannel.detached.pipe(
    Stream.runForEach((key) =>
      Effect.sync(() => {
        const tab = tabs.get(tabKey(key.threadId, key.tabId));
        if (tab?.desktop) dropTab(tab, false);
      }),
    ),
    Effect.forkScoped,
  );
  // The page came back, for example after its DevTools closed. Reconnect now
  // rather than on the next viewer or agent, or the tab's URL and title stop
  // reaching every client in the meantime.
  yield* desktopChannel.attached.pipe(
    Stream.runForEach((key) =>
      Effect.gen(function* () {
        const session = manager
          .list({ threadId: ThreadId.make(key.threadId) })
          .pipe(
            Effect.map(({ sessions }) =>
              sessions.find(
                (candidate) => candidate.tabId === key.tabId && candidate.runtime === "server",
              ),
            ),
          );
        let tab = tabs.get(tabKey(key.threadId, key.tabId));
        if (!tab) {
          const snapshot = yield* session;
          if (!snapshot) return;
          tab = yield* Effect.tryPromise(() => ensureTab(snapshot));
        }
        if (tab.desktop || (yield* desktopChannel.isAttached(key)) !== "navigate") return;
        // The server runs this tab itself, as it does an agent's until its chat is opened. The panel
        // shows a failed address itself, and one that was a file would download again.
        const status = (yield* session)?.navStatus;
        if (status?._tag === "Loading" || status?._tag === "Success")
          yield* desktopChannel.load(key, status.url);
      }).pipe(Effect.ignore),
    ),
    Effect.forkScoped,
  );
  yield* Effect.sync(closeIdleAgentTabs).pipe(
    Effect.repeat(Schedule.spaced(IDLE_SWEEP_INTERVAL)),
    Effect.forkScoped,
  );
  const environmentId = yield* environment.getEnvironmentId;
  const hostSession = broker
    .connect(
      {
        clientId: SERVER_HOST_CLIENT_ID,
        environmentId,
        supportedOperations: [...PREVIEW_AUTOMATION_SERVER_OPERATIONS],
      },
      { preferred: true },
    )
    .pipe(
      Effect.flatMap((events) =>
        events.pipe(
          Stream.runForEach((event) => {
            if (event.type === "connected") {
              hostConnectionId = event.connectionId;
              return Effect.sync(reportLiveTabs);
            }
            return handleRequest(event.connectionId, event.request).pipe(
              Effect.forkScoped,
              Effect.asVoid,
            );
          }),
        ),
      ),
    );
  // The broker disconnects timed-out hosts, including slow first installs. Reconnect.
  yield* hostSession.pipe(
    Effect.exit,
    Effect.andThen(Effect.sleep(HOST_RECONNECT_DELAY)),
    Effect.forever,
    Effect.forkScoped,
  );
  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      // Closing Chromium during shutdown is not a request to close the user's tabs.
      stopping = true;
      await contexts.close();
    }),
  );

  const clearProfile = (profileId: string) =>
    Effect.tryPromise({
      try: () => contexts.clearProfile(profileId),
      catch: (cause) => new PreviewClearProfileError({ profileId, cause }),
    });

  return ServerBrowser.of({
    attachViewer,
    clearProfile,
    reportProfiles,
    openDownload,
    answerFileChooser,
  });
});

export const layer = Layer.effect(ServerBrowser, make);
