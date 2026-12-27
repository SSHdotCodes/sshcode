"use client";

import {
  type DesktopPreviewTabState,
  PREVIEW_TITLE_MAX_LENGTH,
  PREVIEW_URL_MAX_LENGTH,
  type PreviewNavStatus,
  type PreviewReportStatusInput,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import * as Option from "effect/Option";
import { useEffect, useEffectEvent, useMemo, useRef } from "react";

import {
  flushPendingFaviconsForThread,
  recordFaviconForThread,
  useFaviconProjectRefForThread,
} from "~/browserFaviconStore";
import { useBrowserPointerStore } from "~/browser/browserPointerStore";
import { acquireBrowserSurfaceActivity } from "~/browser/browserSurfaceStore";
import { applyPreviewDesktopState, type DesktopPreviewOverlay } from "~/previewStateStore";
import { previewEnvironment } from "~/state/preview";
import { usePreparedConnection } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";

import { previewBridge } from "./previewBridge";

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/**
 * Mirrors low-latency desktop state into the store and reflects navigation
 * events back to the server. Webview lifetime is owned by ElectronBrowserHost.
 */
export function usePreviewBridge(input: {
  threadRef: ScopedThreadRef;
  tabId: string;
  runtimeTabId: string;
  /** The server drives this tab and reports its navigation itself. */
  serverDriven?: boolean;
}): void {
  const { threadRef, tabId, runtimeTabId, serverDriven = false } = input;
  const clearBrowserPointer = useBrowserPointerStore((state) => state.clear);
  const reportStatus = useAtomCommand(previewEnvironment.reportStatus, "preview status report");
  const bridge = previewBridge;
  const threadKey = scopedThreadKey(threadRef);
  const stableThreadRef = useMemo(() => {
    const parsed = parseScopedThreadKey(threadKey);
    if (!parsed) throw new Error(`Invalid scoped thread key: ${threadKey}`);
    return parsed;
  }, [threadKey]);
  const projectRef = useFaviconProjectRefForThread(stableThreadRef);
  const preparedConnection = usePreparedConnection(stableThreadRef.environmentId);
  const environmentHostname = Option.isSome(preparedConnection)
    ? new URL(preparedConnection.value.httpBaseUrl).hostname
    : undefined;

  // One bridge subscription does both jobs (mirror state + forward to
  // server) so the desktop bridge keeps a single listener entry per tab.
  const statusReporter = useRef<PreviewStatusReporter | null>(null);
  const lastDesktopNavStatus = useRef<DesktopPreviewTabState["navStatus"] | null>(null);
  const releaseCaptureActivity = useRef<(() => void) | null>(null);
  const handleStateChange = useEffectEvent(
    (changedTabId: string, state: DesktopPreviewTabState): void => {
      if (changedTabId !== runtimeTabId) return;
      // A guest parked outside the window sends no frame while the window is
      // hidden or covered, so a server screenshot would wait forever. Keep it
      // composited behind the app, as a recording does, until the capture ends.
      if (state.capturing === true) {
        releaseCaptureActivity.current ??= acquireBrowserSurfaceActivity(runtimeTabId);
      } else {
        releaseCaptureActivity.current?.();
        releaseCaptureActivity.current = null;
      }
      if (shouldClearBrowserPointer(lastDesktopNavStatus.current, state.navStatus)) {
        clearBrowserPointer(runtimeTabId);
      }
      lastDesktopNavStatus.current = state.navStatus;
      applyPreviewDesktopState(stableThreadRef, tabId, projectDesktopState(state));
      if (state.favicon) {
        recordFaviconForThread(stableThreadRef, state.favicon, projectRef, environmentHostname);
      }
      if (!serverDriven) statusReporter.current?.update(state);
    },
  );
  useEffect(() => {
    if (!bridge || typeof window === "undefined") return;
    const reporter = createPreviewStatusReporter((status) =>
      reportStatus({
        environmentId: stableThreadRef.environmentId,
        input: { threadId: stableThreadRef.threadId, tabId, ...status },
      }),
    );
    statusReporter.current = reporter;
    lastDesktopNavStatus.current = null;
    const unsubscribe = bridge.onStateChange(handleStateChange);
    return () => {
      unsubscribe();
      reporter.dispose();
      statusReporter.current = null;
      releaseCaptureActivity.current?.();
      releaseCaptureActivity.current = null;
    };
  }, [bridge, reportStatus, runtimeTabId, stableThreadRef, tabId]);
  useEffect(() => {
    if (!projectRef) return;
    flushPendingFaviconsForThread(stableThreadRef, projectRef, environmentHostname);
  }, [environmentHostname, projectRef, stableThreadRef]);
}

function shouldClearBrowserPointer(
  previous: DesktopPreviewTabState["navStatus"] | null,
  current: DesktopPreviewTabState["navStatus"],
): boolean {
  if (!previous) return false;
  if (current.kind === "Loading" && previous.kind !== "Loading") return true;
  if (current.kind === "Idle" || previous.kind === "Idle") return false;
  return current.url !== previous.url;
}

export function projectDesktopState(state: DesktopPreviewTabState): DesktopPreviewOverlay {
  const navOrigin = state.navStatus.kind === "Idle" ? null : originOf(state.navStatus.url);
  return {
    hasWebContents: state.webContentsId !== null,
    canGoBack: state.canGoBack,
    canGoForward: state.canGoForward,
    loading: state.navStatus.kind === "Loading",
    zoomFactor: state.zoomFactor,
    pictureInPicture: state.pictureInPicture,
    colorScheme: state.colorScheme,
    audioMuted: state.audioMuted,
    audible: state.audible,
    controller: state.controller,
    favicon: state.favicon && originOf(state.favicon.pageUrl) === navOrigin ? state.favicon : null,
  };
}

type PreviewStatusReport = Omit<PreviewReportStatusInput, "threadId" | "tabId">;

export interface PreviewStatusReporter {
  readonly update: (state: DesktopPreviewTabState) => void;
  readonly dispose: () => void;
}

/** A page may change its title many times a second. */
const TITLE_REPORT_INTERVAL_MS = 1_000;

/**
 * Tells the server where one tab is.
 *
 * - Idle never reports — the tab is post-close or pre-load and the server
 *   already knows the canonical state from `open` / `closed`.
 * - The same (kind, url) is told once, so Loading→Loading→Loading for one
 *   URL collapses to a single RPC. A loaded page that changes its title is told
 *   again: a page that moves on without loading says its new title only then.
 * - LoadFailed always reports (the server uses it to emit `failed`).
 */
export function createPreviewStatusReporter(
  report: (status: PreviewStatusReport) => Promise<{ readonly _tag: "Success" | "Failure" }>,
): PreviewStatusReporter {
  let latest: DesktopPreviewTabState | null = null;
  let last: PreviewNavStatus | null = null;
  let titleTimer: ReturnType<typeof setTimeout> | null = null;

  const forward = () => {
    const navStatus = latest && toReportedNavStatus(latest.navStatus);
    if (!latest || !navStatus) return;
    if (
      navStatus._tag !== "LoadFailed" &&
      last?._tag === navStatus._tag &&
      last.url === navStatus.url
    ) {
      if (navStatus._tag === "Loading" || last.title === navStatus.title) return;
      if (titleTimer !== null) return;
      titleTimer = setTimeout(() => {
        titleTimer = null;
        forward();
      }, TITLE_REPORT_INTERVAL_MS);
    } else if (titleTimer !== null) {
      // A pending title belongs to the previous page. Its timer would repeat a new failure.
      clearTimeout(titleTimer);
      titleTimer = null;
    }
    last = navStatus;
    void report({
      navStatus,
      canGoBack: latest.canGoBack,
      canGoForward: latest.canGoForward,
    }).then((result) => {
      // The server did not hear it, so the page's next change says it again.
      if (result._tag === "Failure" && last === navStatus) last = null;
    });
  };

  return {
    update: (state) => {
      latest = state;
      forward();
    },
    dispose: () => {
      if (titleTimer !== null) clearTimeout(titleTimer);
      latest = null;
    },
  };
}

function toReportedNavStatus(
  status: DesktopPreviewTabState["navStatus"],
): Exclude<PreviewNavStatus, { readonly _tag: "Idle" }> | null {
  if (status.kind === "Idle") return null;
  // The server refuses longer ones, and the tab would stay on the page before.
  const url = status.url.slice(0, PREVIEW_URL_MAX_LENGTH);
  const title = status.title.slice(0, PREVIEW_TITLE_MAX_LENGTH);
  return status.kind === "LoadFailed"
    ? { _tag: "LoadFailed", url, title, code: status.code, description: status.description }
    : { _tag: status.kind, url, title };
}
