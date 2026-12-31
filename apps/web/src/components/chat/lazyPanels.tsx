import { useEffect } from "react";

import { preloadChunk } from "../../lib/chunkReloadGuard";
import { whenIdle } from "../../lib/idleWork";
import { lazyWithPreload } from "../../lib/lazyWithPreload";
import type { DiffPanelProps } from "../DiffPanel";
import type { FilePreviewPanelProps } from "../files/FilePreviewPanel";
import { TerminalDrawer } from "../LazyThreadTerminalDrawer";
import type { InlineDiffProps } from "./InlineDiff";
import { PanelLoading } from "../ui/panel-loading";

/** By now the first chat is on screen, and nothing here competes with it. */
const PRELOAD_AFTER_MS = 2_000;

export const DiffPanel = lazyWithPreload<DiffPanelProps>(
  () => import("../DiffPanel").then((module) => module.default),
  { placeholder: <PanelLoading label="Loading changes…" /> },
);

export const InlineDiff = lazyWithPreload<InlineDiffProps>(
  () => import("./InlineDiff").then((module) => module.InlineDiff),
  { placeholder: <PanelLoading label="Loading code…" /> },
);

export const FilePreviewPanel = lazyWithPreload<FilePreviewPanelProps>(
  () => import("../files/FilePreviewPanel").then((module) => module.default),
  {
    placeholder: ({ relativePath }) =>
      relativePath === null ? (
        <PanelLoading label="Loading files…" variant="list" />
      ) : (
        <PanelLoading label="Loading file…" variant="code" />
      ),
  },
);

/** Has the code viewer and its workers there before a click opens the changes. */
export function prepareDiffPanel() {
  DiffPanel.preload();
  preloadChunk(() =>
    import("../DiffWorkerPoolProvider").then((module) => module.warmDiffWorkerPool()),
  );
}

/** Fetches the panels people open all day, so the first opening is as quick as the next. */
export function usePreloadedPanels() {
  useEffect(() => {
    const timer = setTimeout(() => {
      for (const panel of [DiffPanel, InlineDiff, FilePreviewPanel, TerminalDrawer])
        whenIdle(panel.preload);
    }, PRELOAD_AFTER_MS);
    return () => clearTimeout(timer);
  }, []);
}
