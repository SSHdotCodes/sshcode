import { VirtualizedFile, type File as FileInstance, type PostRenderPhase } from "@pierre/diffs";
import { useCallback, useState } from "react";

import { resolveCenteredFileLineScrollTop } from "./fileLineReveal";
import { FILE_LINK_REVEAL_ATTRIBUTE } from "./fileSurfaceChrome";

// Shared by the read-only and annotated surfaces, so it is generic over annotation metadata.
export type FilePostRender = <LAnnotation>(
  fileContainer: HTMLElement,
  instance: FileInstance<LAnnotation, undefined>,
  phase: PostRenderPhase,
) => void;

function clampFileLine(contents: string, requestedLine: number): number {
  let lineCount = 1;
  for (let index = 0; index < contents.length; index += 1) {
    const character = contents.charCodeAt(index);
    if (character === 10) {
      lineCount += 1;
    } else if (character === 13) {
      lineCount += 1;
      if (contents.charCodeAt(index + 1) === 10) index += 1;
    }
  }
  return Math.min(Math.max(1, requestedLine), lineCount);
}

function updateFileLinkReveal(fileContainer: HTMLElement, line: number | null): void {
  const root = fileContainer.shadowRoot ?? fileContainer;
  for (const element of root.querySelectorAll<HTMLElement>(`[${FILE_LINK_REVEAL_ATTRIBUTE}]`)) {
    element.removeAttribute(FILE_LINK_REVEAL_ATTRIBUTE);
  }
  if (line === null) return;

  root
    .querySelector<HTMLElement>(`[data-line="${line}"]`)
    ?.setAttribute(FILE_LINK_REVEAL_ATTRIBUTE, "");
  root
    .querySelector<HTMLElement>(`[data-column-number="${line}"]`)
    ?.setAttribute(FILE_LINK_REVEAL_ATTRIBUTE, "");
}

/**
 * Frames to keep retrying while the file contents or line metrics are not
 * available yet (fresh mounts hydrate asynchronously).
 */
const REVEAL_MAX_ATTEMPTS = 30;
/**
 * After scrolling to the target, hold it for a short window so late
 * programmatic scroll resets (editable-editor focus and state restoration)
 * cannot silently snap the file back to the top. Real user input cancels the
 * guard immediately.
 */
const REVEAL_GUARD_FRAMES = 20;
const REVEAL_GUARD_TOLERANCE_PX = 2;

/** The line each file was last left at, and the reveal it had answered by then. Session-only. */
const readPlaces = new Map<
  string,
  {
    readonly line: number;
    /** How far the line reached above the top of the view. */
    readonly above: number;
    readonly requestId: number | null;
  }
>();

/** The first line in view. Rows are drawn for some way beyond it, so it is among them. */
function firstLineInView(fileContainer: HTMLElement, scrollContainer: HTMLElement) {
  const viewTop = scrollContainer.getBoundingClientRect().top;
  const root = fileContainer.shadowRoot ?? fileContainer;
  for (const row of root.querySelectorAll<HTMLElement>("[data-line]")) {
    const { top, bottom } = row.getBoundingClientRect();
    if (bottom > viewTop) return { line: Number(row.dataset.line), above: viewTop - top };
  }
  return null;
}

interface FileRevealState {
  /** The view the file is mounted in. */
  scrollContainer: HTMLElement | null;
  frameId: number | null;
  cancelGuard: (() => void) | null;
  handledRequestId: number | null;
  latestRequestId: number | null;
}

/** Scrolls an open file to the line that was asked for, and otherwise to where it was last read. */
export function useFileLineReveal(
  relativePath: string | null,
  placeKey: string,
  revealLine: number | null,
  revealRequestId: number,
): FilePostRender {
  const [revealStatesByPath] = useState(() => new Map<string, FileRevealState>());

  return useCallback<FilePostRender>(
    (fileContainer, instance, phase) => {
      if (relativePath === null) return;

      const existingState = revealStatesByPath.get(relativePath);
      const state: FileRevealState = existingState ?? {
        scrollContainer: null,
        frameId: null,
        cancelGuard: null,
        handledRequestId: null,
        latestRequestId: null,
      };
      if (!existingState) revealStatesByPath.set(relativePath, state);

      const cancelPendingReveal = () => {
        if (state.frameId !== null) {
          cancelAnimationFrame(state.frameId);
          state.frameId = null;
        }
        state.cancelGuard?.();
      };

      if (phase === "unmount") {
        // One that never got to its line has no place yet.
        const place =
          state.frameId === null && state.scrollContainer?.isConnected
            ? firstLineInView(fileContainer, state.scrollContainer)
            : null;
        if (place) readPlaces.set(placeKey, { ...place, requestId: state.latestRequestId });
        cancelPendingReveal();
        state.scrollContainer = null;
        return;
      }

      const contents = instance.file?.contents;
      const targetLine =
        revealLine === null || contents === undefined ? null : clampFileLine(contents, revealLine);
      updateFileLinkReveal(fileContainer, targetLine);

      if (!(instance instanceof VirtualizedFile)) return;

      if (state.latestRequestId !== revealRequestId) {
        cancelPendingReveal();
        state.latestRequestId = revealRequestId;
        state.handledRequestId = null;
      }

      const scrollContainer = fileContainer.closest<HTMLElement>(".file-preview-virtualizer");
      if (revealLine === null) fileContainer.style.minHeight = "";
      if (!scrollContainer) return;

      let target: { readonly line: number; readonly above: number | null } | null =
        revealLine === null ? null : { line: revealLine, above: null };
      if (state.scrollContainer !== scrollContainer) {
        state.scrollContainer = scrollContainer;
        state.handledRequestId = null;
        const place = readPlaces.get(placeKey);
        // A line that was not asked for before wins over the place.
        if (place && (revealLine === null || place.requestId === revealRequestId)) target = place;
      }
      if (revealLine !== null) {
        fileContainer.style.minHeight = `${Math.ceil(
          Math.max(instance.height, scrollContainer.clientHeight),
        )}px`;
      }
      if (target === null || state.handledRequestId === revealRequestId || state.frameId !== null) {
        return;
      }
      const { line: requestedLine, above } = target;

      /** Puts the line in the middle, or as far `above` the top of the view as it was. */
      const resolveScrollTarget = (line: number, above: number | null): number | null => {
        const linePosition = instance.getLinePosition(line);
        if (!linePosition) return null;

        const scrollContainerRect = scrollContainer.getBoundingClientRect();
        const fileTop =
          scrollContainer.scrollTop +
          fileContainer.getBoundingClientRect().top -
          scrollContainerRect.top;
        const root = fileContainer.shadowRoot ?? fileContainer;
        const renderedLineElement = root.querySelector<HTMLElement>(`[data-line="${line}"]`);
        const renderedLineRect = renderedLineElement?.getBoundingClientRect();
        const isRendered = renderedLineRect !== undefined && renderedLineRect.height > 0;
        if (above !== null) {
          const lineTop = isRendered
            ? scrollContainer.scrollTop + renderedLineRect.top - scrollContainerRect.top
            : fileTop + linePosition.top;
          return Math.min(
            lineTop + above,
            Math.max(0, scrollContainer.scrollHeight - scrollContainer.clientHeight),
          );
        }

        return resolveCenteredFileLineScrollTop({
          scrollTop: scrollContainer.scrollTop,
          scrollHeight: scrollContainer.scrollHeight,
          viewportTop: scrollContainerRect.top,
          viewportHeight: scrollContainer.clientHeight,
          fileTop,
          estimatedLine: linePosition,
          ...(isRendered
            ? {
                renderedLine: {
                  top: renderedLineRect.top,
                  height: renderedLineRect.height,
                },
              }
            : {}),
        });
      };

      const guardScrollTarget = (line: number) => {
        let framesLeft = REVEAL_GUARD_FRAMES;
        let guardFrameId: number | null = null;
        const cancelGuard = () => {
          if (guardFrameId !== null) {
            cancelAnimationFrame(guardFrameId);
            guardFrameId = null;
          }
          scrollContainer.removeEventListener("wheel", cancelGuard);
          scrollContainer.removeEventListener("touchstart", cancelGuard);
          scrollContainer.removeEventListener("pointerdown", cancelGuard, true);
          window.removeEventListener("keydown", cancelGuard, true);
          if (state.cancelGuard === cancelGuard) state.cancelGuard = null;
        };
        scrollContainer.addEventListener("wheel", cancelGuard, { passive: true });
        scrollContainer.addEventListener("touchstart", cancelGuard, { passive: true });
        // Pierre stops gutter pointer events from bubbling. Listen in capture
        // so starting a comment cancels the reveal guard before the row expands.
        scrollContainer.addEventListener("pointerdown", cancelGuard, {
          passive: true,
          capture: true,
        });
        window.addEventListener("keydown", cancelGuard, true);
        const holdTarget = () => {
          guardFrameId = null;
          framesLeft -= 1;
          if (framesLeft <= 0 || !scrollContainer.isConnected) {
            cancelGuard();
            return;
          }
          const targetTop = resolveScrollTarget(line, above);
          if (
            targetTop !== null &&
            Math.abs(scrollContainer.scrollTop - targetTop) > REVEAL_GUARD_TOLERANCE_PX
          ) {
            scrollContainer.scrollTop = targetTop;
          }
          guardFrameId = requestAnimationFrame(holdTarget);
        };
        guardFrameId = requestAnimationFrame(holdTarget);
        state.cancelGuard = cancelGuard;
      };

      const scheduleReveal = (attempt: number) => {
        state.frameId = requestAnimationFrame(() => {
          state.frameId = null;
          if (state.latestRequestId !== revealRequestId || !fileContainer.isConnected) {
            return;
          }

          // Contents and line metrics can lag the first post-render on fresh
          // mounts; clamping against missing contents would scroll to line 1
          // and wrongly mark the request handled.
          const currentContents = instance.file?.contents;
          const line =
            currentContents === undefined ? null : clampFileLine(currentContents, requestedLine);
          const targetTop = line === null ? null : resolveScrollTarget(line, above);
          if (currentContents === undefined || line === null || targetTop === null) {
            if (attempt < REVEAL_MAX_ATTEMPTS) scheduleReveal(attempt + 1);
            return;
          }
          updateFileLinkReveal(
            fileContainer,
            revealLine === null ? null : clampFileLine(currentContents, revealLine),
          );

          scrollContainer.scrollTop = targetTop;
          state.handledRequestId = revealRequestId;
          guardScrollTarget(line);
        });
      };

      scheduleReveal(0);
    },
    [revealStatesByPath, relativePath, placeKey, revealLine, revealRequestId],
  );
}
