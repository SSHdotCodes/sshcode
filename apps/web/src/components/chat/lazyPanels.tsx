import { useEffect } from "react";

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
  () => <PanelLoading label="Loading changes…" />,
);

export const InlineDiff = lazyWithPreload<InlineDiffProps>(
  () => import("./InlineDiff").then((module) => module.InlineDiff),
  () => <PanelLoading label="Loading code…" />,
);

export const FilePreviewPanel = lazyWithPreload<FilePreviewPanelProps>(
  () => import("../files/FilePreviewPanel").then((module) => module.default),
  ({ relativePath }) =>
    relativePath === null ? (
      <PanelLoading label="Loading files…" variant="list" />
    ) : (
      <PanelLoading label="Loading file…" variant="code" />
    ),
);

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
