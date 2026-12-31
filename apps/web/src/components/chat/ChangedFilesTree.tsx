import { usePrivacyLabel } from "~/hooks/usePrivacyMode";
import { type RunId } from "@t3tools/contracts";
import { flushSync } from "react-dom";
import {
  type MouseEvent,
  memo,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { type TurnDiffFileChange } from "../../types";
import {
  buildTurnDiffTree,
  summarizeTurnDiffStats,
  type TurnDiffTreeNode,
} from "../../lib/turnDiffTree";
import { ChevronRightIcon, FileDiffIcon } from "lucide-react";
import { ChevronsDownUp, ChevronsUpDown, Folder, FolderClosed } from "lucide";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { DiffStatLabel, hasNonZeroStat } from "./DiffStatLabel";
import { PierreEntryIcon } from "./PierreEntryIcon";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { MiddleTruncate } from "../ui/middle-truncate";
import { MorphIcon } from "~/components/MorphIcon";

const EMPTY_DIRECTORY_OVERRIDES: Record<string, boolean> = {};

/** Opens the OS-level context menu for a changed file (reveal in file manager, open in editor). */
export type ChangedFileContextMenuHandler = (filePath: string, event: MouseEvent) => void;

export const ChangedFilesCard = memo(function ChangedFilesCard(props: {
  runId: RunId;
  files: ReadonlyArray<TurnDiffFileChange>;
  allDirectoriesExpanded: boolean;
  resolvedTheme: "light" | "dark";
  onToggleAllDirectories: () => void;
  onOpenTurnDiff: (runId: RunId, filePath?: string) => void;
  onFileContextMenu?: ChangedFileContextMenuHandler | undefined;
}) {
  const {
    runId,
    files,
    allDirectoriesExpanded,
    resolvedTheme,
    onToggleAllDirectories,
    onOpenTurnDiff,
    onFileContextMenu,
  } = props;
  const summaryStat = useMemo(() => summarizeTurnDiffStats(files), [files]);
  const hasDirectories = files.some((file) => /[/\\]/.test(file.path));

  return (
    <div
      // Framed like a code block, so the card holds its edge on the light canvas.
      className="@container/changed-files mt-4 rounded-lg border border-border/70 bg-secondary dark:border-transparent dark:bg-input/20"
      data-changed-files-state="tree"
    >
      <div
        data-changed-files-header=""
        className="sticky top-2 z-10 flex items-center justify-between gap-2 rounded-t-lg bg-secondary px-3 py-2 dark:bg-background dark:bg-linear-to-b dark:from-input/20 dark:to-input/20"
      >
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs font-medium text-foreground">
          <span>
            {files.length} changed file{files.length === 1 ? "" : "s"}
          </span>
          {hasNonZeroStat(summaryStat) && (
            <DiffStatLabel
              additions={summaryStat.additions}
              deletions={summaryStat.deletions}
              layout="inline"
              className="text-xs leading-4"
            />
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {hasDirectories && (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost-muted"
                    aria-label={
                      allDirectoriesExpanded ? "Collapse all folders" : "Expand all folders"
                    }
                    data-scroll-anchor-ignore
                    onClick={onToggleAllDirectories}
                  />
                }
              >
                <MorphIcon
                  className="size-3"
                  icon={allDirectoriesExpanded ? ChevronsDownUp : ChevronsUpDown}
                />
              </TooltipTrigger>
              <TooltipPopup side="top">
                {allDirectoriesExpanded ? "Collapse all folders" : "Expand all folders"}
              </TooltipPopup>
            </Tooltip>
          )}
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  size="xs"
                  variant="ghost-muted"
                  aria-label="Open diff"
                  onClick={() => onOpenTurnDiff(runId, files[0]?.path)}
                />
              }
            >
              <FileDiffIcon className="size-3" />
              <span className="hidden @[24rem]/changed-files:inline">Open diff</span>
            </TooltipTrigger>
            <TooltipPopup side="top">Open the full diff</TooltipPopup>
          </Tooltip>
        </div>
      </div>
      <ChangedFilesTree
        key={`${runId}:${allDirectoriesExpanded}`}
        runId={runId}
        files={files}
        allDirectoriesExpanded={allDirectoriesExpanded}
        resolvedTheme={resolvedTheme}
        onOpenTurnDiff={onOpenTurnDiff}
        onFileContextMenu={onFileContextMenu}
      />
    </div>
  );
});

export const ChangedFilesTree = memo(function ChangedFilesTree(props: {
  runId: RunId;
  files: ReadonlyArray<TurnDiffFileChange>;
  allDirectoriesExpanded: boolean;
  resolvedTheme: "light" | "dark";
  onOpenTurnDiff: (runId: RunId, filePath?: string) => void;
  onFileContextMenu?: ChangedFileContextMenuHandler | undefined;
}) {
  const { files, allDirectoriesExpanded, onOpenTurnDiff, resolvedTheme, runId, onFileContextMenu } =
    props;
  const treeNodes = useMemo(() => buildTurnDiffTree(files), [files]);
  const directoryPathsKey = useMemo(
    () => collectDirectoryPaths(treeNodes).join("\u0000"),
    [treeNodes],
  );
  const hasDirectoryNodes = directoryPathsKey.length > 0;
  const expansionStateKey = `${allDirectoriesExpanded ? "expanded" : "collapsed"}\u0000${directoryPathsKey}`;
  const [directoryExpansionState, setDirectoryExpansionState] = useState<{
    key: string;
    overrides: Record<string, boolean>;
  }>(() => ({
    key: expansionStateKey,
    overrides: {},
  }));
  const expandedDirectories =
    directoryExpansionState.key === expansionStateKey
      ? directoryExpansionState.overrides
      : EMPTY_DIRECTORY_OVERRIDES;

  const toggleDirectory = useCallback(
    (pathValue: string) => {
      setDirectoryExpansionState((current) => {
        const nextOverrides = current.key === expansionStateKey ? current.overrides : {};
        return {
          key: expansionStateKey,
          overrides: {
            ...nextOverrides,
            [pathValue]: !(nextOverrides[pathValue] ?? allDirectoriesExpanded),
          },
        };
      });
    },
    [allDirectoriesExpanded, expansionStateKey],
  );

  const rows = useMemo(
    () => listShownRows(treeNodes, expandedDirectories, allDirectoriesExpanded),
    [allDirectoriesExpanded, expandedDirectories, treeNodes],
  );
  const listRef = useRef<HTMLDivElement>(null);
  const shown = useRowsNearView(listRef, rows.length);

  const privateLabel = usePrivacyLabel();
  const renderRow = ({ node, depth }: ShownRow) => {
    const leftPadding = 8 + depth * 14;
    if (node.kind === "directory") {
      const isExpanded = expandedDirectories[node.path] ?? allDirectoriesExpanded;
      return (
        <button
          key={`dir:${node.path}`}
          type="button"
          data-scroll-anchor-ignore
          aria-expanded={isExpanded}
          className="group flex w-full items-center gap-2 rounded-md py-1.5 pr-2 text-left transition-colors hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background"
          style={{ paddingLeft: `${leftPadding}px` }}
          onClick={() => toggleDirectory(node.path)}
        >
          <ChevronRightIcon
            aria-hidden="true"
            className={cn(
              "size-3.5 shrink-0 text-muted-foreground/70 transition-transform group-hover:text-foreground/80",
              isExpanded && "rotate-90",
            )}
          />
          <MorphIcon
            className="size-3.5 shrink-0 text-muted-foreground/75"
            icon={isExpanded ? Folder : FolderClosed}
          />
          <span className="truncate font-mono text-2xs text-muted-foreground/90 group-hover:text-foreground/90">
            {privateLabel("Folder", node.path, node.name)}
          </span>
          {hasNonZeroStat(node.stat) && (
            <span className="ml-auto shrink-0 font-mono text-3xs tabular-nums">
              <DiffStatLabel additions={node.stat.additions} deletions={node.stat.deletions} />
            </span>
          )}
        </button>
      );
    }

    return (
      <button
        key={`file:${node.path}`}
        type="button"
        className="group flex w-full items-center gap-2 rounded-md py-1.5 pr-2 text-left transition-colors hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background"
        style={{ paddingLeft: `${leftPadding}px` }}
        onClick={() => onOpenTurnDiff(runId, node.path)}
        onContextMenu={
          onFileContextMenu
            ? (event) => {
                event.preventDefault();
                onFileContextMenu(node.path, event);
              }
            : undefined
        }
      >
        {hasDirectoryNodes || depth > 0 ? (
          <span aria-hidden="true" className="size-3.5 shrink-0" />
        ) : null}
        <PierreEntryIcon
          pathValue={node.path}
          kind="file"
          theme={resolvedTheme}
          className="size-3.5 text-muted-foreground/70"
        />
        <span className="flex min-w-0 font-mono text-xs text-foreground/85 group-hover:text-foreground">
          <MiddleTruncate value={privateLabel("File", node.path, node.name)} />
        </span>
        {node.stat && (
          <span className="ml-auto shrink-0 font-mono text-3xs tabular-nums">
            <DiffStatLabel additions={node.stat.additions} deletions={node.stat.deletions} />
          </span>
        )}
      </button>
    );
  };

  return (
    <div ref={listRef} className="p-2">
      {shown.before > 0 ? <div aria-hidden style={{ height: shown.before }} /> : null}
      {rows.slice(shown.first, shown.last).map(renderRow)}
      {shown.after > 0 ? <div aria-hidden style={{ height: shown.after }} /> : null}
    </div>
  );
});

interface ShownRow {
  readonly node: TurnDiffTreeNode;
  readonly depth: number;
}

/** The tree's rows from top to bottom, without what closed folders hold. */
function listShownRows(
  nodes: ReadonlyArray<TurnDiffTreeNode>,
  expanded: Readonly<Record<string, boolean>>,
  expandedByDefault: boolean,
): ReadonlyArray<ShownRow> {
  const rows: ShownRow[] = [];
  const add = (siblings: ReadonlyArray<TurnDiffTreeNode>, depth: number) => {
    for (const node of siblings) {
      rows.push({ node, depth });
      if (node.kind === "directory" && (expanded[node.path] ?? expandedByDefault)) {
        add(node.children, depth + 1);
      }
    }
  };
  add(nodes, 0);
  return rows;
}

/** Up to this many rows are all drawn; a turn that touched a whole repository has thousands. */
const DRAW_ALL_ROWS = 200;
/** Folder and file rows are equally high; the drawn ones tell the real height, with any zoom. */
const ROW_HEIGHT = 28;
/** Rows drawn beyond the view on both sides, so a quick scroll shows no gap. */
const ROWS_AROUND_VIEW = 40;

function scrollerOf(element: HTMLElement): HTMLElement | null {
  let parent = element.parentElement;
  while (parent !== null && !/auto|scroll/.test(getComputedStyle(parent).overflowY)) {
    parent = parent.parentElement;
  }
  return parent;
}

/** Which rows of a long list to draw while it scrolls with the chat around it. */
function useRowsNearView(listRef: { readonly current: HTMLElement | null }, count: number) {
  const long = count > DRAW_ALL_ROWS;
  const [view, setView] = useState({ top: 0, height: 0, rowHeight: ROW_HEIGHT });
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!long || list === null) return;
    const scroller = scrollerOf(list);
    if (scroller === null) return;
    const update = () => {
      const row = list.querySelector<HTMLElement>(":scope > button");
      const height = scroller.clientHeight;
      if (row === null || row.offsetHeight === 0 || height === 0) return;
      const rowHeight = row.offsetHeight;
      const padding = Number.parseFloat(getComputedStyle(list).paddingTop) || 0;
      const top = scroller.getBoundingClientRect().top - list.getBoundingClientRect().top - padding;
      setView((current) =>
        // The rows around the view cover the steps between.
        current.height === height &&
        current.rowHeight === rowHeight &&
        Math.abs(current.top - top) < (rowHeight * ROWS_AROUND_VIEW) / 4
          ? current
          : { top, height, rowHeight },
      );
    };
    update();
    // Scroll events come before the frame they belong to, so a far jump shows its rows at once.
    const onScroll = () => flushSync(update);
    scroller.addEventListener("scroll", onScroll, { passive: true });
    const stop = observeResize([scroller, list], update);
    return () => {
      scroller.removeEventListener("scroll", onScroll);
      stop();
    };
  }, [count, listRef, long]);
  if (!long) return { first: 0, last: count, before: 0, after: 0 };
  return evenRowWindow({ count, ...view });
}

/** The rows to draw of a list of equally high ones, and the room the others take. */
export function evenRowWindow(input: {
  readonly count: number;
  readonly rowHeight: number;
  /** How far the view's top edge is below the first row's. */
  readonly top: number;
  readonly height: number;
}) {
  const { count, rowHeight } = input;
  const clamp = (row: number) => Math.min(count, Math.max(0, row));
  const drawn = Math.ceil(input.height / rowHeight) + 2 * ROWS_AROUND_VIEW;
  const first = Math.min(
    clamp(Math.floor(input.top / rowHeight) - ROWS_AROUND_VIEW),
    clamp(count - drawn),
  );
  const last = clamp(first + drawn);
  return { first, last, before: first * rowHeight, after: (count - last) * rowHeight };
}

function collectDirectoryPaths(nodes: ReadonlyArray<TurnDiffTreeNode>): string[] {
  const paths: string[] = [];
  for (const node of nodes) {
    if (node.kind !== "directory") continue;
    paths.push(node.path);
    paths.push(...collectDirectoryPaths(node.children));
  }
  return paths;
}
