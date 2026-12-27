import type { FileTree as FileTreeModel, GitStatusEntry } from "@pierre/trees";
import { FileTree, useFileTree, useFileTreeSearch, useFileTreeSelector } from "@pierre/trees/react";
import { XIcon } from "lucide-react";
import { Check, ChevronsDownUp, ChevronsUpDown, Copy } from "lucide";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { useResolvedTheme } from "~/hooks/useTheme";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { toastManager } from "../ui/toast";
import { closedDiffFolders } from "~/lib/diffFolders";
import { cn } from "~/lib/utils";
import { T3_PIERRE_ICONS } from "~/pierre-icons";
import { PIERRE_TREE_UNSAFE_CSS, pierreTreeStyle } from "~/pierre-tree-theme";

import { FileSearchField } from "../files/FileSearchField";
import { areAllDirectoriesExpanded, setAllDirectoriesExpanded } from "../files/fileTreeExpansion";
import { Button } from "../ui/button";
import { MorphIcon } from "~/components/MorphIcon";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  buildDiffFileTreeUpdates,
  compareDiffFileTreeEntries,
  collectDirectoryPaths,
  diffFileTreePositions,
  type DiffFileTreeEntry,
} from "./diffFileTree.logic";

export type { DiffFileTreeEntry } from "./diffFileTree.logic";

/** Requests the tree was opened for. Only a new one opens folders the reader closed. */
const revealedRequests = new WeakSet<object>();

// The status letter already marks each change. Keep filenames at normal contrast.
const changesTreeCSS = `${PIERRE_TREE_UNSAFE_CSS}
  button[data-item-git-status] > [data-item-section="content"] { color: inherit; }
`;

/** Use the entire diff, including folded folders and files whose patches are still loading. */
function selectedFiles(paths: readonly string[], selection: readonly string[]) {
  if (!selection.length) return [];
  const selected = new Set(selection);
  return paths.filter((path) => {
    if (selected.has(path)) return true;
    for (let i = path.indexOf("/"); i !== -1; i = path.indexOf("/", i + 1)) {
      if (selected.has(path.slice(0, i + 1))) return true;
    }
    return false;
  });
}

interface ShownFolders {
  // A late unmount can update its own set but cannot put a deleted chat back into the map.
  readonly closed: Set<string>;
  readonly filtered: boolean;
  readonly key: string;
  readonly paths: ReadonlyArray<string>;
  readonly directoryPaths: ReadonlyArray<string>;
}

/** Folders that are not in the tree right now stay as they were left. */
function samePathList(left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean {
  return left.length === right.length && left.every((path, index) => path === right[index]);
}

function rememberFolders(model: FileTreeModel, shown: ShownFolders): void {
  // Search temporarily opens matching folders and closes the others.
  if (shown.filtered || model.isSearchOpen()) return;
  const { closed } = shown;
  for (const path of shown.directoryPaths) {
    const directory = model.getItem(path);
    if (directory === null || !("isExpanded" in directory)) continue;
    if (directory.isExpanded()) closed.delete(path);
    else closed.add(path);
  }
}

interface DiffFileTreeProps {
  readonly entries: ReadonlyArray<DiffFileTreeEntry>;
  /** Whose folders these are. A tree shown again under the same key has the same ones closed. */
  readonly foldersKey: string;
  /** Called with the file's path when the reader picks a file row. */
  readonly onSelectFile: (path: string) => void;
  /**
   * The file the diff is currently showing, kept selected in the tree. Another `revealRequest`
   * object scrolls the tree to the same path again.
   */
  readonly selectedPath?: string | null;
  readonly revealRequest?: object;
  readonly ariaLabel: string;
  readonly searchable?: boolean;
  /** Right-aligned content in the header row, after the file count. */
  readonly headerAccessory?: ReactNode;
  /** Rendered under the tree, for a host that still has files to fetch. */
  readonly footer?: ReactNode;
  readonly className?: string;
}

/**
 * A directory tree of the files in a diff. Every directory starts open: a diff is a short list
 * compared to a workspace, and the reader came for the files, not the folders.
 */
export function DiffFileTree({
  entries,
  foldersKey,
  onSelectFile,
  selectedPath = null,
  revealRequest,
  ariaLabel,
  searchable = false,
  headerAccessory,
  footer,
  className,
}: DiffFileTreeProps) {
  const resolvedTheme = useResolvedTheme();
  const paths = useMemo(() => entries.map((entry) => entry.path), [entries]);
  const directoryPaths = useMemo(() => collectDirectoryPaths(paths), [paths]);
  const positions = useMemo(() => diffFileTreePositions(paths), [paths]);
  const [ordering] = useState(() => {
    let currentPositions: ReadonlyMap<string, number> = new Map();
    return {
      sort: compareDiffFileTreeEntries(() => currentPositions),
      update: (nextPositions: ReadonlyMap<string, number>) => {
        currentPositions = nextPositions;
      },
    };
  });
  const gitStatus = useMemo<ReadonlyArray<GitStatusEntry>>(
    () => entries.map((entry) => ({ path: entry.path, status: entry.status })),
    [entries],
  );
  const filePathsRef = useRef<ReadonlySet<string>>(new Set(paths));
  const onSelectFileRef = useRef(onSelectFile);
  // Selection driven by `selectedPath` below is an echo of a file already on screen, not a
  // request to scroll to it again.
  const syncingSelectionRef = useRef(false);
  const handledRevealRef = useRef<{ path: string; request: object | undefined } | null>(null);
  const shownRef = useRef<ShownFolders | null>(null);

  useEffect(() => {
    filePathsRef.current = new Set(paths);
    onSelectFileRef.current = onSelectFile;
  }, [onSelectFile, paths]);

  const [query, setQuery] = useState("");
  // Pierre only searches current paths. Supply a filtered tree when the former
  // name adds a match, keeping one row per file and the current path for actions.
  const renamedMatches = useMemo(() => {
    const term = query.trim().replaceAll("\\", "/").toLowerCase();
    if (
      !term ||
      !entries.some(
        ({ path, previousPath }) =>
          previousPath?.toLowerCase().includes(term) && !path.toLowerCase().includes(term),
      )
    )
      return null;
    return entries
      .filter(
        ({ path, previousPath }) =>
          path.toLowerCase().includes(term) || previousPath?.toLowerCase().includes(term),
      )
      .map(({ path }) => path);
  }, [entries, query]);
  const { model } = useFileTree({
    density: "compact",
    flattenEmptyDirectories: true,
    initialExpansion: "open",
    icons: T3_PIERRE_ICONS,
    onSelectionChange: (selectedPaths) => {
      if (syncingSelectionRef.current) return;
      const path = selectedPaths.at(-1)?.replace(/\/$/, "");
      if (path && filePathsRef.current.has(path)) onSelectFileRef.current(path);
    },
    paths: [],
    search: false,
    sort: ordering.sort,
    unsafeCSS: searchable ? changesTreeCSS : PIERRE_TREE_UNSAFE_CSS,
  });
  const search = useFileTreeSearch(model);
  const clearSearch = useStableCallback(() => {
    setQuery("");
    model.closeSearch();
  });
  const matches =
    renamedMatches ??
    (search.isOpen ? search.matchingPaths.filter((path) => !path.endsWith("/")) : []);
  const noMatches = query !== "" && matches.length === 0;
  const matchingPaths = matches.length > 0 ? selectedFiles(paths, matches) : [];
  const allDirectoriesExpanded = useFileTreeSelector(model, (currentModel) =>
    areAllDirectoriesExpanded(currentModel, directoryPaths),
  );
  const [selection, setSelection] = useState<readonly string[] | null>(null);
  const selectedPaths = useMemo(() => selectedFiles(paths, selection ?? []), [paths, selection]);
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: "file paths",
    onError: (error) =>
      toastManager.add({
        type: "error",
        title: "Could not copy paths",
        description: error.message,
      }),
  });

  useLayoutEffect(() => {
    ordering.update(positions);
    const shown = shownRef.current;
    const sameTree = shown?.key === foldersKey;
    const listed = renamedMatches ?? paths;
    const samePaths = sameTree && samePathList(shown.paths, listed);
    const focused = model.getFocusedPath();
    if (!sameTree || !samePaths) {
      if (shown) rememberFolders(model, shown);
      const closed = sameTree ? shown.closed : closedDiffFolders(foldersKey);
      shownRef.current = {
        key: foldersKey,
        paths: listed,
        directoryPaths,
        closed,
        filtered: !!renamedMatches,
      };
      // Restart search after a refresh so clearing it restores the new folders too.
      model.closeSearch();
      if (
        sameTree &&
        !shown.filtered &&
        !renamedMatches &&
        shown.paths.every((path, index) => paths[index] === path)
      ) {
        // PR slices only append files, so keep the existing tree and its open folders.
        const updates = buildDiffFileTreeUpdates(shown.paths, paths);
        if (updates.length > 0) model.batch(updates);
      } else {
        model.resetPaths(listed);
      }
      if (!renamedMatches) {
        for (const path of closed) {
          const directory = model.getItem(path);
          if (directory !== null && "collapse" in directory) directory.collapse();
        }
      }
      model.setGitStatus(gitStatus);
      if (shown && !sameTree) return clearSearch();
    } else {
      if (shown.filtered !== !!renamedMatches) {
        shownRef.current = { ...shown, filtered: !!renamedMatches };
      }
      model.setGitStatus(gitStatus);
    }
    if (renamedMatches) {
      model.focusPath(focused && renamedMatches.includes(focused) ? focused : renamedMatches[0]!);
    } else if (query) {
      // Pierre closes its search on row activation. Keep the filter until cleared,
      // and the row just chosen marked across both clicks and diff refreshes.
      const restarting = !search.isOpen || !samePaths;
      model.setSearch(query);
      if (
        restarting &&
        focused &&
        !focused.endsWith("/") &&
        model.getSearchMatchingPaths().includes(focused)
      ) {
        model.focusPath(focused);
      }
    }
  }, [
    clearSearch,
    directoryPaths,
    foldersKey,
    gitStatus,
    model,
    ordering,
    paths,
    positions,
    query,
    renamedMatches,
    search.isOpen,
  ]);

  useEffect(
    () => () => {
      if (shownRef.current) rememberFolders(model, shownRef.current);
    },
    [model],
  );

  useEffect(() => {
    if (selectedPath === null) {
      handledRevealRef.current = null;
      return;
    }
    // A path list that changes under an already-revealed file (a refresh, a later slice) must
    // not pull the tree back to it over whatever the reader has picked since.
    const handled = handledRevealRef.current;
    if (renamedMatches && paths.includes(selectedPath) && !renamedMatches.includes(selectedPath)) {
      if (handled?.path !== selectedPath || handled.request !== revealRequest) clearSearch();
      return;
    }
    const item = model.getItem(selectedPath);
    if (item === null || item.isDirectory()) {
      // A file that left the diff has to be revealed again when it comes back.
      handledRevealRef.current = null;
      return;
    }
    if (handled?.path === selectedPath && handled.request === revealRequest) return;
    handledRevealRef.current = { path: selectedPath, request: revealRequest };
    if (model.isSearchOpen() && !model.getSearchMatchingPaths().includes(selectedPath)) {
      clearSearch();
    }
    const wasRevealed = revealRequest !== undefined && revealedRequests.has(revealRequest);
    if (revealRequest !== undefined) revealedRequests.add(revealRequest);
    syncingSelectionRef.current = true;
    for (const path of model.getSelectedPaths()) {
      if (path !== selectedPath) model.getItem(path)?.deselect();
    }
    let ancestor = "";
    let isInClosedFolder = false;
    for (const segment of selectedPath.split("/").slice(0, -1)) {
      ancestor += `${segment}/`;
      const directory = model.getItem(ancestor);
      if (directory === null || !("expand" in directory)) continue;
      if (!wasRevealed) directory.expand();
      else if (!directory.isExpanded()) isInClosedFolder = true;
    }
    item.select();
    if (!isInClosedFolder) model.scrollToPath(selectedPath, { offset: "nearest" });
    queueMicrotask(() => {
      syncingSelectionRef.current = false;
    });
    // `paths` is a dependency so a file that arrives after it was asked for is still revealed.
  }, [clearSearch, model, paths, renamedMatches, revealRequest, selectedPath]);

  return (
    <div className={cn("flex min-h-0 flex-1 flex-col bg-background", className)}>
      <div
        className="flex h-10 min-h-10 shrink-0 items-center gap-1 border-b border-border/60 bg-background px-2 text-xs text-muted-foreground in-data-[preview-panel-mode=inline]:mb-3 in-data-[preview-panel-mode=inline]:h-7 in-data-[preview-panel-mode=inline]:min-h-7 in-data-[preview-panel-mode=inline]:border-b-transparent"
        data-surface-subheader
      >
        {searchable ? (
          <FileSearchField
            name="changes-files-search"
            ariaLabel="Search changed files"
            value={query}
            onValueChange={(value) => {
              if (!value.trim()) {
                clearSearch();
                return;
              }
              setQuery(value);
              if (!model.isSearchOpen() && shownRef.current) {
                rememberFolders(model, shownRef.current);
              }
            }}
            onStep={(direction) => {
              // Pierre also matches folders. Enter can only open a file.
              const current = matches.indexOf(model.getFocusedPath() ?? "");
              const next =
                matches[
                  current < 0 ? (direction > 0 ? 0 : matches.length - 1) : current + direction
                ];
              if (next) model.focusPath(next);
            }}
            onOpen={() => {
              const path = model.getFocusedPath();
              if (path && matches.includes(path)) onSelectFile(path);
            }}
            onClose={clearSearch}
          />
        ) : (
          <span className="px-1 font-medium text-foreground">Files</span>
        )}
        <span className="ml-auto tabular-nums">
          {query ? `${matches.length} of ${entries.length}` : entries.length}
        </span>
        {headerAccessory}
        <Menu onOpenChange={(open) => setSelection(open ? model.getSelectedPaths() : null)}>
          <MenuTrigger
            render={<Button size="icon-xs" variant="ghost" />}
            aria-label="Copy paths"
            title={isCopied ? "Copied" : "Copy paths relative to the repository"}
            disabled={!paths.length}
          >
            <MorphIcon className="size-3.5" icon={isCopied ? Check : Copy} />
          </MenuTrigger>
          <MenuPopup align="end">
            {query ? (
              <MenuItem
                disabled={noMatches}
                onClick={() => copyToClipboard(matchingPaths.join("\n"), undefined)}
              >
                Copy matching paths ({matchingPaths.length})
              </MenuItem>
            ) : null}
            <MenuItem onClick={() => copyToClipboard(paths.join("\n"), undefined)}>
              Copy {footer ? "listed" : "all"} paths ({paths.length})
            </MenuItem>
            <MenuItem
              disabled={!selectedPaths.length}
              onClick={() => copyToClipboard(selectedPaths.join("\n"), undefined)}
            >
              Copy selected paths ({selectedPaths.length})
            </MenuItem>
          </MenuPopup>
        </Menu>
        {query ? (
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label="Clear file search"
            onClick={clearSearch}
          >
            <XIcon className="size-3.5" />
          </Button>
        ) : directoryPaths.length > 0 ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label={
                    allDirectoriesExpanded ? "Collapse all folders" : "Expand all folders"
                  }
                  onClick={() =>
                    setAllDirectoriesExpanded(model, directoryPaths, !allDirectoriesExpanded)
                  }
                />
              }
            >
              <MorphIcon
                className="size-3.5"
                icon={allDirectoriesExpanded ? ChevronsDownUp : ChevronsUpDown}
              />
            </TooltipTrigger>
            <TooltipPopup>
              {allDirectoriesExpanded ? "Collapse all folders" : "Expand all folders"}
            </TooltipPopup>
          </Tooltip>
        ) : null}
      </div>
      {noMatches && (
        <p role="status" className="p-4 text-center text-xs text-muted-foreground">
          No matching files
        </p>
      )}
      <FileTree
        model={model}
        aria-label={ariaLabel}
        onKeyDownCapture={(event) => {
          if (event.key === "Escape" && query) {
            event.stopPropagation();
            event.preventDefault();
            clearSearch();
            return;
          }
          if (
            event.defaultPrevented ||
            !(event.metaKey || event.ctrlKey) ||
            event.shiftKey ||
            event.altKey ||
            event.key.toLowerCase() !== "c"
          )
            return;
          const selected = selectedFiles(paths, model.getSelectedPaths());
          if (!selected.length) return;
          event.preventDefault();
          event.stopPropagation();
          copyToClipboard(selected.join("\n"), undefined);
        }}
        onClickCapture={(event) => {
          if (
            event.defaultPrevented ||
            event.button !== 0 ||
            event.ctrlKey ||
            event.metaKey ||
            event.shiftKey ||
            event.altKey
          ) {
            return;
          }
          // Pierre does not emit a selection change for its sole selected row.
          // Read selection before the row handles the click so new selections reveal only once.
          const selected = model.getSelectedPaths();
          const path = selected.length === 1 ? selected[0] : undefined;
          if (!path || !filePathsRef.current.has(path)) return;
          const clickedSelectedRow = event.nativeEvent
            .composedPath()
            .some(
              (node) => node instanceof HTMLElement && node.getAttribute("data-item-path") === path,
            );
          if (clickedSelectedRow) onSelectFileRef.current(path);
        }}
        className={cn("min-h-0 flex-1 overflow-hidden", noMatches && "hidden!")}
        style={pierreTreeStyle(resolvedTheme)}
      />
      {footer}
    </div>
  );
}
