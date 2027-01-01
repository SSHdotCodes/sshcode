import { usePrivacyLabel } from "~/hooks/usePrivacyMode";
import { useStableCallback } from "../hooks/useStableCallback";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import { useAtomValue } from "@effect/atom-react";
import type { FileDiffContentsLoader, FileDiffMetadata } from "@pierre/diffs";
import { useParams } from "@tanstack/react-router";
import {
  checkpointReview,
  reviewActionTitle,
  type ReviewMark,
  reviewMarkAt,
  reviewTurns,
  reviewRangeLabel,
} from "@t3tools/client-runtime/state/checkpoint-review";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { safeErrorLogAttributes } from "@t3tools/client-runtime/errors";
import { sanitizeNewRefName } from "@t3tools/shared/git";
import type { ScopedThreadRef, RunId } from "@t3tools/contracts";
import {
  ArrowRightIcon,
  CheckIcon,
  ChevronDownIcon,
  Columns2Icon,
  FolderTreeIcon,
  PilcrowIcon,
  Rows3Icon,
  TextWrapIcon,
} from "lucide-react";
import { ChevronDown, ChevronRight, ChevronsDownUp, ChevronsUpDown } from "lucide";
import * as Schema from "effect/Schema";
import * as DateTime from "effect/DateTime";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { useCodeViewFileReveal } from "./diffs/useCodeViewFileReveal";
import { useCodeViewScrollRestore } from "./diffs/useCodeViewScrollRestore";
import { useFoldedDiffFiles } from "./diffs/useFoldedDiffFiles";
import { whitespaceOnlyFileCount } from "./diffs/whitespaceOnlyFiles";
import { useFilesystemReadAccess } from "~/state/filesystem";
import { useOpenInPreferredEditor } from "../editorPreferences";
import { useFileContextMenuHandler } from "../fileContextMenu";
import { type DraftId } from "../composerDraftStore";
import { openDiffFilePrimaryAction } from "../diffFileActions";
import { useCheckpointDiff } from "~/lib/checkpointDiffState";
import { cn } from "~/lib/utils";
import {
  selectThreadDiffPanelSelection,
  useDiffPanelStore,
  type DiffPanelSelection,
} from "../diffPanelStore";
import { useLocalStorage } from "../hooks/useLocalStorage";
import { useSessionChoice } from "../hooks/useSessionChoice";
import { useResolvedTheme } from "../hooks/useTheme";
import {
  describeFileDiffWithoutHunks,
  describeFileModeChange,
  buildFileDiffContentVersion,
  buildFileDiffIdentityKey,
  getDiffCollapseIconClassName,
  getDiffLineStat,
  getRenderablePatch,
  resolveDiffThemeName,
  resolveFileDiffPath,
} from "../lib/diffRendering";
import { PREFERRED_HIGHLIGHTER } from "../lib/syntaxHighlighting";
import {
  areAllDiffFilesCollapsed,
  opensDiffFileFolded,
  toggleAllDiffFiles,
} from "../lib/diffCollapse";
import { useTurnDiffSummaries } from "../hooks/useTurnDiffSummaries";
import { useWorkspaceMutationRefresh } from "../hooks/useWorkspaceMutationRefresh";
import { useProject, useThreadProjection, useThreadShell } from "../state/entities";
import { resolveThreadRouteRef } from "../threadRoutes";
import { useClientSettings, useUpdateClientSettings } from "../hooks/useSettings";
import { formatShortTimestamp } from "../timestampFormat";
import { DiffFilePathCopyButton } from "./DiffFilePathCopyButton";
import { RefreshFailedNotice } from "./files/fileSurfaceChrome";
import { DiffPanelLoadingState, DiffPanelShell, type DiffPanelMode } from "./DiffPanelShell";
import { DiffStatLabel, hasNonZeroStat } from "./chat/DiffStatLabel";
import { AnnotatableCodeView, type AnnotatableCodeViewHandle } from "./diffs/AnnotatableCodeView";
import { DiffFileTree } from "./diffs/DiffFileTree";
import { useDiffCommentDrafts } from "./diffs/diffCommentDrafts";
import { diffFileTreeEntries } from "./diffs/diffFileTree.logic";
import { Button } from "./ui/button";
import { MorphIcon } from "~/components/MorphIcon";
import { ToggleGroup, Toggle } from "./ui/toggle-group";
import { Switch } from "./ui/switch";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxSearchInput,
  ComboboxStatus,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxTrigger,
} from "./ui/combobox";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "./ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";
import { useEnvironmentQuery } from "../state/query";
import { useAtomCommand } from "../state/use-atom-command";
import { serverEnvironment } from "../state/server";
import { orchestrationEnvironment } from "../state/orchestration";
import { turnNotebookLoader } from "../lib/notebookDiff";
import { reviewEnvironment } from "../state/review";
import { vcsEnvironment } from "../state/vcs";
import { buildBaseRefChoices, filterBaseRefChoices } from "../lib/baseRefChoices";
import { createGitDiffFileContentsLoader } from "../lib/diffFileContents";

import GitActionsControl from "./GitActionsControl";
import { PopupPortalRef, usePopupLayout } from "../lib/popupLayout";
import { useReviewFilePatches } from "./diffs/useReviewFilePatches";
import { DiffFileLoadingBoundary } from "./diffs/DiffFileLoadingBoundary";
import { DiffFileStatus } from "./diffs/DiffFileStatus";

type DiffThemeType = "light" | "dark";
const AUTOMATIC_BASE_REF = "__automatic_base_ref__";
const DIFF_FILE_TREE_STORAGE_KEY = "t3code.diffFileTreeOpen";
const fileEntryCache = new WeakMap<
  FileDiffMetadata,
  { fileDiff: FileDiffMetadata; fileKey: string; fileVersion: number }
>();

function getCachedFileEntry(fileDiff: FileDiffMetadata) {
  const cached = fileEntryCache.get(fileDiff);
  if (cached) return cached;
  const entry = {
    fileDiff,
    fileKey: buildFileDiffIdentityKey(fileDiff),
    fileVersion: buildFileDiffContentVersion(fileDiff),
  };
  fileEntryCache.set(fileDiff, entry);
  return entry;
}

/** The selections whose file the reader has been brought to. Each request is an object of its own. */
const shownSelections = new WeakSet<DiffPanelSelection>();
/** Those whose file was unfolded once for it. After that, folding every file folds it too. */
const unfoldedSelections = new WeakSet<DiffPanelSelection>();

/** Collapse control for one file header; re-renders only when its own file changes. */
function DiffFileCollapseToggle({
  filePath,
  fileKey,
  collapsed,
  unavailable,
  iconClassName,
  onToggle,
}: {
  filePath: string;
  fileKey: string;
  collapsed: boolean;
  unavailable: boolean;
  iconClassName: string;
  onToggle: (fileKey: string) => void;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            size="icon-micro"
            variant="ghost"
            className="-ms-0.5"
            aria-label={collapsed ? `Expand ${filePath}` : `Collapse ${filePath}`}
            aria-expanded={!collapsed}
            disabled={unavailable}
            onClick={(event) => {
              event.stopPropagation();
              onToggle(fileKey);
            }}
          />
        }
      >
        <MorphIcon
          className={cn("size-4", iconClassName)}
          icon={collapsed ? ChevronRight : ChevronDown}
        />
      </TooltipTrigger>
      <TooltipPopup side="top">{collapsed ? "Expand diff" : "Collapse diff"}</TooltipPopup>
    </Tooltip>
  );
}

/** Copy and status controls for one file header; re-renders only when its own file changes. */
function DiffFileHeaderSuffix({
  filePath,
  hasStat,
  error,
  truncated,
  onRetry,
}: {
  filePath: string;
  hasStat: boolean;
  error: boolean;
  truncated: boolean;
  onRetry: (path: string) => void;
}) {
  return (
    <>
      <DiffFilePathCopyButton filePath={filePath} />
      {hasStat ? (
        <DiffFileStatus error={error} truncated={truncated} retry={() => onRetry(filePath)} />
      ) : null}
    </>
  );
}

function useRetainedScopedValue<T>(
  scopeKey: string | null,
  value: T | null,
  retain: boolean,
): T | null {
  const [retained, setRetained] = useState(() =>
    scopeKey !== null && value !== null ? { scopeKey, value } : null,
  );
  if (
    scopeKey !== null &&
    value !== null &&
    (retained?.scopeKey !== scopeKey || retained.value !== value)
  ) {
    setRetained({ scopeKey, value });
  } else if (
    retained !== null &&
    (scopeKey === null || (value === null && retained.scopeKey !== scopeKey))
  ) {
    setRetained(null);
  }
  if (value !== null) return value;
  return retain && scopeKey !== null && retained?.scopeKey === scopeKey ? retained.value : null;
}

export interface DiffPanelProps {
  mode?: DiffPanelMode;
  composerDraftTarget: ScopedThreadRef | DraftId;
  workspaceMutationId: string | null;
  visible: boolean;
  /** Whether what is read here can be committed below it, as beside a folded details card. */
  showGitActions?: boolean;
  onComposerFocusRequest?: () => void;
}

export default function DiffPanel({
  mode = "inline",
  composerDraftTarget,
  workspaceMutationId,
  visible,
  showGitActions = false,
  onComposerFocusRequest,
}: DiffPanelProps) {
  const resolvedTheme = useResolvedTheme();
  const settings = useClientSettings();
  const diffLayout = settings.diffLayout;
  const [gitActionsVisible, gitPortalRef] = usePopupLayout(showGitActions);
  const updateClientSettings = useUpdateClientSettings();
  const [fileTreeOpen, setFileTreeOpen] = useLocalStorage(
    DIFF_FILE_TREE_STORAGE_KEY,
    false,
    Schema.Boolean,
  );
  const [baseRefQuery, setBaseRefQuery] = useState("");
  const [baseRefPickerOpen, setBaseRefPickerOpen] = useState(false);
  const [codeViewRevision, setCodeViewRevision] = useState(0);
  const [codeView, setCodeView] = useState<AnnotatableCodeViewHandle | null>(null);

  const routeThreadRef = useParams({
    strict: false,
    select: (params) => resolveThreadRouteRef(params),
  });
  const activeThreadId = routeThreadRef?.threadId ?? null;
  const activeThread = useThreadShell(routeThreadRef);
  const activeThreadProjection = useThreadProjection(routeThreadRef)?.projection ?? null;
  const fileAccess = useFilesystemReadAccess(activeThread?.environmentId ?? null);
  const { canReadFiles } = fileAccess;
  const activeProjectId = activeThread?.projectId ?? null;
  const activeProject = useProject(
    activeThread && activeProjectId
      ? {
          environmentId: activeThread.environmentId,
          projectId: activeProjectId,
        }
      : null,
  );
  const activeCwd = activeThread?.worktreePath ?? activeProject?.workspaceRoot;
  const activeRepositoryRoot = activeThread?.worktreePath
    ? undefined
    : activeProject?.repositoryIdentity?.rootPath;
  const serverConfig = useAtomValue(
    serverEnvironment.configValueAtom(activeThread?.environmentId ?? null),
  );
  const onFileContextMenu = useFileContextMenuHandler(activeThread?.environmentId ?? null);
  const openInPreferredEditor = useOpenInPreferredEditor(
    activeThread?.environmentId ?? null,
    serverConfig?.availableEditors ?? [],
  );
  const getDiffFileContents = useAtomCommand(reviewEnvironment.diffFileContents);
  const gitStatusScopeKey =
    activeThread !== null && activeThread !== undefined && activeCwd != null
      ? `${activeThread.environmentId}:${activeCwd}`
      : null;
  const gitStatusQuery = useEnvironmentQuery(
    visible && activeThread !== null && activeThread !== undefined && activeCwd != null
      ? vcsEnvironment.status({
          environmentId: activeThread.environmentId,
          input: { cwd: activeCwd },
        })
      : null,
  );
  const gitStatusData = useRetainedScopedValue(gitStatusScopeKey, gitStatusQuery.data, !visible);
  const diffSelection = useDiffPanelStore((state) =>
    selectThreadDiffPanelSelection(state.byThreadKey, routeThreadRef),
  );
  const threadScopeKey = routeThreadRef ? scopedThreadKey(routeThreadRef) : null;
  const reviewed = useDiffPanelStore((state) =>
    threadScopeKey ? state.reviewedByThreadKey[threadScopeKey] : undefined,
  );
  const reviewSaveFailed = useDiffPanelStore(
    (state) => !!threadScopeKey && state.reviewSaveFailedFor === threadScopeKey,
  );
  const reviewing = diffSelection.kind === "review";
  const markedThrough = reviewed?.turnCount ?? 0;
  const gitScope = diffSelection.kind === "branch" || diffSelection.kind === "unstaged";
  const isGitRepo = gitStatusData?.isRepo ?? true;
  const { turnDiffSummaries, inferredCheckpointTurnCountByRunId } =
    useTurnDiffSummaries(activeThreadProjection);
  const [wordWrap, setWordWrap] = useSessionChoice(
    `diff:${threadScopeKey}:wrap`,
    settings.wordWrap,
  );
  const [diffIgnoreWhitespace, setDiffIgnoreWhitespace] = useSessionChoice(
    `diff:${threadScopeKey}:whitespace`,
    settings.diffIgnoreWhitespace,
  );
  // An undone turn's snapshots are deleted, so its changes cannot be read again. It leaves the
  // list once no comment is being written on it.
  const commentedUndoneRunId = useDiffCommentDrafts(
    (store) =>
      turnDiffSummaries.find(
        ({ status, runId }) =>
          status === "stale" && `${threadScopeKey}:turn:${runId}` in store.byScope,
      )?.runId,
  );
  const orderedTurnDiffSummaries = useMemo(
    () =>
      turnDiffSummaries
        .filter(({ status, runId }) => status !== "stale" || runId === commentedUndoneRunId)
        .toSorted((left, right) => {
          const leftTurnCount =
            left.checkpointTurnCount ?? inferredCheckpointTurnCountByRunId[left.runId] ?? 0;
          const rightTurnCount =
            right.checkpointTurnCount ?? inferredCheckpointTurnCountByRunId[right.runId] ?? 0;
          if (leftTurnCount !== rightTurnCount) {
            return rightTurnCount - leftTurnCount;
          }
          return right.completedAt.localeCompare(left.completedAt);
        }),
    [commentedUndoneRunId, inferredCheckpointTurnCountByRunId, turnDiffSummaries],
  );

  useEffect(() => {
    if (!routeThreadRef || diffSelection.kind !== "turn") return;
    useDiffPanelStore.getState().reconcileTurnSelection(
      routeThreadRef,
      orderedTurnDiffSummaries.map((summary) => summary.runId),
    );
  }, [diffSelection, orderedTurnDiffSummaries, routeThreadRef]);

  const newestRunId = orderedTurnDiffSummaries[0]?.runId ?? null;
  const [latestRunId, setLatestRunId] = useState(newestRunId);
  const isWritingOnLatestTurn = useDiffCommentDrafts(
    (store) =>
      diffSelection.kind === "latest" && `${threadScopeKey}:turn:${latestRunId}` in store.byScope,
  );
  // "Latest turn" moves on once the comment being written on it is finished.
  if (latestRunId !== newestRunId && !isWritingOnLatestTurn) setLatestRunId(newestRunId);
  const selectedRunId =
    diffSelection.kind === "turn"
      ? diffSelection.turnId
      : diffSelection.kind === "latest" || reviewing
        ? latestRunId
        : null;
  const selectedGitScope = diffSelection.kind === "unstaged" ? "unstaged" : "branch";
  const selectedBaseRef = diffSelection.kind === "branch" ? diffSelection.baseRef : null;
  const selectedFilePath = "filePath" in diffSelection ? (diffSelection.filePath ?? null) : null;
  const selectedFileRevealRequestId =
    "revealRequestId" in diffSelection ? (diffSelection.revealRequestId ?? 0) : 0;
  const selectedTurn =
    selectedRunId === null
      ? undefined
      : (orderedTurnDiffSummaries.find((summary) => summary.runId === selectedRunId) ??
        orderedTurnDiffSummaries[0]);
  // The draft owns both ends of its comparison. Another window can change
  // the shared review mark while this editor is open or the panel is closed.
  const reviewPrefix = `${threadScopeKey}:review:`;
  const latestCount = orderedTurnDiffSummaries[0]?.checkpointTurnCount;
  const [unavailableDrafts, setUnavailableDrafts] = useState(() => new Set<string>());
  const reviewDraft = useDiffCommentDrafts(
    useShallow((store) => {
      for (const key of Object.keys(store.byScope)) {
        if (!key.startsWith(reviewPrefix)) continue;
        const range = /^(\d+):(\d+)$/.exec(key.slice(reviewPrefix.length));
        if (!range) continue;
        const { id, file } = store.byScope[key]!;
        if (unavailableDrafts.has(id)) continue;
        const start = Number(range[1]);
        const end = Number(range[2]);
        // Very large files are not stored with the text. Only try to recover
        // one while viewing the range, and never from an undone turn.
        if (
          file.fileDiff !== null ||
          (reviewing &&
            latestCount !== undefined &&
            end <= latestCount &&
            !turnDiffSummaries.some(
              (turn) => turn.checkpointTurnCount === end && turn.status === "stale",
            ))
        )
          return { id, start, end };
      }
      return null;
    }),
  );
  const reviewStart = reviewing && reviewDraft ? reviewDraft.start : markedThrough;
  const draftEnd = reviewDraft?.end ?? null;
  // Each menu choice has its own identity, even when picking the same range again.
  const [opened, setOpened] = useState<{
    selection: typeof diffSelection;
    start: number;
    end: ReviewMark;
  } | null>(null);
  const pinned =
    visible && opened?.selection === diffSelection && opened.start === reviewStart
      ? opened.end
      : undefined;
  const { runs, providerThreads, providerSessions, checkpointScopes, checkpoints } =
    activeThreadProjection ?? {};
  const range = useMemo(() => {
    if (!reviewing) return;
    const turns =
      runs && providerThreads && providerSessions && checkpointScopes && checkpoints
        ? reviewTurns(turnDiffSummaries, {
            runs,
            providerThreads,
            providerSessions,
            checkpointScopes,
            checkpoints,
          })
        : turnDiffSummaries;
    const start =
      reviewStart === markedThrough ? reviewed : { turnCount: reviewStart, runId: null };
    return { ...checkpointReview(start, turns, pinned), turns };
  }, [
    reviewing,
    runs,
    providerThreads,
    providerSessions,
    checkpointScopes,
    checkpoints,
    turnDiffSummaries,
    reviewStart,
    markedThrough,
    reviewed,
    pinned,
  ]);
  if (visible && range?.end) {
    if (range.end.runId !== pinned?.runId)
      setOpened({ selection: diffSelection, start: reviewStart, end: range.end });
  } else if (opened) setOpened(null);
  const rangeEnd = range?.end?.turnCount;
  const requestedEnd = reviewing
    ? draftEnd !== null && rangeEnd !== undefined
      ? Math.min(draftEnd, rangeEnd)
      : rangeEnd
    : selectedTurn &&
      (selectedTurn.checkpointTurnCount ?? inferredCheckpointTurnCountByRunId[selectedTurn.runId]);
  const caughtUp = range?.caughtUp;
  const reviewMarkGone = !!range?.message && !caughtUp;
  const requestedStart =
    requestedEnd === undefined || reviewMarkGone || caughtUp
      ? null
      : reviewing
        ? reviewStart
        : Math.max(0, requestedEnd - 1);
  const activeCheckpointDiff = useCheckpointDiff(
    {
      environmentId: activeThread?.environmentId ?? null,
      threadId: activeThreadId,
      fromTurnCount: requestedStart,
      toTurnCount: requestedStart === null ? null : (requestedEnd ?? null),
      ignoreWhitespace: diffIgnoreWhitespace,
    },
    { enabled: visible && isGitRepo && requestedStart !== null },
  );
  const selectedCheckpointTurnCount = activeCheckpointDiff.data?.toTurnCount ?? requestedEnd;
  const selectedCheckpointRange = useMemo(
    () =>
      requestedStart === null || selectedCheckpointTurnCount === undefined
        ? null
        : { fromTurnCount: requestedStart, toTurnCount: selectedCheckpointTurnCount },
    [requestedStart, selectedCheckpointTurnCount],
  );
  const reviewTitle =
    range && (selectedCheckpointTurnCount === range.end?.turnCount || range.message)
      ? range.title
      : reviewRangeLabel(reviewStart, selectedCheckpointTurnCount, latestCount, range?.turns);
  const reviewSectionId = reviewing
    ? `review:${reviewStart}:${draftEnd ?? selectedCheckpointTurnCount}`
    : selectedTurn
      ? `turn:${selectedTurn.runId}`
      : selectedGitScope;
  const collapseScopeKey = threadScopeKey && `${threadScopeKey}:${reviewSectionId}`;
  // Its file stays on screen until the comment is finished, even once the diff is empty.
  const commentFile = useDiffCommentDrafts(
    (store) => store.byScope[collapseScopeKey ?? reviewSectionId]?.file,
  );
  const commentedFileKey = commentFile?.fileKey;
  const codeViewMountKey = `${collapseScopeKey ?? reviewSectionId}:${codeViewRevision}`;
  const reviewSectionTitle = reviewing
    ? reviewTitle
    : !gitScope
      ? `Turn ${selectedCheckpointTurnCount ?? "?"}`
      : selectedGitScope === "unstaged"
        ? "Uncommitted"
        : "Changes";
  const selectedScopeLabel = diffSelection.kind === "latest" ? "Latest turn" : reviewSectionTitle;
  const branchDiffPreviewScopeKey =
    canReadFiles && gitScope && activeThread && activeCwd
      ? JSON.stringify([
          activeThread.environmentId,
          activeCwd,
          selectedBaseRef,
          diffIgnoreWhitespace,
        ])
      : null;
  const branchDiffPreview = useEnvironmentQuery(
    visible && canReadFiles && gitScope && activeThread && activeCwd
      ? reviewEnvironment.diffPreview({
          environmentId: activeThread.environmentId,
          input: {
            cwd: activeCwd,
            ...(selectedBaseRef ? { baseRef: selectedBaseRef } : {}),
            ignoreWhitespace: diffIgnoreWhitespace,
          },
        })
      : null,
  );
  const branchDiffPreviewData = useRetainedScopedValue(
    branchDiffPreviewScopeKey,
    branchDiffPreview.data,
    !visible,
  );
  const canRefreshGitDiff = isGitRepo && gitScope && activeThread != null && activeCwd != null;

  const selectedGitSource = branchDiffPreviewData?.sources.find(
    (source) => source.kind === (selectedGitScope === "unstaged" ? "working-tree" : "branch-range"),
  );
  // Without a diff, such as after the chosen branch was deleted, another one can still be picked.
  const comparisonBaseRef = selectedGitSource ? selectedGitSource.baseRef : selectedBaseRef;
  const privateLabel = usePrivacyLabel();
  const comparisonHeadRef = selectedGitSource?.headRef ?? gitStatusData?.refName ?? "HEAD";
  const headLabel = privateLabel("Branch", comparisonHeadRef, comparisonHeadRef);
  const baseLabel =
    comparisonBaseRef && privateLabel("Branch", comparisonBaseRef, comparisonBaseRef);
  const branchRefsCwd = branchDiffPreviewData?.cwd ?? activeCwd;
  const refreshPreviewQuery = branchDiffPreview.refresh;

  const readNotebook = useAtomCommand(orchestrationEnvironment.turnNotebook);
  const notebookEnvironmentId = activeThread?.environmentId;
  const loadTurnNotebook = useMemo(() => {
    if (!selectedCheckpointRange || !canReadFiles || !notebookEnvironmentId || !activeThreadId)
      return;
    return turnNotebookLoader(async (notebookPath) => {
      const result = await readNotebook({
        environmentId: notebookEnvironmentId,
        input: { threadId: activeThreadId, ...selectedCheckpointRange, notebookPath },
      });
      if (result._tag !== "Success") throw squashAtomCommandFailure(result);
      return result.value.diff;
    });
  }, [readNotebook, selectedCheckpointRange, canReadFiles, notebookEnvironmentId, activeThreadId]);

  const currentLoadDiffFiles = useMemo<FileDiffContentsLoader | undefined>(() => {
    const preview = branchDiffPreviewData;
    if (!gitScope || !activeThread || !preview || !selectedGitSource) {
      return undefined;
    }

    if (!canReadFiles) return undefined;
    return createGitDiffFileContentsLoader(getDiffFileContents, {
      environmentId: activeThread.environmentId,
      cwd: preview.cwd,
      sourceKind: selectedGitSource.kind,
      baseRef: selectedGitSource.baseRef,
      headRef: selectedGitSource.headRef,
      cacheKey: selectedGitSource.diffHash,
    });
  }, [
    activeThread,
    branchDiffPreviewData,
    getDiffFileContents,
    canReadFiles,
    selectedGitSource,
    gitScope,
  ]);
  const loadDiffFilesRef = useRef(currentLoadDiffFiles);
  loadDiffFilesRef.current = currentLoadDiffFiles;
  const loadDiffFiles = useCallback<FileDiffContentsLoader>(async (fileDiff) => {
    const loader = loadDiffFilesRef.current;
    if (!loader) throw new Error("Diff file contents are unavailable for this selection.");
    return loader(fileDiff);
  }, []);
  const shouldLoadBaseRefs =
    visible &&
    baseRefPickerOpen &&
    gitScope &&
    selectedGitScope === "branch" &&
    activeThread != null &&
    branchRefsCwd != null;
  const baseRefSearch = sanitizeNewRefName(baseRefQuery);
  const localBranchRefs = useEnvironmentQuery(
    shouldLoadBaseRefs && activeThread && branchRefsCwd
      ? vcsEnvironment.listRefs({
          environmentId: activeThread.environmentId,
          input: {
            cwd: branchRefsCwd,
            includeMatchingRemoteRefs: true,
            refKind: "local",
            ...(baseRefSearch.length > 0 ? { query: baseRefSearch } : {}),
            limit: 100,
          },
        })
      : null,
  );
  const remoteBranchRefs = useEnvironmentQuery(
    shouldLoadBaseRefs && activeThread && branchRefsCwd
      ? vcsEnvironment.listRefs({
          environmentId: activeThread.environmentId,
          input: {
            cwd: branchRefsCwd,
            includeMatchingRemoteRefs: true,
            refKind: "remote",
            ...(baseRefSearch.length > 0 ? { query: baseRefSearch } : {}),
            limit: 100,
          },
        })
      : null,
  );
  const loadingBaseRefs = [localBranchRefs, remoteBranchRefs].some(
    (refs) => refs.isPending && refs.data === null,
  );
  const baseRefsError = localBranchRefs.error ?? remoteBranchRefs.error;
  const baseRefChoices = buildBaseRefChoices(
    localBranchRefs.data?.refs.filter((ref) => ref.name !== comparisonHeadRef) ?? [],
    remoteBranchRefs.data?.refs ?? [],
  );
  const matchingBaseRefChoices = filterBaseRefChoices(baseRefChoices, baseRefSearch);
  const valueForBaseRefChoice = (choice: (typeof baseRefChoices)[number]) =>
    selectedBaseRef && selectedBaseRef === choice.remote?.name
      ? selectedBaseRef
      : (choice.local?.name ?? choice.remote?.name ?? choice.id);
  const baseRefItems = [AUTOMATIC_BASE_REF, ...baseRefChoices.map(valueForBaseRefChoice)];
  const filteredBaseRefItems = [
    ...(baseRefSearch.length === 0 ? [AUTOMATIC_BASE_REF] : []),
    ...matchingBaseRefChoices.map(valueForBaseRefChoice),
  ];
  const gitDiff = selectedGitSource?.diff;

  const selectedPatch = selectedTurn ? activeCheckpointDiff.data?.diff : gitDiff;
  const isSelectedPatchTruncated = !selectedTurn && selectedGitSource?.truncated === true;
  const isLoadingSelectedPatch = selectedTurn
    ? activeCheckpointDiff.isPending
    : branchDiffPreview.isPending;
  const selectedPatchError = selectedTurn ? activeCheckpointDiff.error : branchDiffPreview.error;
  const hasResolvedPatch = typeof selectedPatch === "string";
  const hasNoNetChanges = hasResolvedPatch && selectedPatch.trim().length === 0;
  const lazySource =
    !selectedTurn && selectedGitSource?.truncated && selectedGitSource.files
      ? selectedGitSource
      : null;
  const renderablePatch = useMemo(
    () =>
      lazySource
        ? null
        : getRenderablePatch(selectedPatch, `diff-panel:${resolvedTheme}`, {
            compactPartialHunkOffsets: gitScope,
          }),
    [lazySource, resolvedTheme, selectedPatch, gitScope],
  );
  const fileStats = useMemo(
    () => new Map(lazySource?.files?.map((file) => [file.path, file])),
    [lazySource?.files],
  );
  const {
    scope: filePatchScope,
    isPending: areFilePatchesPending,
    fileStates,
    retry,
    rereadAll,
    requestFile,
    readyFilePaths,
    renderableFiles,
    settledFileCount,
    loadNextFiles,
  } = useReviewFilePatches({
    enabled: visible,
    environmentId: activeThread?.environmentId,
    cwd: branchDiffPreviewData?.cwd,
    source: lazySource,
    baseRef: lazySource?.baseRef ?? selectedBaseRef,
    ignoreWhitespace: diffIgnoreWhitespace,
    theme: resolvedTheme,
    revision: branchDiffPreviewData
      ? DateTime.formatIso(branchDiffPreviewData.generatedAt)
      : undefined,
    preview: renderablePatch,
  });
  const refreshBranchDiffPreview = refreshPreviewQuery;
  const refreshDiffFromUserAction = () => {
    rereadAll();
    refreshPreviewQuery();
  };
  // Each base and whitespace setting has a separate cached preview.
  const openedPreviewRef = useRef<string | null>(null);
  const refreshDiffForWorkspaceMutation = useStableCallback(() => {
    openedPreviewRef.current = branchDiffPreviewScopeKey;
    refreshBranchDiffPreview();
  });

  // A terminal or another chat can change the checkout without a turn in this chat.
  // Follow Git's local changes, including a switch to a branch with identical totals.
  const checkout = useMemo(
    () =>
      gitStatusData
        ? JSON.stringify([
            gitStatusData.refName,
            gitStatusData.branchChanges,
            gitStatusData.workingTree,
          ])
        : null,
    [gitStatusData],
  );
  // A mutation refresh also satisfies revalidation for the current opening.
  useWorkspaceMutationRefresh({
    busy: branchDiffPreview.isPending,
    enabled: visible && canRefreshGitDiff,
    firstLoad: branchDiffPreview.data === null && branchDiffPreview.isPending,
    mutationId:
      checkout === null ? workspaceMutationId : `${checkout}\0${workspaceMutationId ?? ""}`,
    refresh: refreshDiffForWorkspaceMutation,
    resourceKey: `diff:${threadScopeKey ?? ""}`,
  });

  useEffect(() => {
    if (!visible || !canReadFiles || !canRefreshGitDiff) {
      openedPreviewRef.current = null;
      return;
    }
    if (openedPreviewRef.current === branchDiffPreviewScopeKey) return;
    openedPreviewRef.current = branchDiffPreviewScopeKey;
    if (branchDiffPreview.data !== null && !branchDiffPreview.isPending) {
      refreshBranchDiffPreview();
    }
  }, [
    branchDiffPreview.data,
    branchDiffPreview.isPending,
    branchDiffPreviewScopeKey,
    canReadFiles,
    canRefreshGitDiff,
    refreshBranchDiffPreview,
    visible,
  ]);

  useEffect(() => {
    if (!visible || !canRefreshGitDiff) return;
    const refreshOnFocus = () => refreshBranchDiffPreview();
    window.addEventListener("focus", refreshOnFocus);
    return () => window.removeEventListener("focus", refreshOnFocus);
  }, [canRefreshGitDiff, refreshBranchDiffPreview, visible]);

  const isRefreshingDiff = branchDiffPreview.isPending || areFilePatchesPending;
  const conflictedPaths = useMemo(
    () =>
      new Set(
        gitScope
          ? gitStatusData?.workingTree?.files.flatMap((file) => (file.conflicted ? file.path : []))
          : [],
      ),
    [gitStatusData, gitScope],
  );
  const renderableFileEntries = useMemo(
    () => renderableFiles.map(getCachedFileEntry),
    [renderableFiles],
  );
  const diffLineStat = useMemo(() => {
    if (!selectedTurn && selectedGitSource?.files) {
      return selectedGitSource.files.reduce(
        (total, file) => ({
          additions: total.additions + file.additions,
          deletions: total.deletions + file.deletions,
        }),
        { additions: 0, deletions: 0 },
      );
    }
    return getDiffLineStat(renderableFiles);
  }, [renderableFiles, selectedGitSource, selectedTurn]);
  const foldsNewFile = (index: number) => {
    const { additions, deletions } = getDiffLineStat([renderableFileEntries[index]!.fileDiff]);
    return opensDiffFileFolded({
      diffFilesCollapsed: settings.diffFilesCollapsed,
      fileCount:
        !selectedTurn && selectedGitSource?.files
          ? selectedGitSource.files.length
          : renderableFileEntries.length,
      changedLineCount: additions + deletions,
      truncated: Boolean(lazySource) || isSelectedPatchTruncated,
    });
  };
  const diffFileKeys = useMemo(
    () => renderableFileEntries.map((file) => file.fileKey),
    [renderableFileEntries],
  );
  const isWritingComment =
    commentFile !== undefined &&
    (commentFile.fileDiff !== null || diffFileKeys.includes(commentFile.fileKey));
  // Leave the words in the draft store. A hidden annotation must not hold the
  // review on an unreadable range or a file which is no longer in its patch.
  if (
    reviewing &&
    reviewDraft &&
    visible &&
    !isLoadingSelectedPatch &&
    (hasResolvedPatch || selectedPatchError || reviewMarkGone || caughtUp) &&
    !commentFile?.fileDiff &&
    (draftEnd !== selectedCheckpointTurnCount || !isWritingComment)
  ) {
    setUnavailableDrafts(new Set(unavailableDrafts).add(reviewDraft.id));
  }
  const { folded: collapsedDiffFileKeys, setFolded: setCollapsedDiffFiles } = useFoldedDiffFiles({
    scopeKey: collapseScopeKey,
    fileKeys: diffFileKeys,
    foldsNewFile,
    foldsBigDiffs: settings.diffFilesCollapsed,
    commentedFileKey,
  });
  const remainingFileCount = lazySource ? fileStats.size - readyFilePaths.size : 0;
  // Jumping straight to a file past the unloaded prefix must keep that file on screen;
  // letting the footer boundary auto-load would insert earlier files above it and push it away.
  const treeRevealScope = useMemo(
    () => ({ collapseScopeKey, diffSelection, activeCwd }),
    [collapseScopeKey, diffSelection, activeCwd],
  );
  const [pausedJump, setPausedJump] = useState<{
    readonly view: typeof treeRevealScope;
    readonly scope: string;
    readonly filePath: string;
  } | null>(null);
  const autoLoadPaused = pausedJump !== null;
  const resumeAutoLoad = useCallback(() => setPausedJump(null), []);
  const whitespaceOnlyFiles =
    diffIgnoreWhitespace && !selectedTurn && !isRefreshingDiff
      ? whitespaceOnlyFileCount(selectedGitSource, gitStatusData)
      : 0;
  const whitespaceOnlyNote = useMemo(
    () =>
      whitespaceOnlyFiles > 0 ? (
        <div className="flex items-center gap-1.5 px-3 py-2 text-2xs text-muted-foreground">
          <span>
            {whitespaceOnlyFiles === 1
              ? "In 1 more file only whitespace changed."
              : `In ${whitespaceOnlyFiles} more files only whitespace changed.`}
          </span>
          <Button size="xs" variant="ghost" onClick={() => setDiffIgnoreWhitespace(false)}>
            Show
          </Button>
        </div>
      ) : null,
    [setDiffIgnoreWhitespace, whitespaceOnlyFiles],
  );
  const renderCodeViewFooter = useCallback(
    () =>
      remainingFileCount > 0 ? (
        <DiffFileLoadingBoundary
          load={loadNextFiles}
          count={remainingFileCount}
          paused={autoLoadPaused}
          onResume={resumeAutoLoad}
        />
      ) : (
        whitespaceOnlyNote
      ),
    [remainingFileCount, loadNextFiles, autoLoadPaused, resumeAutoLoad, whitespaceOnlyNote],
  );
  // Returning to a chat puts its diff back where it was left. Lazy files that
  // sat above the saved position load again only when asked for.
  const codeViewScroll = useCodeViewScrollRestore(
    collapseScopeKey,
    !isRefreshingDiff && remainingFileCount <= 0,
    remainingFileCount > 0 && !autoLoadPaused ? loadNextFiles : null,
  );
  const attachCodeView = useCallback(
    (handle: AnnotatableCodeViewHandle | null) => {
      setCodeView(handle);
      codeViewScroll.attach(handle);
    },
    [codeViewScroll],
  );
  const codeViewFiles = useMemo(
    () =>
      renderableFileEntries
        .filter(({ fileDiff }) => !lazySource || readyFilePaths.has(resolveFileDiffPath(fileDiff)))
        .map(({ fileDiff, fileKey, fileVersion }) => {
          return {
            fileDiff,
            filePath: resolveFileDiffPath(fileDiff),
            fileKey,
            fileVersion,
            // Header-only placeholders use the viewer's collapsed geometry until their patch arrives.
            collapsed:
              collapsedDiffFileKeys.has(fileKey) ||
              fileDiff.cacheKey?.endsWith(":pending") === true,
          };
        }),
    [collapsedDiffFileKeys, renderableFileEntries, lazySource, readyFilePaths],
  );
  const allDiffFilesCollapsed = areAllDiffFilesCollapsed(diffFileKeys, collapsedDiffFileKeys);
  const fileTreeEntries = useMemo(() => diffFileTreeEntries(renderableFiles), [renderableFiles]);
  const selectedDiffFileKey = selectedFilePath
    ? (codeViewFiles.find((candidate) => candidate.filePath === selectedFilePath)?.fileKey ?? null)
    : null;

  const requestTreeReveal = useCodeViewFileReveal(
    codeView,
    treeRevealScope,
    codeViewFiles.map((file) => file.fileKey),
  );
  // Find can ask again before the unfolded file reaches the viewer, so this must never fold.
  const unfoldDiffFiles = useCallback(
    (fileKeysToUnfold: ReadonlyArray<string>) =>
      setCollapsedDiffFiles((folded) => {
        let next: Set<string> | null = null;
        for (const fileKey of fileKeysToUnfold) {
          if (!folded.has(fileKey)) continue;
          next ??= new Set(folded);
          next.delete(fileKey);
        }
        return next ?? folded;
      }),
    [setCollapsedDiffFiles],
  );
  const unfoldDiffFile = useCallback(
    (fileKey: string) => unfoldDiffFiles([fileKey]),
    [unfoldDiffFiles],
  );
  const [pendingReveal, setPendingReveal] = useState<{
    readonly filePath: string;
    readonly scope: string;
  } | null>(null);
  if (
    pausedJump &&
    (pausedJump.view !== treeRevealScope ||
      (selectedGitSource && !fileStats.has(pausedJump.filePath)))
  ) {
    setPausedJump(null);
    setPendingReveal(null);
  } else if (pausedJump && lazySource && pausedJump.scope !== filePatchScope) {
    // Changing whitespace starts fresh patch reads. Restore the jump by path
    // without loading all the intervening files to restore a pixel position.
    requestFile(pausedJump.filePath);
    setPausedJump({ ...pausedJump, scope: filePatchScope });
    setPendingReveal({ filePath: pausedJump.filePath, scope: filePatchScope });
  } else if (pendingReveal !== null) {
    if (pendingReveal.scope !== filePatchScope) {
      setPendingReveal(null);
    } else if (!lazySource || readyFilePaths.has(pendingReveal.filePath)) {
      const loaded = codeViewFiles.filter(
        (candidate) => candidate.filePath === pendingReveal.filePath,
      );
      setPendingReveal(null);
      if (loaded.length > 0) {
        unfoldDiffFiles(loaded.map((candidate) => candidate.fileKey));
        requestTreeReveal(loaded[0]!.fileKey);
      }
    }
  }
  const revealDiffFile = useCallback(
    (filePath: string) => {
      const index = renderableFileEntries.findIndex(
        (candidate) => resolveFileDiffPath(candidate.fileDiff) === filePath,
      );
      const file = renderableFileEntries[index];
      if (!file) return;
      codeViewScroll.discard();
      // A type change renders two blocks but takes only one place in the list from Git.
      const place = new Set(
        renderableFileEntries
          .slice(0, index)
          .map((candidate) => resolveFileDiffPath(candidate.fileDiff)),
      ).size;
      if (lazySource && remainingFileCount > 0 && place >= settledFileCount) {
        setPausedJump({ view: treeRevealScope, scope: filePatchScope, filePath });
      } else if (autoLoadPaused) {
        setPausedJump(null);
      }
      if (lazySource && !readyFilePaths.has(filePath)) {
        requestFile(filePath);
        setPendingReveal({ filePath, scope: filePatchScope });
        return;
      }
      const loaded = codeViewFiles.filter((candidate) => candidate.filePath === filePath);
      const targetKeys =
        loaded.length > 0 ? loaded.map((candidate) => candidate.fileKey) : [file.fileKey];
      unfoldDiffFiles(targetKeys);
      setPendingReveal(null);
      requestTreeReveal(targetKeys[0]!);
    },
    [
      renderableFileEntries,
      codeViewScroll,
      lazySource,
      remainingFileCount,
      settledFileCount,
      filePatchScope,
      treeRevealScope,
      autoLoadPaused,
      readyFilePaths,
      requestFile,
      codeViewFiles,
      unfoldDiffFiles,
      requestTreeReveal,
    ],
  );

  const externalRevealRef = useRef<{ cache: string; key: string } | null>(null);
  useEffect(() => {
    if (!lazySource || !selectedFilePath || shownSelections.has(diffSelection)) return;
    const key = `${selectedFilePath}:${selectedFileRevealRequestId}`;
    if (
      externalRevealRef.current?.cache === filePatchScope &&
      externalRevealRef.current.key === key
    )
      return;
    externalRevealRef.current = { cache: filePatchScope, key };
    revealDiffFile(selectedFilePath);
  }, [
    diffSelection,
    lazySource,
    selectedFilePath,
    selectedFileRevealRequestId,
    filePatchScope,
    revealDiffFile,
  ]);
  const openDiffFile = useCallback(
    (filePath: string) => {
      openDiffFilePrimaryAction({
        threadRef: routeThreadRef,
        filePath,
        activeCwd,
        repositoryRoot: activeRepositoryRoot,
        openInEditor: (targetPath) => {
          void (async () => {
            const result = await openInPreferredEditor(targetPath);
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              console.warn("Failed to open diff file in editor.", {
                operation: "open-diff-file",
                ...(routeThreadRef
                  ? {
                      environmentId: routeThreadRef.environmentId,
                      threadId: routeThreadRef.threadId,
                    }
                  : {}),
                ...safeErrorLogAttributes(squashAtomCommandFailure(result)),
              });
            }
          })();
        },
      });
    },
    [activeCwd, activeRepositoryRoot, openInPreferredEditor, routeThreadRef],
  );
  const toggleDiffFileCollapsed = useCallback(
    (fileKey: string) =>
      setCollapsedDiffFiles((folded) => {
        const next = new Set(folded);
        if (!next.delete(fileKey)) next.add(fileKey);
        return next;
      }),
    [setCollapsedDiffFiles],
  );

  // Once per request: after that the reader's own place counts, also when the chat is opened again.
  useEffect(() => {
    if (!selectedDiffFileKey || !codeView?.getInstance() || shownSelections.has(diffSelection))
      return;
    shownSelections.add(diffSelection);
    // The request replaces any position still waiting to be restored.
    codeViewScroll.discard();
    if (!unfoldedSelections.has(diffSelection)) unfoldDiffFile(selectedDiffFileKey);
    unfoldedSelections.add(diffSelection);
    codeView.scrollTo({ type: "item", id: selectedDiffFileKey, align: "start" });
  }, [
    codeView,
    codeViewMountKey,
    codeViewScroll,
    diffSelection,
    selectedDiffFileKey,
    unfoldDiffFile,
  ]);

  const toggleDiffFileCollapse = useCallback(() => {
    codeViewScroll.discard();
    shownSelections.delete(diffSelection);
    setCodeViewRevision((current) => current + 1);
    setCollapsedDiffFiles((folded) => toggleAllDiffFiles(diffFileKeys, folded));
  }, [codeViewScroll, diffFileKeys, diffSelection, setCollapsedDiffFiles]);

  const selectTurn = (runId: RunId) => {
    if (!routeThreadRef) return;
    useDiffPanelStore.getState().selectTurn(routeThreadRef, runId);
  };
  const selectGitScope = (scope: "branch" | "unstaged") => {
    if (!routeThreadRef) return;
    useDiffPanelStore.getState().selectGitScope(routeThreadRef, scope);
  };
  const selectBranchBaseRef = (baseRef: string | null) => {
    if (!routeThreadRef) return;
    useDiffPanelStore.getState().selectBranchBaseRef(routeThreadRef, baseRef);
  };
  // Latest follows new checkpoints. A numbered turn stays pinned to its run.
  const selectedTurnValue = selectedTurn && !reviewing ? `turn:${selectedTurn.runId}` : "";
  const selectedScopeValue = diffSelection.kind === "turn" ? selectedTurnValue : diffSelection.kind;
  const selectScopeValue = (value: string) => {
    if (value === "unstaged" || value === "branch") {
      selectGitScope(value);
    } else if (value === "review" && routeThreadRef) {
      useDiffPanelStore.getState().selectReview(routeThreadRef);
    } else if (value === "latest") {
      if (routeThreadRef && newestRunId)
        useDiffPanelStore.getState().selectLatestTurn(routeThreadRef);
    } else {
      const turn = orderedTurnDiffSummaries.find((summary) => `turn:${summary.runId}` === value);
      if (turn) selectTurn(turn.runId);
    }
  };

  const undoReview = () => {
    if (routeThreadRef) useDiffPanelStore.getState().undoReviewMark(routeThreadRef);
  };
  const clearReview = () => {
    if (routeThreadRef) useDiffPanelStore.getState().clearReviewMark(routeThreadRef);
  };
  const markLabel = `Mark through turn ${selectedCheckpointTurnCount} as reviewed`;
  const markTitle =
    selectedCheckpointRange &&
    reviewActionTitle(selectedCheckpointRange.toTurnCount, markedThrough, reviewing, true);
  // "Mark reviewed up to here" needs more room before it runs into the counts beside it.
  const longMarkTitle = Boolean(markTitle && markTitle !== "Mark reviewed");
  const headerRow = (
    <>
      <div className="flex min-w-0 flex-1 items-center gap-2 [-webkit-app-region:no-drag]">
        <DropdownMenu>
          <DropdownMenuTrigger
            render={<Button size="compact" variant="secondary" />}
            className="max-w-full"
            aria-label={`Diff scope: ${selectedScopeLabel}`}
          >
            <span className="truncate">{selectedScopeLabel}</span>
            <ChevronDownIcon className="size-3.5 shrink-0 opacity-70" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            <DropdownMenuRadioGroup value={selectedScopeValue} onValueChange={selectScopeValue}>
              <DropdownMenuRadioItem value="branch" closeOnClick>
                <span>Changes</span>
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="unstaged" closeOnClick>
                <span>Uncommitted</span>
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="latest" closeOnClick>
                <span>Latest turn</span>
              </DropdownMenuRadioItem>
              {newestRunId || reviewed ? (
                <DropdownMenuRadioItem
                  value="review"
                  closeOnClick
                  onClick={() => {
                    if (reviewing) selectScopeValue("review");
                  }}
                >
                  {reviewed ? `Since review · Turn ${markedThrough}` : "All turns"}
                </DropdownMenuRadioItem>
              ) : null}
            </DropdownMenuRadioGroup>
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>Turn</DropdownMenuSubTrigger>
              <DropdownMenuSubContent>
                <DropdownMenuRadioGroup value={selectedTurnValue} onValueChange={selectScopeValue}>
                  {orderedTurnDiffSummaries.map((summary) => {
                    const turnCount =
                      summary.checkpointTurnCount ??
                      inferredCheckpointTurnCountByRunId[summary.runId] ??
                      "?";
                    return (
                      <DropdownMenuRadioItem
                        key={summary.runId}
                        value={`turn:${summary.runId}`}
                        closeOnClick
                      >
                        <span className="flex items-center gap-2">
                          <span>Turn {turnCount}</span>
                          <span className="ml-auto text-xs tabular-nums text-muted-foreground">
                            {formatShortTimestamp(summary.completedAt, settings.timestampFormat)}
                          </span>
                        </span>
                      </DropdownMenuRadioItem>
                    );
                  })}
                </DropdownMenuRadioGroup>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
            {reviewed ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem onClick={undoReview} disabled={draftEnd !== null}>
                  Undo review mark
                </DropdownMenuItem>
                <DropdownMenuItem onClick={clearReview} disabled={draftEnd !== null}>
                  Clear review mark
                </DropdownMenuItem>
              </>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
        {routeThreadRef &&
        selectedTurn?.status === "ready" &&
        selectedCheckpointRange &&
        selectedCheckpointRange.toTurnCount > markedThrough &&
        hasResolvedPatch &&
        !selectedPatchError ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant="ghost-muted"
                  size="compact"
                  aria-label={markLabel}
                  disabled={draftEnd !== null || isWritingComment || isLoadingSelectedPatch}
                  onClick={(event) => {
                    if (event.detail > 1) return;
                    useDiffPanelStore
                      .getState()
                      .selectReview(
                        routeThreadRef,
                        range?.end?.turnCount === selectedCheckpointRange.toTurnCount
                          ? range.end
                          : reviewMarkAt(turnDiffSummaries, selectedCheckpointRange.toTurnCount),
                      );
                  }}
                />
              }
            >
              <CheckIcon />
              <span
                className={cn(
                  "hidden",
                  longMarkTitle ? "@min-[33rem]/diff-head:inline" : "@min-[30rem]/diff-head:inline",
                )}
              >
                {markTitle}
              </span>
            </TooltipTrigger>
            <TooltipPopup>{markLabel}</TooltipPopup>
          </Tooltip>
        ) : null}
        {gitScope && selectedGitScope === "branch" && comparisonBaseRef && (
          <div
            className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden text-xs text-muted-foreground"
            role="group"
            aria-label={`Comparing ${headLabel} against ${baseLabel}`}
          >
            <Tooltip>
              {/* Gives way first, so a short target such as "main" stays whole. */}
              <TooltipTrigger render={<span className="min-w-0 max-w-40 shrink truncate" />}>
                {headLabel}
              </TooltipTrigger>
              <TooltipPopup side="top">{`${headLabel} → ${baseLabel}`}</TooltipPopup>
            </Tooltip>
            <ArrowRightIcon aria-hidden="true" className="size-3 shrink-0 opacity-60" />
            <Combobox
              items={baseRefItems}
              filteredItems={filteredBaseRefItems}
              value={selectedBaseRef ?? AUTOMATIC_BASE_REF}
              onOpenChange={(open) => {
                setBaseRefPickerOpen(open);
                if (!open) setBaseRefQuery("");
              }}
              onValueChange={(value) => {
                if (!value) return;
                selectBranchBaseRef(value === AUTOMATIC_BASE_REF ? null : value);
              }}
            >
              <ComboboxTrigger
                render={<Button variant="ghost-muted" size="compact" />}
                className="max-w-[min(11rem,65%)] min-w-0 shrink-0 overflow-hidden"
                title={baseLabel ?? undefined}
                aria-label={`Change comparison target. Currently ${baseLabel}`}
              >
                <span className="min-w-0 truncate">{baseLabel}</span>
                <ChevronDownIcon className="size-3.5 shrink-0 opacity-70" />
              </ComboboxTrigger>
              <ComboboxPopup
                aria-label="Comparison targets"
                align="start"
                className="w-72 min-w-0 max-w-[calc(100vw-1rem)] overflow-hidden"
              >
                <ComboboxSearchInput
                  placeholder="Search branches…"
                  value={baseRefQuery}
                  onChange={(event) => setBaseRefQuery(event.target.value)}
                />
                <div className="grid shrink-0 grid-cols-[1rem_minmax(0,1fr)] items-center gap-2 border-b border-border/70 ps-3 pe-6.5 pt-2 pb-1.5 font-medium text-2xs text-muted-foreground">
                  <span aria-hidden="true" />
                  <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_2rem] items-center">
                    <span>Branch</span>
                    <span className="text-right">Remote</span>
                  </div>
                </div>
                <ComboboxEmpty>
                  {loadingBaseRefs
                    ? "Loading branches…"
                    : !baseRefsError && "No matching branches."}
                </ComboboxEmpty>
                <ComboboxList className="max-h-64 min-w-0 overflow-x-hidden">
                  <ComboboxItem
                    className="w-full min-w-0 grid-cols-[1rem_minmax(0,1fr)]"
                    value={AUTOMATIC_BASE_REF}
                  >
                    <span className="block min-w-0 truncate">Automatic</span>
                  </ComboboxItem>
                  {baseRefChoices.map((choice) => {
                    const item = valueForBaseRefChoice(choice);
                    const hasBoth = choice.local !== null && choice.remote !== null;
                    const useRemote = choice.remote?.name === item;
                    const branchLabel = privateLabel("Branch", item, choice.label);
                    return (
                      <ComboboxItem
                        key={choice.id}
                        className="w-full min-w-0 grid-cols-[1rem_minmax(0,1fr)]"
                        value={item}
                      >
                        <div className="grid w-full min-w-0 grid-cols-[minmax(0,1fr)_2rem] items-center overflow-hidden">
                          <span className="block min-w-0 truncate pe-2">{branchLabel}</span>
                          {hasBoth ? (
                            <div
                              className="flex justify-end"
                              onClick={(event) => event.stopPropagation()}
                              onPointerDown={(event) => event.stopPropagation()}
                            >
                              <Switch
                                aria-label={`Use remote version of ${branchLabel}`}
                                checked={useRemote}
                                className="[--thumb-size:--spacing(3)]"
                                onCheckedChange={(checked) => {
                                  const nextRef = checked
                                    ? choice.remote?.name
                                    : choice.local?.name;
                                  if (nextRef) selectBranchBaseRef(nextRef);
                                }}
                              />
                            </div>
                          ) : choice.remote ? (
                            <Tooltip>
                              <TooltipTrigger
                                render={
                                  <span className="flex justify-end text-muted-foreground">
                                    <CheckIcon
                                      role="img"
                                      aria-label="Remote only"
                                      className="size-3"
                                    />
                                  </span>
                                }
                              />
                              <TooltipPopup side="top">Remote only</TooltipPopup>
                            </Tooltip>
                          ) : null}
                        </div>
                      </ComboboxItem>
                    );
                  })}
                </ComboboxList>
                {baseRefsError && <ComboboxStatus>{baseRefsError}</ComboboxStatus>}
              </ComboboxPopup>
            </Combobox>
          </div>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1 [-webkit-app-region:no-drag]">
        {codeViewFiles.length > 0 || (!selectedTurn && selectedGitSource?.files?.length) ? (
          <DiffStatLabel
            additions={diffLineStat.additions}
            deletions={diffLineStat.deletions}
            // Narrow panels give the space to the scope name ("Changes") instead.
            className={cn(
              "mr-1.5 hidden text-2xs tabular-nums",
              longMarkTitle
                ? "@min-[40rem]/diff-head:inline-flex"
                : "@min-[32rem]/diff-head:inline-flex",
            )}
            layout="inline"
          />
        ) : null}
        {canRefreshGitDiff && (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  aria-label={isRefreshingDiff ? "Refreshing diff" : "Refresh diff"}
                  onClick={refreshDiffFromUserAction}
                />
              }
            >
              <RefreshIcon size="sm" refreshing={isRefreshingDiff} />
            </TooltipTrigger>
            <TooltipPopup side="top">
              {isRefreshingDiff ? "Refreshing diff…" : "Refresh diff"}
            </TooltipPopup>
          </Tooltip>
        )}
        {diffFileKeys.length > 0 && (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  aria-label={allDiffFilesCollapsed ? "Expand all files" : "Collapse all files"}
                  onClick={toggleDiffFileCollapse}
                />
              }
            >
              <MorphIcon
                className="size-3.5"
                icon={allDiffFilesCollapsed ? ChevronsUpDown : ChevronsDownUp}
              />
            </TooltipTrigger>
            <TooltipPopup side="top">
              {allDiffFilesCollapsed ? "Expand all files" : "Collapse all files"}
            </TooltipPopup>
          </Tooltip>
        )}
        {(canRefreshGitDiff || diffFileKeys.length > 0) && (
          <span aria-hidden className="mx-0.5 h-3.5 w-px shrink-0 bg-border/60" />
        )}
        <ToggleGroup
          aria-label="Diff layout"
          className="shrink-0"
          variant="segmented"
          value={[diffLayout]}
          onValueChange={(value) => {
            const next = value[0];
            if (next === "stacked" || next === "split") {
              updateClientSettings({ diffLayout: next });
            }
          }}
        >
          <Toggle aria-label="Stacked diff view" value="stacked">
            <Rows3Icon className="size-3.5" />
          </Toggle>
          <Toggle aria-label="Split diff view" value="split">
            <Columns2Icon className="size-3.5" />
          </Toggle>
        </ToggleGroup>
        <Tooltip>
          <TooltipTrigger
            render={
              <Toggle
                aria-label={wordWrap ? "Disable diff line wrapping" : "Enable diff line wrapping"}
                variant="ghost"
                size="compact"
                pressed={wordWrap}
                onPressedChange={(pressed) => {
                  setWordWrap(Boolean(pressed));
                }}
              />
            }
          >
            <TextWrapIcon className="size-3.5" />
          </TooltipTrigger>
          <TooltipPopup side="top">
            {wordWrap ? "Disable line wrapping" : "Enable line wrapping"}
          </TooltipPopup>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger
            render={
              <Toggle
                aria-label={
                  diffIgnoreWhitespace ? "Show whitespace changes" : "Hide whitespace changes"
                }
                variant="ghost"
                size="compact"
                pressed={diffIgnoreWhitespace}
                onPressedChange={(pressed) => {
                  setDiffIgnoreWhitespace(Boolean(pressed));
                }}
              />
            }
          >
            <PilcrowIcon className="size-3.5" />
          </TooltipTrigger>
          <TooltipPopup side="top">
            {diffIgnoreWhitespace ? "Show whitespace changes" : "Hide whitespace changes"}
          </TooltipPopup>
        </Tooltip>
        {diffFileKeys.length > 0 && (
          <Tooltip>
            <TooltipTrigger
              render={
                <Toggle
                  aria-label={fileTreeOpen ? "Hide file tree" : "Show file tree"}
                  variant="ghost"
                  size="compact"
                  pressed={fileTreeOpen}
                  onPressedChange={(pressed) => setFileTreeOpen(Boolean(pressed))}
                />
              }
            >
              <FolderTreeIcon className="size-3.5" />
            </TooltipTrigger>
            <TooltipPopup side="top">
              {fileTreeOpen ? "Hide file tree" : "Show file tree"}
            </TooltipPopup>
          </Tooltip>
        )}
      </div>
    </>
  );

  return (
    <DiffPanelShell mode={mode} header={headerRow}>
      {reviewSaveFailed && !gitScope ? (
        <p role="alert" className="px-3 py-1 text-xs text-destructive">
          Could not save the review mark on this computer. Try again.
        </p>
      ) : null}
      {!activeThread ? (
        <div className="flex flex-1 items-center justify-center px-5 text-center text-xs text-muted-foreground">
          Select a chat to inspect turn diffs.
        </div>
      ) : !isGitRepo ? (
        <div className="flex flex-1 items-center justify-center px-5 text-center text-xs text-muted-foreground">
          Turn diffs are unavailable because this project is not a git repository.
        </div>
      ) : (reviewMarkGone || caughtUp) && !isWritingComment ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-1 px-5 text-center text-xs text-muted-foreground">
          {range?.message}
          <Button variant="ghost" size="compact" onClick={undoReview}>
            Undo
          </Button>
        </div>
      ) : !gitScope && orderedTurnDiffSummaries.length === 0 && !isWritingComment ? (
        <div className="flex flex-1 items-center justify-center px-5 text-center text-xs text-muted-foreground">
          No completed turns yet.
        </div>
      ) : gitScope && !canReadFiles ? (
        fileAccess.isPending ? (
          <DiffPanelLoadingState label="Checking file access…" />
        ) : (
          <div className="flex flex-1 items-center justify-center px-5 text-center text-xs text-muted-foreground">
            {fileAccess.error ?? "This connection cannot read local diffs."}
          </div>
        )
      ) : (
        <>
          <div className="@container/changes flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background">
            {isSelectedPatchTruncated && !lazySource && (
              <p className="shrink-0 border-b border-border/70 bg-muted/40 px-3 py-1.5 text-2xs text-muted-foreground">
                This preview exceeds the size limit. Changes shown are incomplete.
                {selectedGitSource?.files ? " Totals include all changes." : ""}
              </p>
            )}
            {!selectedTurn && branchDiffPreview.error && branchDiffPreview.data !== null ? (
              <RefreshFailedNotice error={branchDiffPreview.error} />
            ) : selectedPatchError && !renderablePatch ? (
              <div className="px-3">
                <p className="mb-2 text-2xs text-error/80">{selectedPatchError}</p>
              </div>
            ) : null}
            {!renderablePatch && !lazySource && !isWritingComment ? (
              isLoadingSelectedPatch ? (
                <DiffPanelLoadingState
                  label={
                    selectedTurn
                      ? "Loading checkpoint diff…"
                      : selectedGitScope === "unstaged"
                        ? "Loading uncommitted changes…"
                        : "Loading changes…"
                  }
                />
              ) : (
                <div className="flex h-full items-center justify-center px-3 py-2 text-xs text-muted-foreground">
                  {whitespaceOnlyNote ?? (
                    <p>
                      {hasNoNetChanges
                        ? "No net changes in this selection."
                        : "No patch available for this selection."}
                    </p>
                  )}
                </div>
              )
            ) : lazySource || isWritingComment || renderablePatch?.kind === "files" ? (
              <div className="flex min-h-0 flex-1 flex-col-reverse overflow-hidden @min-[48rem]/changes:flex-row">
                <div
                  className="min-h-0 min-w-0 flex-1"
                  onClickCapture={(event) => {
                    const composedPath = event.nativeEvent.composedPath?.() ?? [];
                    for (const node of composedPath) {
                      if (!(node instanceof HTMLElement)) continue;
                      // Header controls keep their own actions. In particular, the chevron must
                      // not also trigger the row handler or the two toggles cancel each other.
                      if (node instanceof HTMLButtonElement || node instanceof HTMLAnchorElement) {
                        return;
                      }
                    }
                    const title = composedPath.find(
                      (node): node is HTMLElement =>
                        node instanceof HTMLElement && node.hasAttribute("data-title"),
                    );
                    const header = composedPath.find(
                      (node): node is HTMLElement =>
                        node instanceof HTMLElement && node.hasAttribute("data-diffs-header"),
                    );
                    const filePath =
                      title?.dataset.filePath ??
                      (title ?? header?.querySelector("[data-title]"))?.textContent;
                    if (!filePath) return;
                    const file = codeViewFiles.find((candidate) => candidate.filePath === filePath);
                    const fileKey = file?.fileDiff.hunks.length ? file.fileKey : undefined;
                    // The filename remains the explicit "open in editor" affordance, once its
                    // changes can be seen: a folded file unfolds first.
                    if (title && !(fileKey && collapsedDiffFileKeys.has(fileKey))) {
                      openDiffFile(filePath);
                    } else if (fileKey) {
                      toggleDiffFileCollapsed(fileKey);
                    }
                  }}
                  onContextMenuCapture={(event) => {
                    const composedPath = event.nativeEvent.composedPath?.() ?? [];
                    const title = composedPath.find(
                      (node): node is HTMLElement =>
                        node instanceof HTMLElement && node.hasAttribute("data-title"),
                    );
                    const filePath = title?.dataset.filePath ?? title?.textContent?.trim();
                    if (!filePath) return;
                    event.preventDefault();
                    onFileContextMenu(
                      {
                        environmentId: activeThread?.environmentId ?? null,
                        threadId: activeThread?.id,
                        filePath,
                        workspaceRoot: activeCwd,
                        repositoryRoot: activeRepositoryRoot,
                      },
                      event,
                    );
                  }}
                >
                  <AnnotatableCodeView
                    key={collapseScopeKey ?? reviewSectionId}
                    scopeKey={collapseScopeKey ?? reviewSectionId}
                    viewerRef={attachCodeView}
                    onScroll={codeViewScroll.onScroll}
                    codeViewKey={`${codeViewMountKey}:${lazySource ? filePatchScope : "preview"}`}
                    className="h-full min-h-0 overflow-auto"
                    files={codeViewFiles}
                    renderCodeViewFooter={renderCodeViewFooter}
                    sectionId={reviewSectionId}
                    sectionTitle={reviewSectionTitle}
                    composerDraftTarget={composerDraftTarget}
                    renderHeaderFilenameSuffix={(fileDiff) => {
                      const path = resolveFileDiffPath(fileDiff);
                      const state = fileStates.get(path);
                      return (
                        <DiffFileHeaderSuffix
                          filePath={path}
                          hasStat={fileStats.has(path)}
                          error={state?.error ?? false}
                          truncated={state?.truncated ?? false}
                          onRetry={retry}
                        />
                      );
                    }}
                    renderHeaderMetadata={(fileDiff) => {
                      const path = resolveFileDiffPath(fileDiff);
                      const total = fileStats.get(path);
                      const stat = total && {
                        additions: fileDiff.type === "deleted" ? 0 : total.additions,
                        deletions: fileDiff.type === "new" ? 0 : total.deletions,
                      };
                      const modeChange = describeFileModeChange(fileDiff);
                      const noHunkSummary = describeFileDiffWithoutHunks(fileDiff);
                      return (
                        <>
                          {conflictedPaths.has(path) ? (
                            <span className="text-2xs text-warning-foreground">Conflict</span>
                          ) : null}
                          {modeChange ? (
                            <span className="text-2xs text-muted-foreground">{modeChange}</span>
                          ) : null}
                          {noHunkSummary ? (
                            <span className="text-2xs text-muted-foreground">{noHunkSummary}</span>
                          ) : null}
                          {stat && hasNonZeroStat(stat) ? (
                            <DiffStatLabel additions={stat.additions} deletions={stat.deletions} />
                          ) : null}
                        </>
                      );
                    }}
                    {...(lazySource
                      ? {
                          unsafeCSSExtra:
                            "[data-additions-count], [data-deletions-count] { display: none; }",
                        }
                      : {})}
                    onRevealSearchMatch={unfoldDiffFile}
                    renderHeaderPrefix={(fileDiff, fileKey) => {
                      const unavailable =
                        fileDiff.cacheKey?.endsWith(":pending") === true ||
                        fileDiff.hunks.length === 0;
                      return (
                        <DiffFileCollapseToggle
                          filePath={privateLabel(
                            "File",
                            resolveFileDiffPath(fileDiff),
                            resolveFileDiffPath(fileDiff),
                          )}
                          fileKey={fileKey}
                          collapsed={unavailable || collapsedDiffFileKeys.has(fileKey)}
                          unavailable={unavailable}
                          iconClassName={getDiffCollapseIconClassName(fileDiff)}
                          onToggle={toggleDiffFileCollapsed}
                        />
                      );
                    }}
                    options={{
                      diffStyle: diffLayout === "split" ? "split" : "unified",
                      lineDiffType: "none",
                      overflow: wordWrap ? "wrap" : "scroll",
                      theme: resolveDiffThemeName(resolvedTheme),
                      preferredHighlighter: PREFERRED_HIGHLIGHTER,
                      themeType: resolvedTheme as DiffThemeType,
                      stickyHeaders: true,
                      onPostRender: codeViewScroll.flush,
                      ...(loadTurnNotebook && { loadNotebook: loadTurnNotebook }),
                      ...(currentLoadDiffFiles ? { loadDiffFiles } : {}),
                    }}
                  />
                </div>
                {fileTreeOpen ? (
                  <aside className="flex min-h-0 min-w-0 shrink-0 basis-[38%] border-b border-border @min-[48rem]/changes:basis-[min(22rem,40%)] @min-[48rem]/changes:border-b-0 @min-[48rem]/changes:border-l @min-[48rem]/changes:border-border/60">
                    <DiffFileTree
                      searchable
                      ariaLabel={`${reviewSectionTitle} files`}
                      entries={fileTreeEntries}
                      // The chat's and not the scope's: what is closed stays so in all its diffs.
                      foldersKey={`diff:${threadScopeKey}`}
                      selectedPath={selectedFilePath}
                      revealRequest={diffSelection}
                      onSelectFile={revealDiffFile}
                    />
                  </aside>
                ) : null}
              </div>
            ) : (
              <div className="min-h-0 flex-1 overflow-auto p-2">
                <div className="space-y-2">
                  <p className="text-2xs text-muted-foreground">
                    {renderablePatch?.kind === "raw" ? renderablePatch.reason : null}
                  </p>
                  <pre
                    className={cn(
                      "max-h-[72vh] rounded-md border border-border/70 bg-background/70 p-3 font-mono text-2xs leading-relaxed text-muted-foreground/90",
                      wordWrap
                        ? "overflow-auto whitespace-pre-wrap wrap-break-word"
                        : "overflow-auto",
                    )}
                  >
                    {renderablePatch?.kind === "raw" ? renderablePatch.text : null}
                  </pre>
                </div>
              </div>
            )}
            {gitActionsVisible &&
            gitScope &&
            isGitRepo &&
            activeCwd &&
            routeThreadRef &&
            selectedGitSource?.files?.length ? (
              <div className="shrink-0 border-t border-border/60 p-1">
                <PopupPortalRef value={gitPortalRef}>
                  <GitActionsControl
                    displayMode="panel"
                    showsChanges={false}
                    gitCwd={activeCwd}
                    activeThreadRef={routeThreadRef}
                    {...(onComposerFocusRequest ? { onComposerFocusRequest } : {})}
                  />
                </PopupPortalRef>
              </div>
            ) : null}
          </div>
        </>
      )}
    </DiffPanelShell>
  );
}
