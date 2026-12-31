import type { FileDiffContentsLoader } from "@pierre/diffs";
import { usePrivacyLabel, usePrivacyMode } from "~/hooks/usePrivacyMode";
/* oxlint-disable eslint/no-restricted-imports -- This is the single styled adapter around Pierre's raw viewer. */
import {
  CodeView,
  type CodeViewHandle,
  type CodeViewProps,
  type ControlledCodeViewProps,
  type UncontrolledCodeViewProps,
} from "@pierre/diffs/react";
/* oxlint-enable eslint/no-restricted-imports */
import { useCallback, type Ref } from "react";

import { DIFF_SURFACE_THEME_UNSAFE_CSS } from "~/lib/diffRendering";
import { DiffWorkerPoolProvider } from "../DiffWorkerPoolProvider";
import { useNotebookDiffs } from "./NotebookDiff";
import { keepDiffSelection } from "./diffTextSelection";

export const HIDE_DIFF_NAMES_CSS =
  "\n[data-diffs-header] :is([data-title], [data-prev-name], [data-rename-icon]) {display:none!important}";

/** The app's diff stylesheet, shared by single-file renderers so their separators match. */
export const DIFF_VIEW_UNSAFE_CSS = `${DIFF_SURFACE_THEME_UNSAFE_CSS}
/* A 1fr track's automatic minimum grows with the currently mounted lines. In split
   wrap mode that shifts width between columns, rewraps rows and makes the virtualizer
   repeatedly correct the scroll position. Keep both code columns at the same width. */
[data-diff-type="split"][data-overflow="wrap"] {
  --diffs-code-grid: var(--diffs-grid-number-column-width) minmax(0, 1fr);
}

/* In split wrap mode, the deletions gutter owns the full-width hunk separator label.
   Raise it above the additions gutter (z-index: 3) so the right line-number column
   does not paint over the middle of the separator text. */
[data-diff-type="split"][data-overflow="wrap"] [data-deletions] [data-gutter] {
  z-index: 4;
}

:is(
  [data-line],
  [data-line-annotation],
  [data-merge-conflict],
  [data-merge-conflict-actions],
  [data-no-newline]
)[data-selected-line] {
  --diffs-line-bg: light-dark(
    color-mix(
      in lab,
      var(--code-background) 88%,
      color-mix(in srgb, var(--code-background) 50%, var(--diffs-modified-base))
    ),
    color-mix(
      in lab,
      var(--code-background) 80%,
      color-mix(in srgb, var(--code-background) 70%, var(--diffs-modified-base))
    )
  ) !important;
}

:is([data-gutter-buffer], [data-column-number])[data-selected-line] {
  --diffs-line-bg: light-dark(
    color-mix(
      in lab,
      var(--code-background) 91%,
      color-mix(in srgb, var(--code-background) 35%, var(--diffs-modified-base))
    ),
    color-mix(
      in lab,
      var(--code-background) 85%,
      color-mix(in srgb, var(--code-background) 60%, var(--diffs-modified-base))
    )
  ) !important;
}

[data-indicators="bars"]
  :is([data-column-number], [data-gutter-buffer="annotation"])[data-selected-line] {
  position: relative;
}

[data-indicators="bars"]
  :is([data-column-number], [data-gutter-buffer="annotation"])[data-selected-line]::before {
  position: absolute !important;
  inset-block: 0 !important;
  inset-inline-start: 0 !important;
  display: block !important;
  width: 4px !important;
  min-width: 4px !important;
  max-width: 4px !important;
  height: auto !important;
  padding: 0 !important;
  content: "" !important;
  background-color: var(--diffs-modified-base) !important;
  background-image: none !important;
}

[data-file-info] {
  background-color: var(--code-background) !important;
  border-block-color: transparent !important;
  color: var(--code-foreground) !important;
}

[data-diffs-header] {
  --diff-header-copy-opacity: 0;
  position: sticky !important;
  top: 0;
  z-index: 5;
  background-color: var(--code-background) !important;
  border-bottom-color: transparent !important;
  align-items: center !important;
  font-family: var(--font-sans) !important;
  font-size: 12px !important;
  line-height: 1 !important;
  min-height: 32px !important;
  padding-block: 6px !important;
  padding-inline: 8px 12px !important;
}

[data-diffs-header]:hover,
[data-diffs-header]:focus-within {
  --diff-header-copy-opacity: 1;
}

@media (pointer: coarse) {
  [data-diffs-header] {
    --diff-header-copy-opacity: 1;
  }
}

[data-diffs-header]:hover {
  /* A native scrollbar gutter cannot be painted by descendants. Use an inset edge cue instead
     of a full-width band that would look accidentally clipped at the gutter. */
  background-color: var(--code-background) !important;
  box-shadow: inset 3px 0 color-mix(in srgb, var(--code-foreground) 24%, transparent);
}

/* Hunk separators are the way to the unchanged lines between hunks. They keep the library's
   layout, with the expand button in its own cell, but sit one step off the code surface so they
   read as quiet controls; hover brings them forward. */
:is([data-separator="line-info"], [data-separator="line-info-basic"]) {
  /* Exact and margin-free: the virtualizer places rows from hunkSeparatorHeight below. */
  height: 24px !important;
  margin-block: 0 !important;
  --diffs-bg-separator: color-mix(in srgb, var(--code-background) 97%, var(--code-foreground));
}

:is([data-separator="line-info"], [data-separator="line-info-basic"]) [data-separator-content] {
  color: color-mix(in srgb, var(--code-foreground) 50%, var(--code-background)) !important;
  font-family: var(--font-sans) !important;
  font-size: 11px !important;
  text-decoration: none !important;
}

:is([data-separator="line-info"], [data-separator="line-info-basic"]) [data-expand-button] {
  color: color-mix(in srgb, var(--code-foreground) 50%, var(--code-background)) !important;
}

:is([data-separator="line-info"], [data-separator="line-info-basic"])[data-expand-index]
  :is([data-separator-content], [data-expand-button]):hover {
  color: var(--code-foreground) !important;
  background-color: color-mix(
    in srgb,
    var(--code-background) 92%,
    var(--code-foreground)
  ) !important;
}

[data-diffs-header] [data-header-content] {
  align-items: center !important;
  line-height: 1 !important;
}

/* Pierre clips file names with overflow: hidden for its start ellipsis. A 1em line box cuts off
   descenders. Only the clipped names get room: 16px plus the header's 12px of padding stays
   inside its 32px min-height, which diffHeaderHeight assumes. */
[data-diffs-header] :is([data-title], [data-prev-name]) {
  line-height: 16px !important;
}

[data-diffs-header] [data-metadata] {
  align-items: center !important;
  line-height: 1 !important;
  font-variant-numeric: tabular-nums;
}

/* Pierre puts deletions first; everywhere else in the app additions lead. */
[data-diffs-header] [data-additions-count] {
  order: -1;
}

[data-diffs-header] [data-additions-count],
[data-diffs-header] [data-deletions-count] {
  font-family: var(--font-mono) !important;
  font-size: 11px !important;
  font-variant-numeric: tabular-nums;
  line-height: 1 !important;
}

[data-diffs-header] [data-change-icon],
[data-diffs-header] [data-rename-icon] {
  display: block;
  flex-shrink: 0;
}

[data-title] {
  cursor: pointer;
  transition: color 120ms ease;
  font-family: var(--font-sans) !important;
}

[data-title]:hover {
  color: color-mix(in srgb, var(--code-foreground) 84%, var(--primary)) !important;
}

/* Expanding a file mounts its body all at once; easing it in matches the 200ms the app's
   collapsibles take. Appearance only — the viewer owns geometry, so height cannot animate.
   Departing content cuts, the same one-way rule the pull request chrome fold follows. */
[data-diff],
[data-file] {
  transition: opacity 200ms ease-out;
}

@starting-style {
  [data-diff],
  [data-file] {
    opacity: 0;
  }
}

@media (prefers-reduced-motion: reduce) {
  [data-diff],
  [data-file] {
    transition: none;
  }
}
`;

export type StyledDiffCodeViewOptions<LAnnotation> = Omit<
  NonNullable<CodeViewProps<LAnnotation, undefined>["options"]>,
  "unsafeCSS" | "itemMetrics" | "layout"
> & { loadNotebook?: FileDiffContentsLoader };

type StyledDiffCodeViewProps<LAnnotation> = (
  | Omit<ControlledCodeViewProps<LAnnotation, undefined>, "options">
  | Omit<UncontrolledCodeViewProps<LAnnotation, undefined>, "options">
) & {
  readonly options?: StyledDiffCodeViewOptions<LAnnotation>;
  readonly viewerRef?: Ref<CodeViewHandle<LAnnotation, undefined>>;
  /**
   * Appended to the shared stylesheet inside the viewer's shadow root, for a surface that has
   * to restyle chrome the viewer owns — such as replacing its per-file line counts.
   */
  readonly unsafeCSSExtra?: string;
};

function attachViewer<LAnnotation>(
  handle: CodeViewHandle<LAnnotation, undefined>,
  viewerRef: Ref<CodeViewHandle<LAnnotation, undefined>> | undefined,
) {
  const viewer = handle.getInstance();
  const release = viewer && keepDiffSelection(viewer);
  const detach = typeof viewerRef === "function" ? viewerRef(handle) : undefined;
  if (viewerRef && typeof viewerRef === "object") viewerRef.current = handle;
  return () => {
    release?.();
    if (detach) detach();
    else if (typeof viewerRef === "function") viewerRef(null);
    else if (viewerRef) viewerRef.current = null;
  };
}

/** The shared web CodeView surface: app styling and virtualized geometry stay paired here. */
export function StyledDiffCodeView<LAnnotation = undefined>({
  options,
  viewerRef,
  className,
  unsafeCSSExtra,
  ...props
}: StyledDiffCodeViewProps<LAnnotation>) {
  const hidden = usePrivacyMode();
  const label = usePrivacyLabel();
  const { loadNotebook, ...viewerOptions } = options ?? {};
  const notebooks = useNotebookDiffs(
    props.items,
    loadNotebook ?? options?.loadDiffFiles,
    props.onSelectedLinesChange,
  );
  const ref = useCallback(
    (handle: CodeViewHandle<LAnnotation, undefined>) => attachViewer(handle, viewerRef),
    [viewerRef],
  );
  return (
    <DiffWorkerPoolProvider>
      <CodeView<LAnnotation>
        {...(props.items && notebooks.shown ? { ...props, items: notebooks.shown } : props)}
        renderHeaderFilenameSuffix={(item) => {
          const path = item.type === "diff" ? item.fileDiff.name : item.file.name;
          return (
            <>
              {hidden ? (
                <span data-title="" data-file-path={path} className="cursor-pointer">
                  {label("File", path, path)}
                </span>
              ) : null}
              {props.renderHeaderFilenameSuffix?.(item)}
              {notebooks.header(item)}
            </>
          );
        }}
        ref={ref}
        // The custom element itself is focusable for keyboard scrolling. Its native outline sits
        // outside the panel clipping boundary; actual controls inside retain their own indicators.
        className={
          className
            ? `diff-render-surface [--code-background:var(--background)] outline-none ${className}`
            : "diff-render-surface [--code-background:var(--background)] outline-none"
        }
        options={{
          ...viewerOptions,
          ...(notebooks.active &&
            options?.onGutterUtilityClick && {
              onGutterUtilityClick: (range, context) => {
                if (context.type === "file") return options.onGutterUtilityClick?.(range, context);
                if (notebooks.showingCells(context.item)) notebooks.toggle(context.item.id);
                else options.onGutterUtilityClick?.(range, context);
              },
            }),
          ...(notebooks.active &&
            options?.onLineSelectionEnd && {
              onLineSelectionEnd: (range, context) => {
                if (context.type === "file") return options.onLineSelectionEnd?.(range, context);
                if (!notebooks.showingCells(context.item))
                  options.onLineSelectionEnd?.(range, context);
              },
            }),
          // Keep the real patch and language for highlighting, comments and opening files.
          // The suffix is slotted light DOM, outside this shadow stylesheet.
          unsafeCSS:
            DIFF_VIEW_UNSAFE_CSS + (unsafeCSSExtra ?? "") + (hidden ? HIDE_DIFF_NAMES_CSS : ""),
          itemMetrics: {
            diffHeaderHeight: 32,
            hunkSeparatorHeight: 24,
            // Pierre uses its general file spacing as a fallback in expanded-file layout paths.
            // Keep it zero alongside the explicit paddingTop or expanding the first file can
            // reintroduce the library's default 8px gap above its header.
            spacing: 0,
            paddingTop: 0,
            // Unlike the gap above, the 8px under a file's last line is painted
            // unconditionally by Pierre's stylesheet (`--diffs-gap-fallback`), so the metric has
            // to count it: at zero every expanded file's virtual height ran 8px short of its
            // rendered height, and the end of the list sat past the reachable scroll range —
            // one clipped file row per expanded file above it.
            paddingBottom: 8,
          },
          layout: { paddingTop: 0, paddingBottom: 0, gap: 0 },
        }}
      />
    </DiffWorkerPoolProvider>
  );
}
