import { privateNameNow } from "~/hooks/usePrivacyMode";
import { cn } from "~/lib/utils";
import { PanelLoading } from "~/components/ui/panel-loading";
import { ListState } from "~/components/ui/list-state";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import type {
  FileTree as FileTreeModel,
  ContextMenuItem as TreeContextMenuItem,
  ContextMenuOpenContext as TreeContextMenuOpenContext,
} from "@pierre/trees";
import type { ContextMenuItem, EnvironmentId, ProjectEntry, ThreadId } from "@t3tools/contracts";
import { FileTree, useFileTreeSearch } from "@pierre/trees/react";
import { serializeComposerFileLink } from "@t3tools/shared/composerTrigger";
import { resolveWorkspaceFilePath } from "@t3tools/shared/path";
import { ChevronsDownUp, ChevronsUpDown } from "lucide";
import {
  type DragEvent as ReactDragEvent,
  type MouseEvent as ReactMouseEvent,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { Button } from "~/components/ui/button";
import { FileSearchField } from "./FileSearchField";
import { MorphIcon } from "~/components/MorphIcon";
import { toastManager } from "~/components/ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { useComposerHandleContext } from "~/composerHandleContext";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useFileTreeModel } from "~/hooks/useFileTreeModel";
import { useResolvedTheme } from "~/hooks/useTheme";
import { useWorkspaceMutationRefresh } from "~/hooks/useWorkspaceMutationRefresh";
import {
  useFileContextMenu,
  type WorkspaceDiffAction,
  type FileContextMenuAction,
} from "~/fileContextMenu";
import { readLocalApi } from "~/localApi";
import { T3_PIERRE_ICONS } from "~/pierre-icons";
import { PIERRE_TREE_UNSAFE_CSS, pierreTreeDropCss, pierreTreeStyle } from "~/pierre-tree-theme";

import { canCopyFile } from "~/lib/copyFile";
import { fileDragProps } from "~/lib/fileDrag";
import { isTreeFileDrag, rememberTreeDrag, splitDroppedItems } from "../chat/workspaceFileDrop";
import { copyFilesIntoProject, projectUploadLimit } from "./projectFileDrop";
import { EntryNameDialog, type EntryNameRequest } from "./EntryNameDialog";
import {
  canChangeEntries,
  changeEntry,
  deleteEntry,
  duplicateEntry,
  holdsFoldersOfChats,
  lastDeletedEntry,
  openNewFile,
  restoreEntry,
} from "./projectEntryChanges";
import { createFileTreeDragMentionController } from "./fileTreeDragMention";
import {
  areAllDirectoriesExpanded,
  coalesceReentrantCalls,
  createDirectoryExpansion,
  onlyChildren,
  readExpandedDirectories,
  writeExpandedDirectories,
} from "./fileTreeExpansion";
import { updateFileTreePaths } from "./fileTreePathReconciliation";
import { useDirectoryEntries } from "./useDirectoryEntries";
import { useProjectPathSearch } from "~/state/queries";

interface FileBrowserPanelProps {
  diffForFile?: WorkspaceDiffAction | undefined;
  environmentId: EnvironmentId;
  threadId: ThreadId;
  cwd: string;
  projectName: string;
  /** Entry currently open in the surface; revealed and selected in the tree. A directory is expanded. */
  selectedPath: string | null;
  /** Bumped when the same path should be revealed again (e.g. re-opened from search). */
  selectedPathRevealId: number;
  onOpenFile: (relativePath: string) => void;
  onRefreshSelectedFile?: () => void;
  workspaceMutationId: string | null;
}

function treeRow(event: MouseEvent) {
  return (
    event
      .composedPath()
      .find(
        (node): node is HTMLElement =>
          node instanceof HTMLElement && node.hasAttribute("data-item-path"),
      ) ?? null
  );
}

function treePath(entry: ProjectEntry): string {
  return entry.kind === "directory" ? `${entry.path}/` : entry.path;
}

function expandParents(model: FileTreeModel, path: string) {
  let parent = "";
  for (const segment of path.split("/").slice(0, -1)) {
    parent = parent ? `${parent}/${segment}` : segment;
    // Directory rows are registered with a trailing slash (see treePath).
    const item = model.getItem(`${parent}/`) ?? model.getItem(parent);
    if (item && "expand" in item) item.expand();
  }
}

function RefreshFilesButton(props: { isPending: boolean; onRefresh: () => void }) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="Refresh workspace files"
            onClick={props.onRefresh}
          />
        }
      >
        <RefreshIcon refreshing={props.isPending} />
      </TooltipTrigger>
      <TooltipPopup>{props.isPending ? "Refreshing…" : "Refresh files"}</TooltipPopup>
    </Tooltip>
  );
}

/**
 * What the tree is asked for. It compares names byte by byte, and with nothing alike it shows
 * every file. A Mac can store "é" or "회" in parts, while the keyboard or another computer uses
 * the whole letter. Try both spellings before falling back. One that fits no name at all
 * ("main go") becomes `best`, the first file the server found for it.
 */
function searchAsStored(query: string, paths: ReadonlyArray<string>, best?: string): string {
  const parts = query.normalize("NFD");
  const whole = query.normalize("NFC");
  if (parts === whole && best === undefined) return query;
  const fits = (text: string) => {
    const words = text.trim().replaceAll("\\", "/").toLowerCase();
    return paths.some((path) => path.toLowerCase().includes(words));
  };
  if (fits(query)) return query;
  if (parts !== query && fits(parts)) return parts;
  if (whole !== query && fits(whole)) return whole;
  return best ?? query;
}

/** Which file the list was last asked to show. */
type Reveal = { path: string; revealId: number };

/** The search in each folder's list, for when another tab took the list off the screen. */
const keptSearches = new Map<string, { query: string; reveal: Reveal | null }>();

// A symlink to its own parent lists itself as an only child without end.
const MAX_FOLDERS_OPENED_WITH_PARENT = 16;

export default function FileBrowserPanel({
  diffForFile,
  environmentId,
  threadId,
  cwd,
  projectName,
  selectedPath,
  selectedPathRevealId,
  onOpenFile,
  onRefreshSelectedFile,
  workspaceMutationId,
}: FileBrowserPanelProps) {
  const resolvedTheme = useResolvedTheme();
  const composerRef = useComposerHandleContext();
  const fileContextMenu = useFileContextMenu(environmentId);
  const expansionRoot = `${environmentId}:${cwd}`;
  const [keptSearch] = useState(() => keptSearches.get(expansionRoot));
  const [query, setQuery] = useState(keptSearch?.query ?? "");
  // The file shown beside the kept search was revealed before; a reveal would end the search.
  const keptRevealRef = useRef(keptSearch?.reveal ?? null);
  const [expandAll, setExpandAll] = useState(false);
  const pathSearch = useProjectPathSearch({ environmentId, cwd, query: query.slice(0, 256) }, 200);
  const treeModelRef = useRef<FileTreeModel | null>(null);
  const {
    entries: directoryEntries,
    load,
    refresh,
    revalidate,
    ready,
    error,
    isPending,
    loadingDirectories,
  } = useDirectoryEntries(environmentId, cwd, () => {
    const tree = treeModelRef.current;
    tree?.setComposition(tree.getComposition());
    if (query.trim() && !pathSearch.isPending) pathSearch.refresh();
  });
  // A recheck of the current query keeps the rows and selection until the new answer arrives.
  const searching = pathSearch.isPending && !pathSearch.isSuccess;
  // While typing, Pierre searches the same local listing. Only new results change its paths.
  const searchEntries = query.trim() && !searching ? pathSearch.entries : null;
  const entries = useMemo(() => {
    if (!searchEntries?.length) return directoryEntries;
    const result = new Map(directoryEntries.map((entry) => [entry.path, entry]));
    for (const entry of searchEntries) {
      if (!result.has(entry.path)) result.set(entry.path, entry);
      const segments = entry.path.split("/");
      for (let index = 1; index < segments.length; index++) {
        const path = segments.slice(0, index).join("/");
        if (!result.has(path)) result.set(path, { path, kind: "directory" });
      }
    }
    return [...result.values()];
  }, [directoryEntries, searchEntries]);
  const entryKinds = useMemo(
    () => new Map(entries.map((entry) => [entry.path, entry.kind] as const)),
    [entries],
  );
  const entryKindsRef = useRef<ReadonlyMap<string, ProjectEntry["kind"]>>(entryKinds);
  const treePaths = useMemo(() => entries.map(treePath), [entries]);
  const directoryPaths = useMemo(
    () => entries.filter((entry) => entry.kind === "directory").map(treePath),
    [entries],
  );
  const previousTreePathsRef = useRef<readonly string[] | null>(null);
  const syncingSelectionRef = useRef(false);
  const treeSelectionPathRef = useRef<string | null>(null);
  const handledRevealRef = useRef<Reveal | null>(null);

  // The tree renders rows in shadow DOM and its anchor rect is unreliable, so
  // capture the right-click position ourselves; contextmenu is a composed
  // event, so a capture-phase listener sees it with viewport coordinates.
  const contextMenuPointerRef = useRef<{ x: number; y: number; at: number } | null>(null);
  useEffect(() => {
    const capturePointer = (event: MouseEvent) => {
      contextMenuPointerRef.current = { x: event.clientX, y: event.clientY, at: event.timeStamp };
    };
    document.addEventListener("contextmenu", capturePointer, true);
    return () => document.removeEventListener("contextmenu", capturePointer, true);
  }, []);

  const [dropTarget, setDropTarget] = useState<{ folder: string; list: ShadowRoot | null } | null>(
    null,
  );
  // Marked by its path. The tree gives a row's element to another file when the list moves.
  useLayoutEffect(() => {
    if (!dropTarget?.list || !dropTarget.folder) return;
    const mark = document.createElement("style");
    mark.textContent = pierreTreeDropCss(dropTarget.folder);
    dropTarget.list.append(mark);
    return () => mark.remove();
  }, [dropTarget]);

  const canAddFiles = () =>
    projectUploadLimit(environmentId) > 0 && !holdsFoldersOfChats(environmentId, cwd);
  const addFiles = (folder: string, files: File[]) => {
    void copyFilesIntoProject({ environmentId, cwd, folder }, files).then((saved) => {
      if (saved.length && treeModelRef.current === model) handleRefresh();
    });
  };
  const handleFileDrag = (event: ReactDragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    event.stopPropagation();
    const over = treeRow(event.nativeEvent);
    const path = over?.dataset.itemPath ?? "";
    // A file stands for its folder. A long list leaves no empty space to drop on the project.
    const folder = path.slice(0, path.lastIndexOf("/") + 1);
    const root = over?.getRootNode();
    const list = root instanceof ShadowRoot ? root : null;
    const allowed = !isTreeFileDrag() && canAddFiles();
    event.dataTransfer.dropEffect = allowed ? "copy" : "none";
    if (event.type === "drop") {
      setDropTarget(null);
      if (!allowed) return;
      const { files, folders } = splitDroppedItems(event.dataTransfer);
      if (folders.length)
        toastManager.add({ type: "warning", title: "Open the folder and drop its files here" });
      // An agent's new file can move the rows under a resting pointer. The files go where the
      // panel says they go.
      if (files.length) addFiles(dropTarget?.folder ?? folder, files);
      return;
    }
    setDropTarget((before) =>
      !allowed
        ? null
        : before?.list === list && before.folder === folder
          ? before
          : { folder, list },
    );
  };

  const [nameRequest, setNameRequest] = useState<EntryNameRequest | null>(null);
  const place = { environmentId, cwd, threadId };
  /** The entry a change left behind. The list goes to it, also out of a search it does not match. */
  const [changedEntry, setChangedEntry] = useState<{ path: string } | null>(null);
  const shownChangeRef = useRef<{ path: string } | null>(null);
  const handleEntriesChanged = (path?: string) => {
    if (treeModelRef.current !== model) return;
    handleRefresh();
    if (path === undefined) return;
    void (async () => {
      // The folders above it can be as new as the entry itself.
      const segments = path.split("/");
      for (let index = 0; index < segments.length; index++)
        await load(segments.slice(0, index).join("/"), true);
      setQuery("");
      model.closeSearch();
      setChangedEntry({ path });
    })();
  };
  /** What the menu offers for the entry at `path`, or for the project itself. */
  const changeMenu = (entry: { path: string; kind: ProjectEntry["kind"] } | null) => {
    if (!canChangeEntries(environmentId, cwd)) return { items: [], deleted: undefined };
    // Another window may delete something while this menu is open. Undo only what it names.
    const deleted = lastDeletedEntry(place);
    const items: ContextMenuItem[] = [
      { id: "new-file", label: "New file…", separatorBefore: entry !== null },
      { id: "new-folder", label: "New folder…" },
      ...(entry
        ? [
            { id: "rename", label: "Rename or move…" },
            { id: "duplicate", label: "Duplicate" },
            { id: "delete", label: "Delete", destructive: true },
          ]
        : []),
      ...(deleted
        ? [
            {
              id: "undo-delete",
              label: `Undo delete of “${privateNameNow("File", deleted.path, deleted.path.slice(deleted.path.lastIndexOf("/") + 1))}”`,
            },
          ]
        : []),
    ];
    return { items, deleted };
  };
  const handleChangeMenuItem = (
    clicked: string,
    entry: { path: string; kind: ProjectEntry["kind"] } | null,
    deleted: ReturnType<typeof lastDeletedEntry>,
  ): boolean => {
    if (clicked === "new-file" || clicked === "new-folder") {
      const path = entry?.path ?? "";
      setNameRequest({
        kind: "create",
        entryKind: clicked === "new-file" ? "file" : "directory",
        folder: entry?.kind === "directory" ? `${path}/` : path.slice(0, path.lastIndexOf("/") + 1),
      });
    } else if (clicked === "undo-delete") {
      if (deleted) void restoreEntry(place, deleted, handleEntriesChanged);
    } else if (!entry) return false;
    else if (clicked === "rename")
      setNameRequest({ kind: "move", entryKind: entry.kind, path: entry.path });
    else if (clicked === "duplicate") void duplicateEntry(place, entry.path, handleEntriesChanged);
    else if (clicked === "delete") void deleteEntry(place, entry.path, handleEntriesChanged);
    else return false;
    return true;
  };
  /** Below the last row, the menu is about the project's own folder. */
  const showProjectMenu = async (event: ReactMouseEvent) => {
    if (treeRow(event.nativeEvent)) return;
    const { items, deleted } = changeMenu(null);
    if (items.length === 0) return;
    event.preventDefault();
    const clicked = await readLocalApi()?.contextMenu.show(items, {
      x: event.clientX,
      y: event.clientY,
    });
    if (clicked) handleChangeMenuItem(clicked, null, deleted);
  };

  /** Combines the file actions (open/reveal/open with) with the panel's own mention actions. */
  const showEntryContextMenu = async (
    item: TreeContextMenuItem,
    context: TreeContextMenuOpenContext,
  ) => {
    const api = readLocalApi();
    if (!api) {
      context.close();
      return;
    }
    const relativePath = item.path.replace(/\/$/, "");
    const mention = serializeComposerFileLink(relativePath);
    const pointer = contextMenuPointerRef.current;
    const pointerIsFresh = pointer !== null && performance.now() - pointer.at < 1000;
    const anchorRect = context.anchorElement.getBoundingClientRect();
    const position = pointerIsFresh
      ? { x: pointer.x, y: pointer.y }
      : { x: anchorRect.left, y: anchorRect.bottom };
    const fileTarget = {
      environmentId,
      threadId,
      isDirectory: item.kind === "directory",
      filePath: relativePath,
      workspaceRoot: cwd,
      openDiff: entryKinds.get(relativePath) === "file" ? diffForFile?.(relativePath) : undefined,
    };
    const fileMenuItems = fileContextMenu.buildItems(fileTarget);
    const entry = { path: relativePath, kind: item.kind };
    const changes = changeMenu(entry);
    try {
      const clicked = await api.contextMenu.show(
        [
          ...fileMenuItems,
          ...(item.kind === "directory" && canAddFiles()
            ? [{ id: "add-files", label: "Add files here…" }]
            : []),
          { id: "copy-mention", label: "Copy mention" },
          { id: "add-to-chat", label: "Add to chat" },
          ...changes.items,
        ],
        position,
      );
      if (clicked === null) return;
      // "Open with" submenu selections report the child id ("editor:<id>"),
      // which is not present in the top-level item list.
      const isFileMenuAction =
        fileMenuItems.some((entry) => entry.id === clicked) || clicked.startsWith("editor:");
      if (isFileMenuAction) {
        await fileContextMenu.activate(clicked as FileContextMenuAction, fileTarget);
        return;
      }
      if (handleChangeMenuItem(clicked, entry, changes.deleted)) return;
      if (clicked === "add-files") {
        const picker = document.createElement("input");
        picker.type = "file";
        picker.multiple = true;
        picker.addEventListener(
          "change",
          () => {
            if (picker.files?.length) addFiles(relativePath + "/", Array.from(picker.files));
          },
          { once: true },
        );
        picker.click();
        return;
      }
      if (clicked === "copy-mention") {
        try {
          await writeTextToClipboard(mention);
          toastManager.add({
            type: "success",
            title: "Mention copied",
            description: privateNameNow(
              item.kind === "file" ? "File" : "Folder",
              relativePath,
              relativePath,
            ),
          });
        } catch (error) {
          toastManager.add({
            type: "error",
            title: "Could not copy mention",
            description: error instanceof Error ? error.message : "An error occurred.",
          });
        }
        return;
      }
      if (clicked === "add-to-chat") {
        const composer = composerRef?.current;
        if (!composer) {
          toastManager.add({
            type: "error",
            title: "Could not add to chat",
            description: "Open a chat for this project and try again.",
          });
          return;
        }
        const inserted = composer.insertTextAtEnd(`${mention} `, { ensureLeadingBoundary: true });
        if (!inserted) {
          toastManager.add({
            type: "error",
            title: "Could not add to chat",
            description: "The chat isn't ready to accept input right now.",
          });
        }
      }
    } finally {
      context.close();
    }
  };
  const showEntryContextMenuRef = useRef(showEntryContextMenu);
  useEffect(() => {
    showEntryContextMenuRef.current = showEntryContextMenu;
  });

  // The tree reads decorations at render time; a folder still loading its
  // children shows a spinner in its row instead of a banner that shifts the tree.
  const loadingDirectoriesRef = useRef(loadingDirectories);
  const revalidateDirectory = useStableCallback(revalidate);
  const dragMention = useMemo(
    () =>
      createFileTreeDragMentionController({
        deselect: (path) => treeModelRef.current?.getItem(path)?.deselect(),
      }),
    [],
  );
  const model = useFileTreeModel({
    composition: {
      contextMenu: {
        triggerMode: "right-click",
        onOpen: (item, context) => {
          void showEntryContextMenuRef.current(item, context);
        },
      },
    },
    // Rows can leave the tree. Rearranging files inside it stays off.
    dragAndDrop: { canDrop: () => false },
    density: "compact",
    fileTreeSearchMode: "hide-non-matches",
    flattenEmptyDirectories: true,
    initialExpansion: "closed",
    icons: T3_PIERRE_ICONS,
    onSelectionChange: (selectedPaths) => {
      // The drag controller's selection cache must track every change,
      // including reveal-driven ones, or drags act on a stale selection.
      dragMention.handleSelectionChange(selectedPaths);
      // Selection changes driven by the reveal sync below are echoes of an
      // already-open file, not a request to open it again.
      if (syncingSelectionRef.current) return;
      // Starting a drag selects the dragged row; that selection is a side
      // effect of the gesture, not a request to open the file.
      if (dragMention.isDragInProgress()) {
        return;
      }
      const selectedPath = selectedPaths.at(-1)?.replace(/\/$/, "");
      if (selectedPath && entryKindsRef.current.get(selectedPath) === "file") {
        treeSelectionPathRef.current = selectedPath;
        onOpenFile(selectedPath);
      }
    },
    paths: [],
    renderRowDecoration: ({ item, row }) => {
      const path = item.path.replace(/\/$/, "");
      const open = row.kind === "directory" && row.isExpanded;
      // Pierre calls this for the rows it renders, which is the only sign of what is on screen.
      revalidateDirectory(open ? path : path.slice(0, Math.max(0, path.lastIndexOf("/"))));
      return open && loadingDirectoriesRef.current.has(path)
        ? { icon: "t3-tree-icon-loading", title: "Loading…" }
        : null;
    },
    search: false,
    unsafeCSS: PIERRE_TREE_UNSAFE_CSS,
  });
  useEffect(() => {
    if (loadingDirectoriesRef.current === loadingDirectories) return;
    loadingDirectoriesRef.current = loadingDirectories;
    // Re-render the rows with the current options so decorations update.
    model.setComposition(model.getComposition());
  }, [loadingDirectories, model]);
  const search = useFileTreeSearch(model);
  const bestFind =
    query.trim() && pathSearch.searchedQuery === query.slice(0, 256).trim()
      ? pathSearch.entries[0]?.path
      : undefined;
  const storedQuery = useMemo(
    () => searchAsStored(query, treePaths, bestFind),
    [query, treePaths, bestFind],
  );
  useLayoutEffect(() => {
    // Pierre closes its own search on a row click. Keep the field's filter and
    // the clicked match, including while the open file's parent folders load.
    if (!ready || !query.trim() || search.value || !previousTreePathsRef.current) return;
    const focused = model.getFocusedPath();
    model.setSearch(storedQuery);
    if (focused && model.getSearchMatchingPaths().includes(focused)) model.focusPath(focused);
  }, [model, query, ready, search.value, storedQuery]);
  const showEmptyFiles =
    ready &&
    !searching &&
    !error &&
    !pathSearch.error &&
    (query.trim()
      ? pathSearch.isSuccess &&
        pathSearch.searchedQuery === query.slice(0, 256).trim() &&
        pathSearch.entries.length === 0 &&
        search.matchingPaths.length === 0
      : treePaths.length === 0);
  const [expansion] = useState(() => createDirectoryExpansion(model));
  const allDirectoriesExpanded = useSyncExternalStore(expansion.subscribe, () =>
    areAllDirectoriesExpanded(model, directoryPaths),
  );
  const toggleAllDirectories = () => {
    const expanded = !(expandAll || allDirectoriesExpanded);
    setExpandAll(expanded);
    expansion.setAll(directoryPaths, expanded);
  };
  const pendingOpen = useRef<string | null>(null);
  const closeSearch = () => {
    pendingOpen.current = null;
    setQuery("");
    search.close();
  };
  const openMarkedMatch = useStableCallback((matches: readonly string[]) => {
    const focused = model.getFocusedPath();
    // While the list still belongs to the words before the last keys, nothing it marks was meant.
    const path =
      focused && entryKindsRef.current.get(focused) === "file" && matches.includes(focused)
        ? focused
        : focused?.endsWith("/")
          ? matches.find((candidate) => entryKindsRef.current.get(candidate) === "file")
          : undefined;
    if (!path) return false;
    treeSelectionPathRef.current = path;
    onOpenFile(path);
    return true;
  });
  const stepMarkedMatch = (direction: 1 | -1) => {
    pendingOpen.current = null;
    if (!search.matchingPaths.some((path) => path.endsWith("/"))) {
      if (direction === 1) search.focusNextMatch();
      else search.focusPreviousMatch();
      return;
    }
    // Pierre also matches folders. Enter can only open a file.
    const fileMatches = search.matchingPaths.filter(
      (path) => entryKindsRef.current.get(path) === "file",
    );
    if (fileMatches.length === 0) return;
    const current = fileMatches.indexOf(model.getFocusedPath() ?? "");
    const next =
      fileMatches[current < 0 ? (direction > 0 ? 0 : fileMatches.length - 1) : current + direction];
    if (next) model.focusPath(next);
  };
  const expandedPathsRef = useRef(new Set<string>());
  // Folders expanded when the panel last unmounted; each reopens once lazy loading lists it.
  const [pendingExpandedPaths] = useState(() => new Set(readExpandedDirectories(expansionRoot)));
  // Folders just opened and not listed yet, with how many only-child folders may open below each.
  // Pierre merges such a chain into one row that takes its open state from the last folder.
  const openingPathsRef = useRef(new Map<string, number>());
  useEffect(() => {
    const currentPaths = new Set(directoryPaths);
    for (const path of expandedPathsRef.current) {
      if (!currentPaths.has(path)) expandedPathsRef.current.delete(path);
    }
    for (const path of openingPathsRef.current.keys()) {
      if (!currentPaths.has(path)) openingPathsRef.current.delete(path);
    }
    let childrenByParent: ReadonlyMap<string, ProjectEntry | null> | null = null;
    const openOnlyChild = (path: string) => {
      const remaining = openingPathsRef.current.get(path);
      if (remaining === undefined) return;
      if (childrenByParent === null) childrenByParent = onlyChildren(directoryEntries);
      const child = childrenByParent.get(path.replace(/\/$/, ""));
      if (child === undefined) return;
      // An ignored subtree opens only when the user has already opened an ignored parent.
      const opensChild =
        child?.kind === "directory" &&
        (!child.ignored ||
          directoryEntries.some((entry) => entry.ignored && treePath(entry) === path));
      if (!opensChild || remaining === 0) {
        openingPathsRef.current.delete(path);
        return;
      }
      const childItem = model.getItem(treePath(child));
      // The listing reaches the tree after this effect, which notifies again.
      if (!childItem || !("expand" in childItem)) return;
      openingPathsRef.current.delete(path);
      if (childItem.isExpanded()) return;
      openingPathsRef.current.set(treePath(child), remaining - 1);
      childItem.expand();
    };
    // Restoring calls item.expand(), which notifies subscribers synchronously.
    const loadExpanded = coalesceReentrantCalls(() => {
      if (model.isSearchOpen()) return;
      let changed = false;
      for (const path of directoryPaths) {
        const item = model.getItem(path);
        const restored = item?.isDirectory() && pendingExpandedPaths.delete(path);
        if (restored && item && "expand" in item) item.expand();
        if (item?.isDirectory() && "isExpanded" in item && item.isExpanded()) {
          if (!expandedPathsRef.current.has(path)) {
            expandedPathsRef.current.add(path);
            changed = true;
            if (!restored && !openingPathsRef.current.has(path)) {
              openingPathsRef.current.set(path, MAX_FOLDERS_OPENED_WITH_PARENT);
            }
            void load(path.replace(/\/$/, ""));
          }
          openOnlyChild(path);
        } else {
          if (item?.isDirectory() && expandedPathsRef.current.has(path)) setExpandAll(false);
          openingPathsRef.current.delete(path);
          if (expandedPathsRef.current.delete(path)) changed = true;
        }
      }
      if (changed) {
        writeExpandedDirectories(expansionRoot, [
          ...expandedPathsRef.current,
          ...pendingExpandedPaths,
        ]);
      }
    });
    loadExpanded();
    return expansion.subscribe(loadExpanded);
  }, [
    directoryEntries,
    directoryPaths,
    expansion,
    expansionRoot,
    load,
    model,
    pendingExpandedPaths,
  ]);
  useEffect(() => {
    model.setGitStatus(
      entries
        .filter((entry) => entry.ignored)
        .map((entry) => ({
          path: treePath(entry),
          status: "ignored",
        })),
    );
  }, [entries, model]);
  useEffect(() => {
    if (!selectedPath) return;
    const controller = new AbortController();
    void (async () => {
      const segments = selectedPath.split("/");
      for (let index = 0; index < segments.length && !controller.signal.aborted; index++) {
        await load(segments.slice(0, index).join("/"));
      }
    })();
    return () => {
      controller.abort();
    };
  }, [load, selectedPath]);
  const handleSearchValueChange = (value: string) => {
    pendingOpen.current = null;
    setQuery(value);
    if (value.trim().length === 0) {
      search.close();
      return;
    }
    search.setValue(searchAsStored(value, treePaths));
  };
  const refreshDirectories = () => {
    refresh();
    // Renders the rows again, so each one on screen revalidates the folders it comes from.
    model.setComposition(model.getComposition());
  };
  const handleRefresh = () => {
    refreshDirectories();
    if (query.trim()) pathSearch.refresh();
    onRefreshSelectedFile?.();
  };
  const loadingRoot = !ready && error === null;
  useWorkspaceMutationRefresh({
    // The list always reads its folder anew when it opens.
    firstLoad: loadingRoot,
    mutationId: workspaceMutationId,
    refresh: () => {
      refreshDirectories();
      if (query.trim()) pathSearch.refresh();
    },
    resourceKey: `files:${environmentId}:${cwd}`,
  });

  useEffect(() => {
    if (!ready) return;
    if (previousTreePathsRef.current === treePaths) return;
    entryKindsRef.current = entryKinds;
    const previousTreePaths = previousTreePathsRef.current;
    previousTreePathsRef.current = treePaths;
    if (previousTreePaths === null) {
      model.resetPaths(treePaths);
      if (query.trim() && !model.isSearchOpen()) model.setSearch(storedQuery);
      return;
    }
    updateFileTreePaths(model, previousTreePaths, treePaths);
  }, [ready, entryKinds, model, query, storedQuery, treePaths]);

  const showsOnlyBestFind =
    storedQuery !== query && storedQuery === bestFind && pathSearch.entries.length > 1;
  useEffect(() => {
    if (!ready || !query.trim()) return;
    if (storedQuery !== query || model.isSearchOpen()) model.setSearch(storedQuery);
  }, [model, query, ready, storedQuery]);

  // Enter can precede the first match in a folder we haven't opened. Read the mark
  // after the tree took the server's paths, before the search hook renders them.
  useEffect(() => {
    if (pendingOpen.current === null || searching || loadingRoot) return;
    const requested = pendingOpen.current;
    pendingOpen.current = null;
    if (requested === query && ready && pathSearch.isSuccess)
      openMarkedMatch(model.getSearchMatchingPaths());
  }, [loadingRoot, model, openMarkedMatch, pathSearch.isSuccess, query, ready, searching]);

  useEffect(() => {
    if (expandAll && !query.trim()) expansion.setAll(directoryPaths, true);
  }, [directoryPaths, expandAll, expansion, query]);

  useEffect(() => {
    const deselectAll = () => {
      syncingSelectionRef.current = true;
      for (const path of model.getSelectedPaths()) model.getItem(path)?.deselect();
      queueMicrotask(() => {
        syncingSelectionRef.current = false;
      });
    };
    const selectedKind = selectedPath ? entryKinds.get(selectedPath) : undefined;
    // An unloaded entry has no row to reveal yet; folders do, and chat links can
    // point at them.
    if (!selectedPath || selectedKind === undefined) {
      // The tree reports no click on a row it still holds for selected, so the file shown before
      // could not be opened again.
      if (handledRevealRef.current !== null) deselectAll();
      handledRevealRef.current = null;
      return;
    }
    const revealRequest = { path: selectedPath, revealId: selectedPathRevealId };
    const handledReveal = handledRevealRef.current;
    // Entry refreshes rebuild treePaths while the same preview stays open.
    // Replaying a handled reveal would close an active tree search and steal focus.
    if (
      handledReveal?.path === revealRequest.path &&
      handledReveal.revealId === revealRequest.revealId
    ) {
      return;
    }
    // Directory rows are registered with a trailing slash (see treePath).
    const selectedTreePath = selectedKind === "directory" ? `${selectedPath}/` : selectedPath;
    const selectedItem = model.getItem(selectedTreePath);
    if (!selectedItem) return;

    // A selection that originated inside the tree (clicking a row, possibly
    // in an active tree search) is already visible; re-revealing it would
    // close the search and clobber the user's context. Only sync external
    // opens (file picker, content search, chat links).
    const selectedInTree = model
      .getSelectedPaths()
      .some((path) => path.replace(/\/$/, "") === selectedPath);
    const openedFromTree = treeSelectionPathRef.current === selectedPath;
    treeSelectionPathRef.current = null;
    handledRevealRef.current = revealRequest;
    const keptReveal = keptRevealRef.current;
    keptRevealRef.current = null;

    if (openedFromTree && selectedInTree) return;
    deselectAll();
    if (
      openedFromTree ||
      (keptReveal?.path === selectedPath && keptReveal.revealId === selectedPathRevealId)
    ) {
      selectedItem.select();
      return;
    }
    setQuery("");
    model.closeSearch();

    expandParents(model, selectedPath);
    if ("expand" in selectedItem) selectedItem.expand();
    selectedItem.select();
    model.scrollToPath(selectedTreePath, {
      focus: true,
      offset: "center",
    });
  }, [entryKinds, model, selectedPath, selectedPathRevealId]);

  useEffect(() => {
    if (!changedEntry || shownChangeRef.current === changedEntry) return;
    const { path } = changedEntry;
    const treeKey = entryKinds.get(path) === "directory" ? `${path}/` : path;
    if (!model.getItem(treeKey)) return;
    shownChangeRef.current = changedEntry;
    expandParents(model, path);
    model.scrollToPath(treeKey, { focus: true, offset: "center" });
  }, [changedEntry, entryKinds, model]);

  useEffect(() => {
    if (!query.trim()) {
      keptSearches.delete(expansionRoot);
      return;
    }
    const reveal = selectedPath ? { path: selectedPath, revealId: selectedPathRevealId } : null;
    keptSearches.set(expansionRoot, { query, reveal });
  }, [expansionRoot, query, selectedPath, selectedPathRevealId]);

  // Tag tree drags with the composer mention payload. The row is read from
  // the composed event path (the tree's shadow root is open), so this does
  // not depend on running after the tree's own dragstart handler; the drag
  // data store is writable for every dragstart listener in the dispatch.
  // The capture phase runs before the tree's own dragstart handler selects
  // the dragged row, so the drag flag is up before that selection emits.
  const panelRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    treeModelRef.current = model;
    return () => {
      treeModelRef.current = null;
    };
  }, [model]);
  useEffect(() => {
    const panel = panelRef.current;
    if (panel === null) {
      return;
    }
    // Pierre prevents the press on a search result to keep its own search field
    // focused. Our field lives outside the tree. Let Chromium start the drag.
    const handlePress = (event: MouseEvent) => {
      if (
        event.button !== 0 ||
        !model.isSearchOpen() ||
        !window.desktopBridge?.copyFile?.prepareDrag
      )
        return;
      const path = treeRow(event)?.dataset.itemPath;
      if (path && !path.endsWith("/")) event.stopPropagation();
    };
    const handleDragStart = (event: DragEvent) => {
      const path = treeRow(event)?.dataset.itemPath;
      const selected = model.getSelectedPaths();
      if (
        path &&
        !path.endsWith("/") &&
        !(selected.length > 1 && selected.includes(path)) &&
        canCopyFile(environmentId)
      ) {
        const absolutePath = resolveWorkspaceFilePath(path, cwd);
        const insert = () => {
          if (
            !composerRef?.current?.insertTextAtEnd(`${serializeComposerFileLink(path)} `, {
              ensureLeadingBoundary: true,
            })
          )
            toastManager.add({
              type: "error",
              title: "Could not add mention",
              description: "Open a chat and try again.",
            });
        };
        const native = fileDragProps(
          { environmentId, threadId, absolutePath },
          {
            started: (token, originalPath) => rememberTreeDrag(originalPath, token, insert),
            released: (event) => {
              // The pointer can reach the composer before a remote download finishes.
              if (
                !document
                  .elementFromPoint(event.clientX, event.clientY)
                  ?.closest("[data-chat-composer-form]")
              )
                return false;
              insert();
              return true;
            },
          },
        );
        if (native) {
          // Cancelling the HTML drag means no dragend. Keep Pierre from selecting the row.
          event.stopPropagation();
          void native.onDragStart(event);
          return;
        }
      }
      dragMention.handleDragStart(event);
    };
    const handleDragEnd = () => dragMention.handleDragEnd();
    panel.addEventListener("mousedown", handlePress, true);
    panel.addEventListener("dragstart", handleDragStart, true);
    panel.addEventListener("dragend", handleDragEnd);
    return () => {
      panel.removeEventListener("mousedown", handlePress, true);
      panel.removeEventListener("dragstart", handleDragStart, true);
      panel.removeEventListener("dragend", handleDragEnd);
    };
  }, [composerRef, cwd, dragMention, environmentId, model, threadId]);

  return (
    <div
      ref={panelRef}
      className="flex min-h-0 flex-1 flex-col bg-background"
      data-file-browser-panel={`${environmentId}:${cwd}`}
    >
      <div
        className="flex h-10 min-h-10 shrink-0 items-center gap-1 border-b border-border/60 bg-background px-2 in-data-[preview-panel-mode=inline]:h-9 in-data-[preview-panel-mode=inline]:min-h-9"
        data-surface-subheader
      >
        <RefreshFilesButton isPending={isPending} onRefresh={handleRefresh} />
        <FileSearchField
          name="project-files-search"
          ariaLabel={`Search ${projectName} files`}
          value={query}
          onValueChange={handleSearchValueChange}
          onClose={closeSearch}
          onBlur={() => {
            pendingOpen.current = null;
          }}
          onOpen={() => {
            pendingOpen.current =
              !openMarkedMatch(search.matchingPaths) && (searching || loadingRoot) ? query : null;
          }}
          onStep={stepMarkedMatch}
        />
        {directoryPaths.length > 0 ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label={
                    expandAll || allDirectoriesExpanded
                      ? "Collapse all folders"
                      : "Expand all folders"
                  }
                  onClick={toggleAllDirectories}
                />
              }
            >
              <MorphIcon
                className="size-3.5"
                icon={allDirectoriesExpanded ? ChevronsDownUp : ChevronsUpDown}
              />
            </TooltipTrigger>
            <TooltipPopup>
              {expandAll || allDirectoriesExpanded ? "Collapse all folders" : "Expand all folders"}
            </TooltipPopup>
          </Tooltip>
        ) : null}
      </div>
      {error || pathSearch.error ? (
        <button
          type="button"
          onClick={handleRefresh}
          className="p-4 text-left text-xs leading-relaxed text-destructive"
        >
          {error ?? pathSearch.error} Click to try again.
        </button>
      ) : null}
      {query.trim() && (pathSearch.truncated || showsOnlyBestFind) && !searching ? (
        <div className="px-3 py-1 text-xs text-muted-foreground">
          More matches available. Refine your search.
        </div>
      ) : null}
      <div
        className="relative flex min-h-0 flex-1 flex-col"
        data-file-dropping={dropTarget ? "" : undefined}
        onDragEnterCapture={handleFileDrag}
        onDragOverCapture={handleFileDrag}
        onDragLeaveCapture={(event) => {
          if (
            !(
              event.relatedTarget instanceof Node &&
              event.currentTarget.contains(event.relatedTarget)
            )
          )
            setDropTarget(null);
        }}
        onDropCapture={handleFileDrag}
        onContextMenu={(event) => void showProjectMenu(event)}
      >
        {dropTarget ? (
          <div
            className={cn(
              "pointer-events-none absolute inset-0 z-10 flex items-end justify-center p-2",
              !dropTarget.folder && "bg-primary/5 ring-2 ring-primary/60 ring-inset",
            )}
          >
            <div
              role="status"
              className="max-w-full truncate rounded-md border border-border bg-popover px-2.5 py-1.5 text-xs font-medium text-popover-foreground shadow-sm"
            >
              Copy to {dropTarget.folder.slice(0, -1) || projectName}
            </div>
          </div>
        ) : null}
        <div
          inert={showEmptyFiles}
          onKeyDownCapture={(event) => {
            if (event.key === "Escape" && query) {
              event.preventDefault();
              event.stopPropagation();
              closeSearch();
            }
          }}
          className={cn("flex min-h-0 flex-1 flex-col", showEmptyFiles && "invisible")}
        >
          <FileTree
            model={model}
            aria-label={`${projectName} files`}
            className="min-h-0 flex-1 overflow-hidden"
            style={pierreTreeStyle(resolvedTheme)}
          />
        </div>
        {loadingRoot ? (
          <div className="pointer-events-none absolute inset-0">
            <PanelLoading label="Loading files…" variant="list" toolbar={false} />
          </div>
        ) : searching ? (
          <div
            role="status"
            className="pointer-events-none absolute top-2 right-3 rounded-md border border-border/60 bg-background px-2 py-1 text-xs text-muted-foreground"
          >
            Searching files…
          </div>
        ) : showEmptyFiles ? (
          <div className="pointer-events-none absolute inset-0">
            <ListState
              size="compact"
              align="center"
              title={query.trim() ? "No files found" : "No files yet"}
              description={
                query.trim()
                  ? "Try a shorter name or a different path."
                  : "Files in this workspace will appear here."
              }
            />
          </div>
        ) : null}
      </div>
      {nameRequest ? (
        <EntryNameDialog
          request={nameRequest}
          onClose={() => setNameRequest(null)}
          onSubmit={async (change) => {
            const outcome = await changeEntry(place, change);
            if ("error" in outcome) {
              handleEntriesChanged();
              return outcome.error;
            }
            if (change.kind === "create" && change.entryKind === "file")
              openNewFile(place, outcome.path);
            handleEntriesChanged(outcome.path);
            return null;
          }}
        />
      ) : null}
    </div>
  );
}
