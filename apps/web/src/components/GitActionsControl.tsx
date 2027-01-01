import { usePrivacyLabel, usePrivacyMode } from "~/hooks/usePrivacyMode";
import { copyHiddenField } from "~/lib/copyHiddenField";
import { ThreadDetailsControl } from "./chat/ThreadDetailsControl";
import { useAtomValue } from "@effect/atom-react";
import { prepareDiffPanel } from "./chat/lazyPanels";
import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
  SourceControlProviderKind,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import {
  commitMessageError,
  divergedBranchPrompt,
  gitFailureDescription,
  trackHookOutput,
} from "@t3tools/client-runtime/state/vcs";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  GitRunStackedActionResult,
  GitStackedAction,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
  SourceControlCloneProtocol,
  SourceControlProviderDiscoveryItem,
  SourceControlPublishRepositoryResult,
  SourceControlRepositoryVisibility,
  VcsStatusResult,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import * as Option from "effect/Option";
import {
  memo,
  type MouseEvent,
  type ReactElement,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import {
  CheckIcon,
  ChevronDownIcon,
  CloudDownloadIcon,
  CloudUploadIcon,
  FileDiffIcon,
  GitBranchIcon,
  GitBranchPlusIcon,
  XIcon,
  GitCommitIcon,
  InfoIcon,
  LockIcon,
  TriangleAlertIcon,
  Undo2Icon,
  GlobeIcon,
} from "lucide-react";
import { Radio as RadioPrimitive } from "@base-ui/react/radio";
import { RadioGroup } from "~/components/ui/radio-group";
import { Spinner } from "~/components/ui/spinner";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { cn } from "~/lib/utils";
import { create } from "zustand";
import { useKeptWhileClosing } from "~/hooks/useKeptWhileClosing";
import { beforeBranchChange } from "~/lib/branchChangeQuestion";
import { useOpenPrLink } from "~/lib/openPullRequestLink";
import {
  type DefaultBranchConfirmableAction,
  getGitActionDisabledReason,
  gitConfirmationProblem,
  type GitActionIconName,
  requiresDefaultBranchConfirmation,
  resolveDefaultBranchActionDialogCopy,
} from "@t3tools/client-runtime/state/vcs";
import {
  describeGitActionFailure,
  buildMenuItems,
  formatGitActionElapsed,
  GIT_ACTION_SUCCESS_VISIBLE_MS,
  type GitActionProgressPresentation,
  type GitActionMenuItem,
  type GitQuickAction,
  resolveGitActionProgressPresentation,
  resolveGitActionResultToastTiming,
  resolveLiveThreadBranchUpdate,
  resolveAutoFeatureBranchName,
  resolveThreadBranchMetadataPatch,
  mayUndoCommit,
  resolveQuickAction,
  resolveThreadBranchUpdate,
} from "./GitActionsControl.logic";
import { WizardPopup, WizardHeader, WizardSteps, WizardPanel, WizardFooter } from "./ui/wizard";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Group, GroupSeparator } from "~/components/ui/group";
import { Input } from "~/components/ui/input";
import {
  Menu,
  MenuDisabledItem,
  MenuItem,
  MenuItemLabel,
  MenuPopup,
  MenuSub,
  MenuSubTrigger,
  MenuSubPopup,
  MenuTrigger,
} from "~/components/ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { ScrollArea } from "~/components/ui/scroll-area";
import { Textarea } from "~/components/ui/textarea";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { useOpenInPreferredEditor } from "~/editorPreferences";
import {
  useGitStackedAction,
  useSourceControlActionRunning,
  useSourceControlPublishRepositoryAction,
  useVcsInitAction,
  useVcsPullAction,
  useVcsUndoCommitAction,
} from "~/lib/sourceControlActions";
import { readThreadShell, useThreadProjectionPart, useThreadShellPart } from "~/state/entities";
import { readEnvironmentScope, useEnvironmentScope } from "~/state/session";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { sourceControlEnvironment } from "~/state/sourceControl";
import { threadEnvironment } from "~/state/threads";
import { isUnconfirmed } from "@t3tools/client-runtime/state/send-once";
import { toastCommandFailure } from "~/state/commandFailureToast";
import { useAtomCommand } from "~/state/use-atom-command";
import { vcsActionManager, vcsEnvironment } from "~/state/vcs";
import { prepareOnHover } from "~/lib/prepareOnHover";
import { randomUUID } from "~/lib/utils";
import { resolvePathLinkTarget } from "@t3tools/shared/fileLinks";
import { type DraftId, useComposerDraftStore } from "~/composerDraftStore";
import {
  THREAD_DETAILS_PANEL_CHEVRON_CLASS,
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
  THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS,
  THREAD_DETAILS_PANEL_SPLIT_SEPARATOR_CLASS,
} from "./chat/threadDetailsPanelStyles";
import { getSourceControlPresentation, sourceControlIcon } from "~/sourceControlPresentation";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { formatDiffCount, formatDiffSummary } from "@t3tools/client-runtime/diff-count";
import { useOpenLink } from "~/browser/useOpenLink";

const prepareDiffPanelOnHover = prepareOnHover(() => prepareDiffPanel());

interface GitActionsControlProps {
  presentation?: "toolbar" | "menu";
  gitCwd: string | null;
  activeThreadRef: ScopedThreadRef | null;
  draftId?: DraftId;
  /**
   * Opens the thread's own change request beside it. Absent when the thread has no project to
   * place it against, in which case it still opens in the browser.
   */
  onOpenPullRequest?: ((number: number) => void) | undefined;
  displayMode?: "toolbar" | "panel";
  compact?: boolean;
  onOpenChanges?: () => void;
  /** False where the changes themselves stand above. */
  showsChanges?: boolean;
  onComposerFocusRequest?: () => void;
}

interface PendingDefaultBranchAction {
  action: DefaultBranchConfirmableAction;
  branchName: string;
  includesCommit: boolean;
  commitMessage?: string;
  onConfirmed?: () => void;
  filePaths?: string[];
  reviewedPaths?: string[];
}

const hiddenGitError = { description: "Error details hidden." };

// A push headline can include a branch. The second line quotes a subject, PR title or ref.
function hiddenGitSuccess(title: string) {
  return { title: title.startsWith("Pushed ") ? "Pushed" : title, description: "" };
}

type GitActionToastId = ReturnType<typeof toastManager.add>;

/**
 * What failed in each checkout, by title. Such a message stays until it is closed, or until the
 * same fails again or an action there works, since it then speaks of something in the past.
 */
const failureToasts = new Map<string, Map<string, GitActionToastId>>();

function showFailureToast(
  scopeKey: string,
  toast: Parameters<typeof stackedThreadToast>[0] & { readonly title: string },
) {
  const shown = failureToasts.get(scopeKey) ?? new Map<string, GitActionToastId>();
  const earlier = shown.get(toast.title);
  if (earlier !== undefined) toastManager.close(earlier);
  const toastId = toastManager.add(stackedThreadToast(toast));
  failureToasts.set(scopeKey, shown.set(toast.title, toastId));
  return toastId;
}

/** The server never answered, so it may have happened. Kept with the failures of its chat. */
function showUnconfirmedToast(
  scopeKey: string,
  description: string,
  data: Parameters<typeof stackedThreadToast>[0]["data"],
) {
  showFailureToast(scopeKey, {
    type: "warning",
    title: "Could not confirm the change",
    description,
    ...(data ? { data } : {}),
  });
}

function closeFailureToasts(scopeKey: string) {
  for (const toastId of failureToasts.get(scopeKey)?.values() ?? []) toastManager.close(toastId);
  failureToasts.delete(scopeKey);
}

interface CommitDraft {
  readonly message: string;
  /** Null commits every file. Once some are chosen, one that an agent makes meanwhile is not. */
  readonly files: ReadonlySet<string> | null;
  /** The message of a commit that was undone. Unless it is changed, the next commit takes it. */
  readonly undone?: string | undefined;
}

/**
 * Commits being written, by folder: the details they sit in can close with a click beside them.
 * Kept until committed or cancelled: a hook can refuse the commit, a click can miss.
 */
const useCommitDrafts = create<Readonly<Record<string, CommitDraft>>>(() => ({}));

const canIncludeCommit = (action: GitStackedAction | undefined) =>
  action === "commit" || action === "commit_push" || action === "commit_push_pr";

function editCommitDraft(scopeKey: string, change: Partial<CommitDraft>) {
  useCommitDrafts.setState((drafts) => ({
    [scopeKey]: { message: "", files: null, ...drafts[scopeKey], ...change },
  }));
}

interface RunGitActionWithToastInput {
  action: GitStackedAction;
  commitMessage?: string;
  onConfirmed?: () => void;
  onDone?: () => void;
  skipDefaultBranchPrompt?: boolean;
  expectedBranch?: string | null;
  featureBranch?: boolean;
  filePaths?: string[];
  reviewedPaths?: string[];
}

interface InlineGitActionSuccess {
  readonly title: string;
  readonly description: string | null;
  readonly scopeKey: string;
  /** What was known of the folder before. The next step waits until that is news. */
  readonly before: VcsStatusResult | null;
}

const GIT_STATUS_WINDOW_REFRESH_DEBOUNCE_MS = 250;
/** Names a branch for commits that already have their messages; the server names one it commits to. */
const FEATURE_BRANCH_NAME = resolveAutoFeatureBranchName([]);

type RefreshVcsStatus = (target: {
  readonly environmentId: ScopedThreadRef["environmentId"];
  readonly input: { readonly cwd: string };
}) => Promise<unknown>;

function requestVcsStatusRefresh(
  refresh: RefreshVcsStatus,
  environmentId: ScopedThreadRef["environmentId"] | null,
  cwd: string | null,
): void {
  if (environmentId === null || cwd === null) {
    return;
  }
  void refresh({ environmentId, input: { cwd } });
}
const RUNNING_SOURCE_CONTROL_ACTIONS = [
  "runStackedAction",
  "pull",
  "undoCommit",
  "publishRepository",
] as const;

/** Every built-in host, in the order the built-in definitions list them. */
const PUBLISH_PROVIDER_OPTIONS = sourceControlClients.definitions.map((definition) => ({
  value: definition.kind,
  label: definition.pickerLabel,
  description: definition.publishDescription,
  pathPlaceholder: definition.repositoryPathHint,
  definition,
  Icon: sourceControlIcon(definition),
}));

function publishProviderOption(provider: SourceControlProviderKind) {
  return (
    PUBLISH_PROVIDER_OPTIONS.find((option) => option.value === provider) ??
    PUBLISH_PROVIDER_OPTIONS[0]!
  );
}

function getPublishProviderReadiness(input: {
  provider: SourceControlProviderKind;
  sourceControlProviders: ReadonlyArray<SourceControlProviderDiscoveryItem>;
}): { readonly ready: boolean; readonly hint: string | null } {
  const discovered = input.sourceControlProviders.find(
    (provider) => provider.kind === input.provider,
  );
  if (!discovered) {
    return {
      ready: false,
      hint: "Provider status unavailable. Open Settings › Source control and rescan.",
    };
  }
  if (discovered.status !== "available") {
    return { ready: false, hint: discovered.installHint };
  }
  if (discovered.auth.status === "unauthenticated") {
    return {
      ready: false,
      hint:
        Option.getOrNull(discovered.auth.detail) ??
        `${discovered.label} is not authenticated. Open Settings › Source control for setup guidance.`,
    };
  }
  return { ready: true, hint: null };
}

const COMMIT_DIALOG_TITLE = "Commit changes";
const NO_FILES: VcsStatusResult["workingTree"]["files"] = [];

function GitActionItemIcon({
  icon,
  SourceControlIcon,
}: {
  icon: GitActionIconName;
  SourceControlIcon: ReturnType<typeof getSourceControlPresentation>["Icon"];
}) {
  if (icon === "commit") return <GitCommitIcon />;
  if (icon === "push") return <CloudUploadIcon />;
  return <SourceControlIcon />;
}

/** What the button does, shown on hover, where its label alone does not say it. */
function QuickActionHint({ hint, children }: { hint: string | undefined; children: ReactElement }) {
  if (hint === undefined) return children;
  return (
    <Tooltip>
      <TooltipTrigger render={children} />
      <TooltipPopup>{hint}</TooltipPopup>
    </Tooltip>
  );
}

function GitQuickActionIcon({
  quickAction,
  SourceControlIcon,
  className = "size-3.5",
}: {
  quickAction: GitQuickAction;
  className?: string;
  SourceControlIcon: ReturnType<typeof getSourceControlPresentation>["Icon"];
}) {
  if (quickAction.kind === "open_publish") return <CloudUploadIcon className={className} />;
  if (quickAction.kind === "review_commit") return <GitCommitIcon className={className} />;
  if (quickAction.kind === "run_pull") return <CloudDownloadIcon className={className} />;
  if (quickAction.kind === "ask_agent") return <TriangleAlertIcon className={className} />;
  if (quickAction.kind === "run_action") {
    if (quickAction.action === "commit") return <GitCommitIcon className={className} />;
    if (quickAction.action === "push" || quickAction.action === "commit_push") {
      return <CloudUploadIcon className={className} />;
    }
    return <SourceControlIcon className={className} />;
  }
  if (quickAction.label === "Commit") return <GitCommitIcon className={className} />;
  if (quickAction.label === "Push") return <CloudUploadIcon className={className} />;
  return <InfoIcon className={className} />;
}

function GitActionElapsedTime({
  startedAtMs,
  className,
}: {
  startedAtMs: number | null;
  className?: string;
}) {
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (startedAtMs === null) {
      return;
    }

    const intervalId = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1_000);
    return () => window.clearInterval(intervalId);
  }, [startedAtMs]);

  const elapsed = formatGitActionElapsed(startedAtMs, nowMs);
  if (!elapsed) {
    return null;
  }

  // It ticks every second; the step beside it is what a screen reader should say.
  return (
    <p aria-live="off" className={className}>
      {elapsed}
    </p>
  );
}

/** Nothing for a change without a line in it: a new name or mode, or a file that is no text. */
function LineCounts({
  files,
}: {
  files: ReadonlyArray<{ readonly insertions: number; readonly deletions: number }>;
}) {
  const insertions = files.reduce((sum, file) => sum + file.insertions, 0);
  const deletions = files.reduce((sum, file) => sum + file.deletions, 0);
  if (insertions === 0 && deletions === 0) return null;
  // Git status lists untracked paths with zero counts. Only tracked files contribute lines.
  const mayIncludeUntracked = files.some((file) => !file.insertions && !file.deletions);
  return (
    <>
      {mayIncludeUntracked && (
        <span className="me-2 font-sans text-muted-foreground">Tracked lines</span>
      )}
      <span className="text-diff-addition">+{formatDiffCount(insertions)}</span>
      <span className="text-muted-foreground"> / </span>
      <span className="text-diff-deletion">-{formatDiffCount(deletions)}</span>
    </>
  );
}

/** Git can list a new folder as one path and a renamed file as two. */
function workingTreeCount(paths: VcsStatusResult["workingTree"]["files"], renames = 0) {
  const folders = paths.reduce((count, file) => count + Number(file.path.endsWith("/")), 0);
  const files = paths.length - folders - renames;
  const fileCount = `${files.toLocaleString()} ${files === 1 ? "file" : "files"}`;
  const folderCount = `${folders.toLocaleString()} ${folders === 1 ? "folder" : "folders"}`;
  const count = !folders ? fileCount : files ? `${fileCount} · ${folderCount}` : folderCount;
  return renames ? `${count} · ${renames.toLocaleString()} renamed` : count;
}

function commitSelectionCount(
  files: VcsStatusResult["workingTree"]["files"],
  checked: ReadonlySet<string>,
  renames: number,
) {
  let selected = checked.size;
  let total = files.length;
  if (renames) {
    for (const { path, renamedFrom } of files) {
      if (!renamedFrom) continue;
      // With just one side picked, the selection only makes sense in paths.
      if (checked.has(path) !== checked.has(renamedFrom)) {
        return `${checked.size} of ${files.length} paths selected`;
      }
      total--;
      if (checked.has(path)) selected--;
    }
  }
  return `${selected} of ${total} selected`;
}

/** Kept apart from the message: thousands of rows must not be drawn again for each letter. */
const CommitFiles = memo(function CommitFiles({
  files,
  renames,
  selected,
  onSelect,
  onOpen,
}: {
  files: VcsStatusResult["workingTree"]["files"];
  renames: number;
  selected: VcsStatusResult["workingTree"]["files"];
  onSelect: (paths: ReadonlySet<string> | null) => void;
  onOpen: ((path: string) => void) | null;
}) {
  const label = usePrivacyLabel();
  const [editing, setEditing] = useState(false);
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  const shown = needle ? files.filter((file) => file.path.toLowerCase().includes(needle)) : files;
  const checked = new Set(selected.map((file) => file.path));
  const selectionCount = commitSelectionCount(files, checked, renames);
  const allShown = shown.length > 0 && shown.every((file) => checked.has(file.path));
  const toggle = (paths: typeof files, include: boolean) => {
    const next = new Set(checked);
    for (const file of paths) {
      if (include) next.add(file.path);
      else next.delete(file.path);
    }
    onSelect(next);
  };

  return (
    <div className="space-y-2">
      <div className="flex min-h-7 flex-wrap items-center gap-2 text-xs">
        {editing && (
          <Checkbox
            aria-label={needle ? "Matching files" : "All files"}
            disabled={shown.length === 0}
            checked={allShown}
            indeterminate={!allShown && shown.some((file) => checked.has(file.path))}
            onCheckedChange={() => {
              // Only an explicit choice of all files includes new arrivals.
              if (!needle && !allShown) onSelect(null);
              else toggle(shown, !allShown);
            }}
          />
        )}
        <span className="font-medium tabular-nums">
          {needle
            ? `${shown.length} matching`
            : selected.length === files.length
              ? workingTreeCount(files, renames)
              : selectionCount}
        </span>
        {files.length > 0 && (
          <Button variant="ghost" size="xs" onClick={() => setEditing(!editing)}>
            {editing ? "Done" : "Edit"}
          </Button>
        )}
        {(files.length > 8 || query.length > 0) && (
          <div className="flex min-w-28 flex-1 items-center gap-1 sm:max-w-56">
            <Input
              size="sm"
              type="search"
              placeholder="Filter files"
              aria-label="Filter files"
              spellCheck={false}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== "Escape" || !query || event.nativeEvent.isComposing) return;
                event.stopPropagation();
                event.preventDefault();
                setQuery("");
              }}
            />
            {query && (
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label="Clear filter"
                onClick={() => setQuery("")}
              >
                <XIcon className="size-3.5" />
              </Button>
            )}
          </div>
        )}
        <div className="ms-auto flex items-center gap-3 tabular-nums">
          {needle && <span>{selectionCount}</span>}
          <span className="font-mono">
            <LineCounts files={selected} />
          </span>
        </div>
      </div>
      {files.length > 0 && (
        <div className="border-y border-border/60">
          <ScrollArea
            className="h-auto max-h-[min(26rem,46dvh)]"
            // Keep the field under the pointer as the list narrows.
            style={{ minHeight: `min(${files.length * 1.5}rem, 26rem, 46dvh)` }}
          >
            {shown.length === 0 && (
              <p className="py-5 text-center text-sm text-muted-foreground">No matching files</p>
            )}
            {shown.map((file) => {
              const included = checked.has(file.path);
              const path = label(file.path.endsWith("/") ? "Folder" : "File", file.path, file.path);
              // Git names a new folder once, with a slash at its end.
              const slash = path.lastIndexOf("/", path.length - 2);
              return (
                <div
                  key={file.path}
                  className="flex min-w-0 items-center gap-2 rounded-md hover:bg-accent/50"
                >
                  {editing && (
                    <Checkbox
                      aria-label={path}
                      checked={included}
                      onCheckedChange={() => toggle([file], !included)}
                    />
                  )}
                  <button
                    type="button"
                    className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 rounded-md py-1 pe-2 text-left text-xs outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_7rem]"
                    disabled={!onOpen}
                    aria-label={`Open ${path} in editor`}
                    onClick={() => onOpen?.(file.path)}
                  >
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <bdi
                            className={cn(
                              "font-medium whitespace-pre-wrap wrap-anywhere",
                              !included && "text-muted-foreground",
                            )}
                          />
                        }
                      >
                        {path.slice(slash + 1)}
                      </TooltipTrigger>
                      <TooltipPopup variant="code">{path}</TooltipPopup>
                    </Tooltip>
                    <bdi className="col-start-1 whitespace-pre-wrap text-muted-foreground wrap-anywhere sm:col-start-2">
                      {path.slice(0, slash + 1)}
                    </bdi>
                    <span className="col-start-2 row-start-1 text-right font-mono whitespace-nowrap sm:col-start-3">
                      {file.conflicted ? (
                        <span className="text-warning-foreground">Conflict</span>
                      ) : included ? (
                        <LineCounts files={[file]} />
                      ) : (
                        <span className="text-muted-foreground">Excluded</span>
                      )}
                    </span>
                  </button>
                </div>
              );
            })}
          </ScrollArea>
        </div>
      )}
    </div>
  );
});

function GitActionProgressButtonContent({
  progress,
  isPanel,
}: {
  progress: GitActionProgressPresentation;
  isPanel: boolean;
}) {
  const hasOutput = progress.output !== null;

  return (
    <div
      aria-atomic="false"
      aria-live="polite"
      className={cn(
        "grid min-w-0 flex-1 items-center",
        // Pin the title row to the button's minimum content height so output
        // expands below it. Panel controls leave 24px after padding and border.
        // No row gap: collapsed output must not add height. The panel's elapsed
        // counter uses the menu-chevron slot, so it has no trailing column.
        isPanel
          ? "grid-cols-[auto_minmax(0,1fr)] grid-rows-[1.5rem] gap-x-3"
          : "grid-cols-[auto_minmax(0,1fr)_auto] grid-rows-[1.25rem] gap-x-2.5 sm:grid-rows-[1rem]",
      )}
      role="status"
    >
      <Spinner aria-hidden="true" className="row-start-1 -mx-0.5 shrink-0" />
      <p
        className={cn(
          "row-start-1 min-w-0 truncate text-left",
          isPanel && THREAD_DETAILS_PANEL_LABEL_CLASS,
        )}
      >
        {progress.status}
      </p>
      {!isPanel ? (
        <GitActionElapsedTime
          startedAtMs={progress.startedAtMs}
          className="row-start-1 text-2xs font-normal tabular-nums text-muted-foreground"
        />
      ) : null}
      <div
        className={cn(
          "col-start-2 grid min-w-0 transition-[grid-template-rows,opacity] duration-200 ease-out motion-reduce:transition-none",
          !isPanel && "col-span-2",
          hasOutput ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0",
        )}
      >
        <div className="min-h-0 overflow-hidden">
          <Tooltip>
            <TooltipTrigger
              render={
                <p className="truncate pt-0.5 text-left text-2xs font-normal text-muted-foreground" />
              }
            >
              {progress.output}
            </TooltipTrigger>
            <TooltipPopup side="bottom" className="max-w-96 break-words">
              {progress.output}
            </TooltipPopup>
          </Tooltip>
        </div>
      </div>
    </div>
  );
}

/** What is done. With a next step, that is what the button says, and what is done goes below it. */
function GitActionSuccessButtonContent({
  success,
  next,
}: {
  success: InlineGitActionSuccess;
  next?: { readonly icon: ReactElement; readonly label: string };
}) {
  const { title, description } = usePrivacyMode() ? hiddenGitSuccess(success.title) : success;
  const below = next ? [title, description].filter(Boolean).join(" · ") : description;

  return (
    <div
      aria-live="polite"
      className={cn(
        "grid min-w-0 flex-1 grid-cols-[auto_minmax(0,1fr)] grid-rows-[1.5rem] items-center",
        // The check mark is smaller than the icons of the rows, and the words start where theirs do.
        next ? "gap-x-2.5" : "gap-x-3",
      )}
      role="status"
    >
      {next?.icon ?? <CheckIcon aria-hidden="true" className="size-3.5 shrink-0 text-success" />}
      <p className={cn("min-w-0 truncate text-left", THREAD_DETAILS_PANEL_LABEL_CLASS)}>
        {next?.label ?? title}
      </p>
      {next ? (
        <CheckIcon
          aria-hidden="true"
          className="size-3.5 shrink-0 justify-self-center text-success"
        />
      ) : null}
      <div
        className={cn(
          "col-start-2 grid min-w-0 transition-[grid-template-rows,opacity] duration-200 ease-out motion-reduce:transition-none",
          below ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0",
        )}
      >
        <div className="min-h-0 overflow-hidden">
          <Tooltip disabled={next !== undefined}>
            <TooltipTrigger
              render={
                <p className="truncate pt-0.5 text-left text-2xs font-normal text-muted-foreground" />
              }
            >
              {below}
            </TooltipTrigger>
            <TooltipPopup side="bottom" className="max-w-96 break-words">
              {below}
            </TooltipPopup>
          </Tooltip>
        </div>
      </div>
    </div>
  );
}

interface PublishRepositoryDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: ScopedThreadRef["environmentId"] | null;
  /** Thread the dialog was opened from, so the new repository can open beside it. */
  readonly threadRef: ScopedThreadRef | null;
  readonly gitCwd: string;
}

function PublishRepositoryDialog(props: PublishRepositoryDialogProps) {
  const hidden = usePrivacyMode();
  const label = usePrivacyLabel();
  const openLink = useOpenLink(props.threadRef);
  const navigate = useNavigate();
  const sourceControlDiscovery = useEnvironmentQuery(
    props.environmentId === null
      ? null
      : sourceControlEnvironment.discovery({
          environmentId: props.environmentId,
          input: {},
        }),
  );
  const [selectedPublishProvider, setSelectedPublishProvider] =
    useState<SourceControlProviderKind | null>(null);
  const [publishRepositoryOverride, setPublishRepositoryOverride] = useState<string | null>(null);
  const [publishVisibility, setPublishVisibility] =
    useState<SourceControlRepositoryVisibility>("private");
  const [publishRemoteName, setPublishRemoteName] = useState("origin");
  const [publishProtocol, setPublishProtocol] = useState<SourceControlCloneProtocol>("ssh");
  const [publishWizardStep, setPublishWizardStep] = useState(0);
  const [publishAdvancedOpen, setPublishAdvancedOpen] = useState(false);
  const [publishError, setPublishError] = useState<string | null>(null);
  const [publishResult, setPublishResult] = useState<SourceControlPublishRepositoryResult | null>(
    null,
  );
  const sourceControlScope = useMemo(
    () => ({
      environmentId: props.environmentId,
      cwd: props.gitCwd,
    }),
    [props.environmentId, props.gitCwd],
  );
  const publishRepositoryAction = useSourceControlPublishRepositoryAction(sourceControlScope);
  // The computer asks each host's program first, which takes a moment.
  const isCheckingHosts = sourceControlDiscovery.data === null && sourceControlDiscovery.isPending;
  const publishAccountByProvider = useMemo(() => {
    const accounts = new Map<string, string | null>();
    for (const provider of sourceControlDiscovery.data?.sourceControlProviders ?? []) {
      accounts.set(provider.kind, Option.getOrNull(provider.auth.account));
    }
    return accounts;
  }, [sourceControlDiscovery.data]);
  const publishProviderReadiness = useMemo(() => {
    const sourceControlProviders = sourceControlDiscovery.data?.sourceControlProviders ?? [];
    const readiness = new Map(
      PUBLISH_PROVIDER_OPTIONS.map((option) => [
        option.value,
        getPublishProviderReadiness({ provider: option.value, sourceControlProviders }),
      ]),
    );
    return (provider: SourceControlProviderKind) =>
      readiness.get(provider) ?? { ready: false, hint: null };
  }, [sourceControlDiscovery.data]);
  const hasReadyPublishProvider = useMemo(
    () => PUBLISH_PROVIDER_OPTIONS.some((option) => publishProviderReadiness(option.value).ready),
    [publishProviderReadiness],
  );
  const sortedPublishProviderOptions = useMemo(
    () =>
      PUBLISH_PROVIDER_OPTIONS.toSorted((left, right) => {
        const leftReady = publishProviderReadiness(left.value).ready;
        const rightReady = publishProviderReadiness(right.value).ready;
        if (leftReady !== rightReady) {
          return leftReady ? -1 : 1;
        }
        return left.label.localeCompare(right.label);
      }),
    [publishProviderReadiness],
  );
  const firstReadyPublishProvider = sortedPublishProviderOptions.find(
    (option) => publishProviderReadiness(option.value).ready,
  )?.value;
  const publishProvider =
    selectedPublishProvider !== null && publishProviderReadiness(selectedPublishProvider).ready
      ? selectedPublishProvider
      : (firstReadyPublishProvider ??
        selectedPublishProvider ??
        sourceControlClients.get(undefined).kind);
  const selectedPublishProviderReadiness = publishProviderReadiness(publishProvider);
  const publishAccount = publishAccountByProvider.get(publishProvider) ?? null;
  const publishRepositoryPrefill = publishAccount ? `${publishAccount}/` : "";
  const publishRepository = publishRepositoryOverride ?? publishRepositoryPrefill;
  const [editing, setEditing] = useState<"repository" | "remote" | null>(null);
  const hideRepository = hidden && publishRepository.length > 0 && editing !== "repository";
  const hideRemote =
    hidden &&
    editing !== "remote" &&
    publishRemoteName !== "origin" &&
    publishRemoteName.length > 0;
  const publishedName = publishResult?.repository.nameWithOwner;
  const repositoryLabel = publishedName
    ? label("Project", publishedName, publishedName)
    : publishedName;
  const currentPublishProvider = publishProviderOption(publishProvider);
  const publishHost = currentPublishProvider.definition.publishHost(
    Option.getOrNull(
      sourceControlDiscovery.data?.sourceControlProviders.find(
        (provider) => provider.kind === publishProvider,
      )?.auth.host ?? Option.none(),
    ),
  );
  const publishPathPlaceholder = currentPublishProvider.pathPlaceholder;
  const publishProviderLabel = currentPublishProvider.label;
  const publishWizardSteps = ["Provider", "Repository", "Summary"] as const;
  const publishWizardStepSummaries = [publishProviderLabel, repositoryLabel ?? null, null] as const;

  const canSubmitPublishRepository = useMemo(() => {
    if (!publishRepositoryAction.isAllowed || !selectedPublishProviderReadiness.ready) return false;
    if (publishRepositoryAction.isPending) return false;
    const repositoryParts = publishRepository.trim().split("/");
    const owner = repositoryParts[0]?.trim() ?? "";
    const rest = repositoryParts.slice(1);
    const name = rest.join("/").trim();
    return owner.length > 0 && name.length > 0;
  }, [
    publishRepository,
    publishRepositoryAction.isAllowed,
    publishRepositoryAction.isPending,
    selectedPublishProviderReadiness,
  ]);

  // The dialog can be closed, and the chat left, while the repository is being published.
  const openRef = useRef(false);
  useEffect(() => {
    openRef.current = props.open;
    return () => {
      openRef.current = false;
    };
  }, [props.open]);

  const submitPublishRepository = useCallback(() => {
    if (!canSubmitPublishRepository) {
      return;
    }

    setPublishError(null);

    void (async () => {
      const result = await publishRepositoryAction.run({
        provider: publishProvider,
        repository: publishRepository.trim(),
        visibility: publishVisibility,
        remoteName: publishRemoteName.trim() || "origin",
        protocol: publishProtocol,
      });

      if (result._tag === "Failure") {
        if (isUnconfirmed(result)) {
          toastCommandFailure(result, "Publish failed", {
            unconfirmed:
              "Check whether the repository was created or pushed before publishing again.",
          });
        } else {
          const description = gitFailureDescription(squashAtomCommandFailure(result));
          if (openRef.current) setPublishError(description);
          else {
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title: "Publish failed",
                description,
                data: { whenNamesHidden: hiddenGitError },
              }),
            );
          }
        }
        return;
      }

      if (!openRef.current) {
        toastManager.add({
          type: "success",
          title: result.value.status === "pushed" ? "Repository published" : "Repository created",
          description: result.value.repository.nameWithOwner,
          data: { whenNamesHidden: { description: "" } },
        });
        return;
      }

      flushSync(() => {
        setPublishResult(result.value);
        setPublishWizardStep(2);
      });
    })();
  }, [
    canSubmitPublishRepository,
    props.environmentId,
    props.gitCwd,
    publishProtocol,
    publishProvider,
    publishRemoteName,
    publishRepository,
    publishRepositoryAction,
    publishVisibility,
  ]);

  // Starts afresh when it opens, not when it closes: it still shows for a moment while it fades out.
  const [wasOpen, setWasOpen] = useState(props.open);
  if (props.open !== wasOpen) {
    setWasOpen(props.open);
    if (props.open) {
      setPublishRemoteName("origin");
      setPublishVisibility("private");
      setPublishRepositoryOverride(null);
      setPublishWizardStep(0);
      setPublishAdvancedOpen(false);
      setPublishError(null);
      setPublishResult(null);
    }
  }

  const openSourceControlSettings = useCallback(() => {
    props.onOpenChange(false);
    void navigate({
      to: "/settings/source-control",
      // The page can show another computer, whose accounts say nothing about this folder.
      ...(props.environmentId === null ? {} : { search: { machine: props.environmentId } }),
    });
  }, [navigate, props]);

  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <WizardPopup>
        <WizardHeader
          title="Publish repository"
          description="Pick where to host it, then point us at a repo to push to."
        >
          <WizardSteps
            steps={publishWizardSteps}
            currentStep={publishWizardStep}
            summaries={publishWizardStepSummaries}
            showSummaries
            isStepDisabled={(index) =>
              publishWizardStep === 2 ||
              index >= publishWizardSteps.length - 1 ||
              index > publishWizardStep
            }
            onStepChange={setPublishWizardStep}
          />
        </WizardHeader>

        <WizardPanel>
          <div className={cn("space-y-2", publishWizardStep !== 0 && "hidden")}>
            <span id="publish-provider-cards-label" className="text-xs font-medium text-foreground">
              Provider
            </span>
            <RadioGroup
              value={publishProvider}
              onValueChange={(value) => {
                setPublishError(null);
                setSelectedPublishProvider(value as SourceControlProviderKind);
                setPublishRepositoryOverride(null);
              }}
              aria-labelledby="publish-provider-cards-label"
              className="grid grid-cols-2"
            >
              {sortedPublishProviderOptions.map((option) => {
                const readiness = publishProviderReadiness(option.value);
                const isSelected = publishProvider === option.value && readiness.ready;
                if (!readiness.ready) {
                  return (
                    <div
                      key={option.value}
                      className="relative flex cursor-not-allowed items-center gap-3 rounded-lg border border-border bg-background px-3 py-3 text-left opacity-64 dark:border-transparent dark:bg-white/[0.035]"
                    >
                      <option.Icon className="size-5 shrink-0 text-muted-foreground" aria-hidden />
                      <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
                        {option.label}
                      </span>
                      {isCheckingHosts ? (
                        <span className="text-xs text-muted-foreground">Checking…</span>
                      ) : (
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <Button
                                variant="warning-outline"
                                size="micro"
                                onClick={(event) => {
                                  event.preventDefault();
                                  event.stopPropagation();
                                  openSourceControlSettings();
                                }}
                              >
                                Setup Required
                              </Button>
                            }
                          />
                          <TooltipPopup side="top" align="end">
                            {(!hidden ? readiness.hint : null) ??
                              "Open Settings › Source control to configure this provider."}
                          </TooltipPopup>
                        </Tooltip>
                      )}
                    </div>
                  );
                }

                return (
                  <RadioPrimitive.Root
                    key={option.value}
                    value={option.value}
                    className={cn(
                      "relative flex cursor-pointer items-center gap-3 rounded-lg border px-3 py-3 text-left outline-none transition-[background-color,border-color,box-shadow]",
                      "focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background",
                      isSelected
                        ? "border-primary bg-background shadow-sm ring-2 ring-inset ring-primary/35 dark:border-transparent dark:bg-primary/10 dark:shadow-none dark:ring-1 dark:ring-primary/30"
                        : "border-border bg-background hover:border-foreground/20 hover:bg-muted/50 dark:border-transparent dark:bg-white/[0.035] dark:hover:bg-accent",
                    )}
                  >
                    <option.Icon className="size-5 shrink-0" aria-hidden />
                    <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
                      {option.label}
                    </span>
                  </RadioPrimitive.Root>
                );
              })}
            </RadioGroup>
          </div>

          <div className={cn("space-y-5", publishWizardStep !== 1 && "hidden")}>
            <div className="space-y-2">
              <label
                htmlFor="publish-repository-path"
                className="text-xs font-medium text-foreground"
              >
                Repository
              </label>
              <div className="flex items-stretch overflow-hidden rounded-md border border-input bg-background focus-within:outline-2 focus-within:-outline-offset-2 focus-within:outline-ring">
                <span className="flex shrink-0 items-center gap-1.5 border-r border-input bg-muted/50 px-2.5 font-mono text-xs text-muted-foreground">
                  <currentPublishProvider.Icon className="size-3.5" />
                  {label("Site", publishHost, publishHost)}/
                </span>
                <input
                  id="publish-repository-path"
                  name="publish-repository-path"
                  value={
                    hideRepository
                      ? label("Project", publishRepository, publishRepository)
                      : publishRepository
                  }
                  onCopy={copyHiddenField(hideRepository, publishRepository)}
                  readOnly={hideRepository}
                  onChange={(event) => {
                    if (hideRepository) return;
                    if (hidden) setEditing("repository");
                    setPublishError(null);
                    setPublishRepositoryOverride(event.target.value);
                  }}
                  onBlur={() => setEditing(null)}
                  onKeyDown={(event) => {
                    if (
                      event.key === "Enter" &&
                      !event.nativeEvent.isComposing &&
                      event.keyCode !== 229
                    ) {
                      event.preventDefault();
                      submitPublishRepository();
                    }
                  }}
                  placeholder={publishPathPlaceholder}
                  disabled={publishRepositoryAction.isPending}
                  className="w-full bg-transparent px-3 py-2 font-mono text-sm placeholder:text-muted-foreground focus:outline-none"
                />
              </div>
            </div>

            <div className="space-y-2">
              <span
                id="publish-visibility-cards-label"
                className="text-xs font-medium text-foreground"
              >
                Visibility
              </span>
              <RadioGroup
                value={publishVisibility}
                onValueChange={(value) => {
                  setPublishError(null);
                  setPublishVisibility(value as SourceControlRepositoryVisibility);
                }}
                aria-labelledby="publish-visibility-cards-label"
                disabled={publishRepositoryAction.isPending}
                className="grid grid-cols-2"
              >
                {[
                  {
                    value: "private" as const,
                    label: "Private",
                    description: "Only invited people",
                    Icon: LockIcon,
                  },
                  {
                    value: "public" as const,
                    label: "Public",
                    description: "Anyone on the web",
                    Icon: GlobeIcon,
                  },
                ].map((option) => {
                  const isSelected = publishVisibility === option.value;
                  return (
                    <RadioPrimitive.Root
                      key={option.value}
                      value={option.value}
                      className={cn(
                        "relative flex cursor-pointer items-center gap-3 rounded-lg border px-3 py-2.5 text-left outline-none transition-[background-color,border-color,box-shadow]",
                        "focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background",
                        isSelected
                          ? "border-primary bg-background shadow-sm ring-2 ring-inset ring-primary/35 dark:border-transparent dark:bg-primary/10 dark:shadow-none dark:ring-1 dark:ring-primary/30"
                          : "border-border bg-background hover:border-foreground/20 hover:bg-muted/50 dark:border-transparent dark:bg-white/[0.035] dark:hover:bg-accent",
                      )}
                    >
                      <option.Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                      <span className="min-w-0 flex-1">
                        <span className="block text-sm font-medium text-foreground">
                          {option.label}
                        </span>
                        <span className="block text-xs text-muted-foreground">
                          {option.description}
                        </span>
                      </span>
                    </RadioPrimitive.Root>
                  );
                })}
              </RadioGroup>
            </div>

            <div>
              <button
                type="button"
                onClick={() => setPublishAdvancedOpen((prev) => !prev)}
                aria-expanded={publishAdvancedOpen}
                className="flex items-center gap-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
              >
                <ChevronDownIcon
                  className={cn(
                    "size-3.5 transition-transform",
                    publishAdvancedOpen ? "" : "-rotate-90",
                  )}
                />
                Advanced
              </button>
              {publishAdvancedOpen ? (
                <div className="mt-3 grid gap-3 sm:grid-cols-2">
                  <label className="space-y-1.5" htmlFor="publish-remote-name">
                    <span className="text-xs font-medium text-foreground">Remote</span>
                    <Input
                      id="publish-remote-name"
                      value={
                        hideRemote
                          ? label("Site", publishRemoteName, publishRemoteName)
                          : publishRemoteName
                      }
                      readOnly={hideRemote}
                      onCopy={copyHiddenField(hideRemote, publishRemoteName)}
                      onChange={(event) => {
                        if (hideRemote) return;
                        if (hidden) setEditing("remote");
                        setPublishRemoteName(event.target.value);
                      }}
                      onBlur={() => setEditing(null)}
                      placeholder="origin"
                      disabled={publishRepositoryAction.isPending}
                    />
                  </label>
                  <div className="space-y-1.5">
                    <span
                      id="publish-protocol-label"
                      className="text-xs font-medium text-foreground"
                    >
                      Protocol
                    </span>
                    <ToggleGroup
                      value={[publishProtocol]}
                      onValueChange={(next) => {
                        const protocol = next[0];
                        if (protocol === "ssh" || protocol === "https") {
                          setPublishProtocol(protocol);
                        }
                      }}
                      aria-labelledby="publish-protocol-label"
                      disabled={publishRepositoryAction.isPending}
                    >
                      <Toggle value="ssh">SSH</Toggle>
                      <Toggle value="https">HTTPS</Toggle>
                    </ToggleGroup>
                  </div>
                </div>
              ) : null}
            </div>

            {publishRepositoryAction.isPending ? (
              <div
                role="status"
                aria-live="polite"
                className="flex items-center gap-2 rounded-md border border-input bg-muted/40 px-3 py-2 text-xs text-muted-foreground dark:border-transparent dark:bg-white/[0.035]"
              >
                <Spinner size="sm" aria-hidden />
                Publishing repository to {publishProviderLabel}…
              </div>
            ) : null}
            {publishError && !publishRepositoryAction.isPending ? (
              <div
                role="alert"
                className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
              >
                <p className="font-medium">Publish failed</p>
                <p className="mt-0.5 text-destructive/90">
                  {hidden ? hiddenGitError.description : publishError}
                </p>
              </div>
            ) : null}
          </div>

          <div className={cn("space-y-4", publishWizardStep !== 2 && "hidden")}>
            {publishResult ? (
              <>
                <div className="flex flex-col items-center gap-2 py-1 text-center">
                  <span className="grid size-8 place-items-center rounded-full bg-success/15 text-success">
                    <CheckIcon className="size-4" aria-hidden />
                  </span>
                  <h3 className="text-sm font-semibold text-foreground">
                    {publishResult.status === "pushed"
                      ? "Repository published"
                      : "Repository created"}
                  </h3>
                  <p className="max-w-xs text-pretty text-xs text-muted-foreground">
                    {publishResult.status === "pushed"
                      ? `${label("Branch", publishResult.branch, publishResult.branch)} is now live on ${publishProviderLabel}.`
                      : `Remote "${publishResult.remoteName === "origin" ? "origin" : label("Site", publishResult.remoteName, publishResult.remoteName)}" is set up. Make a commit and push it to share your code.`}
                  </p>
                </div>
                <div className="flex items-center gap-2 rounded-lg border border-input bg-muted/40 px-3 py-2 dark:border-transparent dark:bg-white/[0.035]">
                  <currentPublishProvider.Icon className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate font-mono text-xs text-foreground">
                    {repositoryLabel}
                  </span>
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  className="w-full"
                  onClick={() => {
                    void openLink(publishResult.repository.url).catch(() => undefined);
                  }}
                >
                  Open on {publishProviderLabel}
                </Button>
              </>
            ) : (
              <div className="rounded-md border border-input bg-background px-3 py-2 text-xs text-muted-foreground dark:border-transparent dark:bg-white/[0.035]">
                Publish result unavailable.
              </div>
            )}
          </div>
        </WizardPanel>

        <WizardFooter>
          {publishWizardStep === 2 ? (
            <Button onClick={() => props.onOpenChange(false)}>Done</Button>
          ) : (
            <>
              <Button
                variant="outline"
                disabled={publishRepositoryAction.isPending}
                onClick={() => {
                  if (publishWizardStep === 0) {
                    props.onOpenChange(false);
                    return;
                  }
                  setPublishWizardStep((step) => Math.max(0, step - 1));
                }}
              >
                {publishWizardStep === 0 ? "Cancel" : "Back"}
              </Button>
              {publishWizardStep < 1 ? (
                <Button
                  disabled={!hasReadyPublishProvider || !selectedPublishProviderReadiness.ready}
                  onClick={() => setPublishWizardStep((step) => Math.min(1, step + 1))}
                >
                  Next
                </Button>
              ) : (
                <Button disabled={!canSubmitPublishRepository} onClick={submitPublishRepository}>
                  {publishRepositoryAction.isPending ? (
                    <>
                      <Spinner size="sm" aria-hidden />
                      Publishing…
                    </>
                  ) : (
                    "Publish"
                  )}
                </Button>
              )}
            </>
          )}
        </WizardFooter>
      </WizardPopup>
    </Dialog>
  );
}

const threadCheckout = (thread: Pick<OrchestrationV2ThreadShell, "id" | "branch">) => ({
  id: thread.id,
  branch: thread.branch,
});
const projectionCheckout = (projection: OrchestrationV2ThreadProjection) =>
  threadCheckout(projection.thread);

export default function GitActionsControl({
  presentation = "toolbar",
  gitCwd,
  activeThreadRef,
  draftId,
  displayMode = "toolbar",
  compact = false,
  onOpenChanges,
  showsChanges = true,
  onComposerFocusRequest,
}: GitActionsControlProps) {
  const label = usePrivacyLabel();
  const isPanel = displayMode === "panel";
  const ActionGroup = isPanel ? "div" : Group;
  const panelAnchorRef = useRef<HTMLDivElement | null>(null);
  const updateThreadMetadata = useAtomCommand(
    threadEnvironment.updateMetadata,
    "thread branch metadata update",
  );
  const activeEnvironmentId = activeThreadRef?.environmentId ?? null;
  const successScopeKey = `${activeEnvironmentId ?? ""}\u0000${gitCwd ?? ""}`;
  const canWriteSourceControl = useEnvironmentScope(
    activeEnvironmentId,
    AuthSourceControlWriteScope,
  );
  const canOperateThread = useEnvironmentScope(activeEnvironmentId, AuthOrchestrationOperateScope);
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(activeEnvironmentId));
  const openInPreferredEditor = useOpenInPreferredEditor(
    activeEnvironmentId,
    serverConfig?.availableEditors ?? [],
  );
  const threadToastData = useMemo(
    () => (activeThreadRef ? { threadRef: activeThreadRef } : undefined),
    [activeThreadRef],
  );
  const activeServerThreadShell = useThreadShellPart(activeThreadRef, threadCheckout);
  const openPrLink = useOpenPrLink(activeThreadRef ?? undefined);
  const activeDraftThread = useComposerDraftStore((store) =>
    draftId
      ? store.getDraftSession(draftId)
      : activeThreadRef
        ? store.getDraftThreadByRef(activeThreadRef)
        : null,
  );
  const projectedThread = useThreadProjectionPart(
    activeDraftThread !== null && activeServerThreadShell === null ? null : activeThreadRef,
    projectionCheckout,
  );
  const activeServerThread = activeServerThreadShell ?? projectedThread;
  const isLocalDraftThread = activeDraftThread !== null && activeServerThread === null;
  const canChangeThreadBranch = canWriteSourceControl && (isLocalDraftThread || canOperateThread);
  const setDraftThreadContext = useComposerDraftStore((store) => store.setDraftThreadContext);
  // Undefined closes the dialog. Null means the user opened it on a detached HEAD.
  const [commitBranch, setCommitBranch] = useState<string | null>();
  const isCommitDialogOpen = commitBranch !== undefined;
  const [commitOpening, setCommitOpening] = useState(0);
  const commitMessageRef = useRef<HTMLTextAreaElement>(null);
  const commitDraft = useCommitDrafts((drafts) => drafts[successScopeKey]);
  const dialogCommitMessage = commitDraft?.message ?? "";
  const messageError = commitMessageError(dialogCommitMessage);
  const chosenFiles = commitDraft?.files ?? null;
  const setDialogCommitMessage = (message: string) => editCommitDraft(successScopeKey, { message });
  const setChosenFiles = useCallback(
    (files: ReadonlySet<string> | null) => editCommitDraft(successScopeKey, { files }),
    [successScopeKey],
  );
  const [isPublishDialogOpen, setIsPublishDialogOpen] = useState(false);
  const [inlineSuccess, setInlineSuccess] = useState<InlineGitActionSuccess | null>(null);
  const [pendingDefaultBranchAction, setPendingDefaultBranchAction] =
    useState<PendingDefaultBranchAction | null>(null);
  // A notification can bring another chat to the front, and a question must not follow it there.
  const [dialogScopeKey, setDialogScopeKey] = useState(successScopeKey);
  if (dialogScopeKey !== successScopeKey) {
    setDialogScopeKey(successScopeKey);
    setCommitBranch(undefined);
    setIsPublishDialogOpen(false);
    setPendingDefaultBranchAction(null);
  }
  const sourceControlScope = useMemo(
    () => ({ environmentId: activeEnvironmentId, cwd: gitCwd }),
    [activeEnvironmentId, gitCwd],
  );
  const vcsActionState = useAtomValue(vcsActionManager.stateAtom(sourceControlScope));
  const visibleInlineSuccess = inlineSuccess?.scopeKey === successScopeKey ? inlineSuccess : null;

  useEffect(() => {
    if (!inlineSuccess) return;
    const timeoutId = window.setTimeout(() => {
      setInlineSuccess(null);
    }, GIT_ACTION_SUCCESS_VISIBLE_MS);
    return () => window.clearTimeout(timeoutId);
  }, [inlineSuccess]);

  const persistThreadBranchSync = useCallback(
    (branch: string | null, manualSelection = false) => {
      if (!activeThreadRef) {
        return;
      }

      if (activeServerThread) {
        if (
          !readEnvironmentScope(activeThreadRef.environmentId, AuthOrchestrationOperateScope) ||
          activeServerThread.branch === branch
        ) {
          return;
        }

        void updateThreadMetadata({
          environmentId: activeThreadRef.environmentId,
          input: {
            threadId: activeThreadRef.threadId,
            ...resolveThreadBranchMetadataPatch(branch, activeServerThread.branch),
          },
        });

        return;
      }

      if (!activeDraftThread || activeDraftThread.branch === branch) {
        return;
      }

      setDraftThreadContext(draftId ?? activeThreadRef, {
        branch,
        worktreePath: activeDraftThread.worktreePath,
        environmentSelection: manualSelection
          ? "manual"
          : (activeDraftThread.environmentSelection ??
            (activeDraftThread.branch ? "manual" : "auto")),
      });
    },
    [
      activeDraftThread,
      activeServerThread,
      activeThreadRef,
      draftId,
      setDraftThreadContext,
      updateThreadMetadata,
    ],
  );

  const syncThreadBranchAfterGitAction = useCallback(
    (result: GitRunStackedActionResult) => {
      const branchUpdate = resolveThreadBranchUpdate(result);
      if (!branchUpdate) {
        return;
      }

      persistThreadBranchSync(branchUpdate.branch, true);
    },
    [persistThreadBranchSync],
  );

  const gitStatusQuery = useEnvironmentQuery(
    activeEnvironmentId !== null && gitCwd !== null
      ? vcsEnvironment.status({
          environmentId: activeEnvironmentId,
          input: { cwd: gitCwd },
        })
      : null,
  );
  const refreshVcsStatus = useAtomCommand(vcsEnvironment.refreshStatus, {
    reportFailure: false,
  });
  const createRef = useAtomCommand(vcsEnvironment.createRef, { reportFailure: false });
  const featureBranchNames = useEnvironmentQuery(
    activeEnvironmentId !== null &&
      gitCwd !== null &&
      pendingDefaultBranchAction?.includesCommit === false
      ? vcsEnvironment.listRefs({
          environmentId: activeEnvironmentId,
          input: { cwd: gitCwd, query: FEATURE_BRANCH_NAME, refKind: "local", limit: 100 },
        })
      : null,
  ).data?.refs;
  const { data: gitStatus, error: gitStatusError } = gitStatusQuery;
  const sourceControlPresentation = useMemo(
    () => getSourceControlPresentation(gitStatus?.sourceControlProvider),
    [gitStatus?.sourceControlProvider],
  );
  const changeRequestTerminology = sourceControlPresentation.terminology;
  const SourceControlIcon = sourceControlPresentation.Icon;
  // Default to true while loading so we don't flash init controls.
  const isRepo = gitStatus?.isRepo ?? true;
  const hasPrimaryRemote = gitStatus?.hasPrimaryRemote ?? false;
  const gitStatusForActions = gitStatus;
  const commitBranchChanged = isCommitDialogOpen && commitBranch !== gitStatus?.refName;
  const confirmationProblem = pendingDefaultBranchAction
    ? gitConfirmationProblem(pendingDefaultBranchAction.branchName, gitStatus)
    : null;
  // Matches the diff panel's Changes view. Older servers only report uncommitted totals.
  const changesTotals = gitStatusForActions?.branchChanges ?? gitStatusForActions?.workingTree;
  const changesSummary = isPanel && changesTotals ? formatDiffSummary(changesTotals) : undefined;
  // A new name or mode, or another picture, changes a file without changing a line.
  const changedFileCount =
    gitStatusForActions?.branchChanges?.files ?? gitStatusForActions?.workingTree.files.length ?? 0;

  const allFiles = gitStatusForActions?.workingTree.files ?? NO_FILES;
  const renames = gitStatusForActions?.workingTree.renames ?? 0;
  // Changed-file paths are repository-relative, so they must resolve against
  // the worktree root from the same status snapshot, not the project cwd.
  const workingTreeRoot = gitStatusForActions?.workingTree.rootPath ?? null;
  const selectedFiles = useMemo(
    () => (chosenFiles === null ? allFiles : allFiles.filter((f) => chosenFiles.has(f.path))),
    [allFiles, chosenFiles],
  );
  const noneSelected = selectedFiles.length === 0;
  const commitBlocked = commitBranchChanged || noneSelected || messageError !== null;

  const initAction = useVcsInitAction(sourceControlScope);
  const runImmediateGitAction = useGitStackedAction(sourceControlScope);
  const pullAction = useVcsPullAction(sourceControlScope);
  const undoCommitAction = useVcsUndoCommitAction(sourceControlScope);
  const isGitActionRunning = useSourceControlActionRunning(
    sourceControlScope,
    RUNNING_SOURCE_CONTROL_ACTIONS,
  );
  const isSelectingWorktreeBase =
    !activeServerThread &&
    activeDraftThread?.envMode === "worktree" &&
    activeDraftThread.worktreePath === null;

  useEffect(() => {
    if (isGitActionRunning || isSelectingWorktreeBase || activeServerThread) {
      return;
    }

    const branchUpdate = resolveLiveThreadBranchUpdate({
      threadBranch: activeDraftThread?.branch ?? null,
      gitStatus: gitStatusForActions,
    });
    if (!branchUpdate) {
      return;
    }

    persistThreadBranchSync(branchUpdate.branch);
  }, [
    activeServerThread,
    activeDraftThread?.branch,
    gitStatusForActions,
    isGitActionRunning,
    isSelectingWorktreeBase,
    persistThreadBranchSync,
  ]);

  const isDefaultRef = useMemo(() => {
    return gitStatusForActions?.isDefaultRef ?? false;
  }, [gitStatusForActions?.isDefaultRef]);

  const gitActionMenuItems = useMemo(
    () => buildMenuItems(gitStatusForActions, isGitActionRunning, hasPrimaryRemote),
    [gitStatusForActions, hasPrimaryRemote, isGitActionRunning],
  );
  const canFinishEmptyMerge = serverConfig?.environment.capabilities.gitEmptyMerge === true;
  const nextAction = useMemo(
    () =>
      resolveQuickAction(
        gitStatusForActions,
        isGitActionRunning,
        isDefaultRef,
        hasPrimaryRemote,
        canFinishEmptyMerge,
      ),
    [gitStatusForActions, hasPrimaryRemote, isDefaultRef, isGitActionRunning, canFinishEmptyMerge],
  );
  // A quick commit would include every file and write a new message over a pending review.
  const quickAction: GitQuickAction =
    nextAction.kind === "run_action" &&
    !nextAction.disabled &&
    canIncludeCommit(nextAction.action) &&
    gitStatusForActions?.hasWorkingTreeChanges &&
    (chosenFiles !== null ||
      (dialogCommitMessage.trim() && dialogCommitMessage !== commitDraft?.undone))
      ? { ...nextAction, kind: "review_commit", label: "Review commit" }
      : nextAction;
  const quickActionDisabledReason = !(quickAction.kind === "ask_agent"
    ? canOperateThread
    : canWriteSourceControl && (!quickAction.newBranch || canChangeThreadBranch))
    ? "This connection cannot change source control."
    : quickAction.disabled
      ? (quickAction.hint ?? "This action is currently unavailable.")
      : null;
  const hidden = usePrivacyMode();
  const gitActionProgress = resolveGitActionProgressPresentation(
    hidden && vcsActionState.isRunning
      ? {
          ...vcsActionState,
          currentLabel: vcsActionState.operation === "pull" ? null : "Running Git…",
          lastOutputLine: null,
        }
      : vcsActionState,
  );
  const askedDefaultBranchAction = useKeptWhileClosing(
    pendingDefaultBranchAction !== null,
    pendingDefaultBranchAction,
  );
  const pendingDefaultBranchActionCopy = askedDefaultBranchAction
    ? resolveDefaultBranchActionDialogCopy({
        action: askedDefaultBranchAction.action,
        branchName: label(
          "Branch",
          askedDefaultBranchAction.branchName,
          askedDefaultBranchAction.branchName,
        ),
        includesCommit: askedDefaultBranchAction.includesCommit,
        terminology: changeRequestTerminology,
      })
    : null;

  useEffect(() => {
    if (gitCwd === null) {
      return;
    }

    let refreshTimeout: number | null = null;
    const scheduleRefreshCurrentGitStatus = () => {
      if (refreshTimeout !== null) {
        window.clearTimeout(refreshTimeout);
      }
      refreshTimeout = window.setTimeout(() => {
        refreshTimeout = null;
        requestVcsStatusRefresh(refreshVcsStatus, activeEnvironmentId, gitCwd);
      }, GIT_STATUS_WINDOW_REFRESH_DEBOUNCE_MS);
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        scheduleRefreshCurrentGitStatus();
      }
    };

    window.addEventListener("focus", scheduleRefreshCurrentGitStatus);
    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      if (refreshTimeout !== null) {
        window.clearTimeout(refreshTimeout);
      }
      window.removeEventListener("focus", scheduleRefreshCurrentGitStatus);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [activeEnvironmentId, gitCwd, refreshVcsStatus]);

  // Bind each render's actions to its checkout and thread, including retained toast actions.
  const runGitActionWithToast = useCallback(
    async function runGitActionWithToast({
      action,
      commitMessage,
      onConfirmed,
      onDone,
      skipDefaultBranchPrompt = false,
      expectedBranch = gitStatusForActions?.refName ?? null,
      featureBranch = false,
      filePaths,
      reviewedPaths,
    }: RunGitActionWithToastInput) {
      if (
        activeEnvironmentId === null ||
        !readEnvironmentScope(activeEnvironmentId, AuthSourceControlWriteScope) ||
        (featureBranch &&
          !isLocalDraftThread &&
          !readEnvironmentScope(activeEnvironmentId, AuthOrchestrationOperateScope))
      )
        return;
      const actionIsDefaultBranch =
        !featureBranch && isDefaultRef && expectedBranch === gitStatusForActions?.refName;
      const actionCanCommit = canIncludeCommit(action);
      // Keep the same list through a default-branch confirmation and the trip to the server.
      const review =
        actionCanCommit && !filePaths && gitStatusForActions
          ? {
              reviewedPaths:
                reviewedPaths ?? gitStatusForActions.workingTree.files.map((file) => file.path),
            }
          : {};
      const includesCommit =
        actionCanCommit &&
        (action === "commit" || !!gitStatusForActions?.hasWorkingTreeChanges || featureBranch);
      if (
        !skipDefaultBranchPrompt &&
        requiresDefaultBranchConfirmation(action, actionIsDefaultBranch) &&
        expectedBranch
      ) {
        if (
          action !== "push" &&
          action !== "create_pr" &&
          action !== "commit_push" &&
          action !== "commit_push_pr"
        ) {
          return;
        }
        setPendingDefaultBranchAction({
          action,
          branchName: expectedBranch,
          includesCommit,
          ...review,
          ...(commitMessage ? { commitMessage } : {}),
          ...(onConfirmed ? { onConfirmed } : {}),
          ...(filePaths ? { filePaths } : {}),
        });
        return;
      }
      onConfirmed?.();
      setInlineSuccess(null);

      const scopedToastData = threadToastData ? { ...threadToastData } : undefined;
      const actionId = randomUUID();
      const hookOutput = trackHookOutput();

      const result = await runImmediateGitAction.run({
        actionId,
        onProgress: hookOutput.onProgress,
        action,
        expectedBranch,
        ...review,
        ...(commitMessage ? { commitMessage } : {}),
        ...(featureBranch ? { featureBranch } : {}),
        ...(filePaths ? { filePaths } : {}),
        // A pull request the action opens is linked to the thread it ran beside. Drafts
        // have no server thread yet, so there is nothing to link to.
        ...(activeServerThread ? { threadId: activeServerThread.id } : {}),
        ...(activeDraftThread ? { projectId: activeDraftThread.projectId } : {}),
      });

      if (result._tag === "Failure") {
        if (isUnconfirmed(result)) {
          showUnconfirmedToast(
            successScopeKey,
            action === "create_pr" || action === "commit_push_pr"
              ? "Check the commits and pull requests before trying again."
              : action === "commit"
                ? "Check the latest commit before committing again."
                : "Check the commits on the remote before pushing again.",
            scopedToastData,
          );
          return;
        }

        const error = squashAtomCommandFailure(result);
        const errorToastTiming = resolveGitActionResultToastTiming("error");
        showFailureToast(successScopeKey, {
          type: "error",
          ...describeGitActionFailure(error, hookOutput.text(), action),
          timeout: errorToastTiming.timeout,
          data: { ...scopedToastData, whenNamesHidden: hiddenGitError },
        });
        return;
      }

      closeFailureToasts(successScopeKey);
      const actionResult = result.value;
      // Another chat may have committed the files first. A successful skip used no message.
      if (actionResult.commit.status === "created") {
        onDone?.();
        const draft = useCommitDrafts.getState()[successScopeKey];
        if (draft?.undone !== undefined && draft.undone === commitMessage) {
          editCommitDraft(successScopeKey, {
            undone: undefined,
            ...(draft.message === draft.undone ? { message: "" } : {}),
          });
        }
      }
      syncThreadBranchAfterGitAction(actionResult);
      if (isPanel) {
        setInlineSuccess({
          title: actionResult.toast.title,
          description: actionResult.toast.description ?? null,
          scopeKey: successScopeKey,
          before: gitStatusForActions,
        });
        return;
      }
      let resultToastId: GitActionToastId | null = null;
      const closeResultToast = () => {
        if (resultToastId !== null) {
          toastManager.close(resultToastId);
        }
      };

      const toastCta = actionResult.toast.cta;
      let toastActionProps: {
        children: string;
        onClick: (event: MouseEvent<HTMLButtonElement>) => void;
      } | null = null;
      if (toastCta.kind === "run_action") {
        toastActionProps = {
          children: toastCta.label,
          onClick: () => {
            closeResultToast();
            void runGitActionWithToast({
              action: toastCta.action.kind,
              expectedBranch: actionResult.branch.name ?? expectedBranch,
            });
          },
        };
      } else if (toastCta.kind === "open_pr") {
        toastActionProps = {
          children: toastCta.label,
          onClick: (event) => {
            closeResultToast();
            openPrLink(event, toastCta.url);
          },
        };
      }

      const successToastTiming = resolveGitActionResultToastTiming("success");
      const successToastData = {
        ...scopedToastData,
        whenNamesHidden: hiddenGitSuccess(actionResult.toast.title),
        ...(successToastTiming.dismissAfterVisibleMs !== null
          ? { dismissAfterVisibleMs: successToastTiming.dismissAfterVisibleMs }
          : {}),
      };

      if (toastActionProps) {
        resultToastId = toastManager.add(
          stackedThreadToast({
            type: "success",
            title: actionResult.toast.title,
            description: actionResult.toast.description,
            timeout: successToastTiming.timeout,
            actionProps: toastActionProps,
            data: successToastData,
          }),
        );
      } else {
        resultToastId = toastManager.add({
          type: "success",
          title: actionResult.toast.title,
          description: actionResult.toast.description,
          timeout: successToastTiming.timeout,
          data: successToastData,
        });
      }
    },
    [
      activeDraftThread,
      activeEnvironmentId,
      activeServerThread,
      gitStatusForActions,
      isDefaultRef,
      isLocalDraftThread,
      isPanel,
      openPrLink,
      runImmediateGitAction,
      successScopeKey,
      syncThreadBranchAfterGitAction,
      threadToastData,
    ],
  );

  const continuePendingDefaultBranchAction = () => {
    if (!pendingDefaultBranchAction || confirmationProblem) return;
    const { action, commitMessage, onConfirmed, filePaths, reviewedPaths } =
      pendingDefaultBranchAction;
    setPendingDefaultBranchAction(null);
    void runGitActionWithToast({
      action,
      ...(commitMessage ? { commitMessage } : {}),
      ...(onConfirmed ? { onConfirmed } : {}),
      ...(filePaths ? { filePaths } : {}),
      ...(reviewedPaths ? { reviewedPaths } : {}),
      skipDefaultBranchPrompt: true,
    });
  };

  const beforeNewBranch = (change: () => void | Promise<void>) => {
    if (!activeEnvironmentId || !gitCwd) return;
    return beforeBranchChange(
      {
        environmentId: activeEnvironmentId,
        folder: gitCwd,
        title: "Create and switch to a new branch?",
      },
      change,
    );
  };

  /** The server makes the branch only together with a commit; commits already made need it first. */
  const moveToFeatureBranch = async (expectedBranch: string) => {
    if (activeEnvironmentId === null || gitCwd === null) return null;
    const result = await createRef({
      environmentId: activeEnvironmentId,
      input: {
        cwd: gitCwd,
        expectedBranch,
        refName: resolveAutoFeatureBranchName((featureBranchNames ?? []).map(({ name }) => name)),
        switchRef: true,
      },
    });
    if (result._tag === "Success") {
      persistThreadBranchSync(result.value.refName, true);
      return result.value.refName;
    }
    if (isUnconfirmed(result)) {
      showUnconfirmedToast(
        successScopeKey,
        "Check the current branch. The push did not start.",
        threadToastData,
      );
    } else {
      showFailureToast(successScopeKey, {
        type: "error",
        title: "Could not make the branch",
        description: gitFailureDescription(squashAtomCommandFailure(result)),
        timeout: resolveGitActionResultToastTiming("error").timeout,
        data: { ...threadToastData, whenNamesHidden: hiddenGitError },
      });
    }
    return null;
  };

  const checkoutFeatureBranchAndContinuePendingAction = async () => {
    if (!canChangeThreadBranch || !pendingDefaultBranchAction || confirmationProblem) return;
    const { action, includesCommit, commitMessage, onConfirmed, filePaths, reviewedPaths } =
      pendingDefaultBranchAction;
    setPendingDefaultBranchAction(null);
    if (!includesCommit) {
      const created = await moveToFeatureBranch(pendingDefaultBranchAction.branchName);
      if (created)
        void runGitActionWithToast({
          action,
          expectedBranch: created,
          skipDefaultBranchPrompt: true,
        });
      return;
    }
    void runGitActionWithToast({
      action,
      ...(commitMessage ? { commitMessage } : {}),
      ...(onConfirmed ? { onConfirmed } : {}),
      ...(filePaths ? { filePaths } : {}),
      ...(reviewedPaths ? { reviewedPaths } : {}),
      featureBranch: true,
      skipDefaultBranchPrompt: true,
    });
  };

  const closeCommitDialog = () => {
    setCommitBranch(undefined);
  };

  /** The message and the choice of files are only needed again when the commit fails. */
  const forgetCommitDraft = () => {
    const now = useCommitDrafts.getState()[successScopeKey];
    if (now?.message === dialogCommitMessage) setDialogCommitMessage("");
    if (now?.files === chosenFiles) setChosenFiles(null);
  };

  const runDialogAction = (featureBranch: boolean) => {
    if (!isCommitDialogOpen || commitBlocked || (featureBranch && !canChangeThreadBranch)) return;
    const commitMessage = dialogCommitMessage.trim();
    closeCommitDialog();

    void runGitActionWithToast({
      action: "commit",
      onDone: forgetCommitDraft,
      ...(commitMessage ? { commitMessage } : {}),
      // An excluded file can disappear from status and come back before Git stages the files.
      ...(chosenFiles !== null ? { filePaths: selectedFiles.map((f) => f.path) } : {}),
      ...(featureBranch ? { featureBranch: true, skipDefaultBranchPrompt: true } : {}),
    });
  };

  /** Adds the task to the message box, after what is written there; the person reads and sends it. */
  const askAgent = (prompt: string) => {
    const target = draftId ?? activeThreadRef;
    if (!target) return;
    const store = useComposerDraftStore.getState();
    const written = store.getComposerDraft(target)?.prompt.trimEnd() ?? "";
    if (!written.includes(prompt))
      store.setPrompt(target, written ? `${written}\n\n${prompt}` : prompt);
    // A question or an approval takes the place of the message box, and the task with it.
    const thread = activeThreadRef && readThreadShell(activeThreadRef);
    if (activeThreadRef && (thread?.hasPendingUserInput || thread?.hasPendingApprovals)) {
      toastManager.add({
        id: `git-task:${activeThreadRef.environmentId}:${activeThreadRef.threadId}`,
        type: "info",
        title: "The task is in your message",
        description: thread.hasPendingApprovals
          ? "It shows once you answer the approval."
          : "It shows once you answer or close the question.",
        data: threadToastData,
      });
    }
    onComposerFocusRequest?.();
  };

  const undoCommit = async () => {
    setInlineSuccess(null);
    if (!gitStatusForActions) return;
    const result = await undoCommitAction.run({
      expectedBranch: gitStatusForActions.refName,
      ...(gitStatusForActions.headCommit !== undefined
        ? { expectedCommit: gitStatusForActions.headCommit }
        : {}),
    });
    if (result._tag === "Failure") {
      if (isUnconfirmed(result)) {
        showUnconfirmedToast(
          successScopeKey,
          "Check the last commit before using Undo again.",
          threadToastData,
        );
        return;
      }
      showFailureToast(successScopeKey, {
        type: "error",
        title: "Could not undo the commit",
        description: gitFailureDescription(squashAtomCommandFailure(result)),
        timeout: resolveGitActionResultToastTiming("error").timeout,
        data: { ...threadToastData, whenNamesHidden: hiddenGitError },
      });
      return;
    }
    closeFailureToasts(successScopeKey);
    const { message } = result.value;
    // What is already being written for the next commit goes before the old words.
    const hasDraft = Boolean(useCommitDrafts.getState()[successScopeKey]?.message.trim());
    if (!hasDraft) editCommitDraft(successScopeKey, { message, undone: message });
    const title = "Commit undone";
    const description = hasDraft
      ? "Changes kept. Your draft message is unchanged."
      : "Changes and message are kept";
    if (isPanel) {
      setInlineSuccess({
        title,
        description,
        scopeKey: successScopeKey,
        before: gitStatusForActions,
      });
      return;
    }
    toastManager.add({ type: "success", title, description, data: threadToastData });
  };

  const pull = async (joinDiverged: boolean) => {
    setInlineSuccess(null);
    const result = await pullAction.run({ joinDiverged });
    if (result._tag === "Failure") {
      if (isUnconfirmed(result)) {
        showUnconfirmedToast(
          successScopeKey,
          "Check the branch for new commits or conflicts before trying again.",
          threadToastData,
        );
        return;
      }
      const error = squashAtomCommandFailure(result);
      const errorToastTiming = resolveGitActionResultToastTiming("error");
      showFailureToast(successScopeKey, {
        type: "error",
        title: joinDiverged ? "Could not sync the branch" : "Pull failed",
        description: gitFailureDescription(error),
        timeout: errorToastTiming.timeout,
        ...(joinDiverged && gitStatusForActions && canOperateThread
          ? {
              actionProps: {
                children: "Ask the agent",
                onClick: () => {
                  closeFailureToasts(successScopeKey);
                  askAgent(divergedBranchPrompt(gitStatusForActions));
                },
              },
            }
          : {}),
        data: { ...threadToastData, whenNamesHidden: hiddenGitError },
      });
      return;
    }

    closeFailureToasts(successScopeKey);
    const pullResult = result.value;
    const title =
      pullResult.status !== "pulled" ? "Already up to date" : joinDiverged ? "Synced" : "Pulled";
    const description =
      pullResult.status === "pulled"
        ? joinDiverged
          ? "Push to share your commits"
          : `Updated ${pullResult.refName} from ${pullResult.upstreamRef ?? "upstream"}`
        : `${pullResult.refName} is already synchronized.`;
    if (isPanel) {
      setInlineSuccess({
        title,
        description,
        scopeKey: successScopeKey,
        before: gitStatusForActions,
      });
      return;
    }
    const successToastTiming = resolveGitActionResultToastTiming("success");
    toastManager.add({
      type: "success",
      title,
      description,
      timeout: successToastTiming.timeout,
      data: {
        ...threadToastData,
        whenNamesHidden: hiddenGitSuccess(title),
        ...(successToastTiming.dismissAfterVisibleMs !== null
          ? { dismissAfterVisibleMs: successToastTiming.dismissAfterVisibleMs }
          : {}),
      },
    });
  };

  const openCommitDialog = () => {
    // A choice whose files are all committed or gone by now chooses nothing.
    if (chosenFiles !== null && noneSelected) setChosenFiles(null);
    setCommitOpening((opening) => opening + 1);
    setCommitBranch(gitStatusForActions?.refName);
  };

  const runQuickAction = () => {
    if (quickAction.kind === "review_commit") {
      openCommitDialog();
      return;
    }
    if (quickAction.kind === "ask_agent") {
      if (quickAction.handoff) askAgent(quickAction.handoff.prompt);
      return;
    }
    if (quickAction.kind === "open_publish") {
      setIsPublishDialogOpen(true);
      return;
    }
    if (quickAction.kind === "run_pull") {
      void pull(quickAction.diverged === true);
      return;
    }
    if (quickAction.kind === "show_hint") {
      toastManager.add({
        type: "info",
        title: quickAction.label,
        description: quickAction.hint,
        data: threadToastData,
      });
      return;
    }
    const action = quickAction.action;
    if (action) {
      const draft = useCommitDrafts.getState()[successScopeKey];
      const run = () =>
        runGitActionWithToast({
          action,
          ...(draft?.undone && draft.undone === draft.message && action !== "push"
            ? { commitMessage: draft.undone }
            : {}),
          ...(quickAction.newBranch ? { featureBranch: true, skipDefaultBranchPrompt: true } : {}),
        });
      if (quickAction.newBranch) void beforeNewBranch(run);
      else void run();
    }
  };

  const openDialogForMenuItem = (item: GitActionMenuItem) => {
    if (item.disabled) return;
    if (item.dialogAction === "push") {
      void runGitActionWithToast({ action: "push" });
      return;
    }
    if (item.dialogAction === "create_pr") {
      void runGitActionWithToast({ action: "create_pr" });
      return;
    }
    openCommitDialog();
  };

  const openChangedFileInEditor = useCallback(
    (filePath: string) => {
      if (workingTreeRoot === null) {
        toastManager.add({
          type: "error",
          title: "Could not open the editor",
          description: "This chat has no project folder.",
          data: threadToastData,
        });
        return;
      }
      const target = resolvePathLinkTarget(filePath, workingTreeRoot);
      void (async () => {
        const result = await openInPreferredEditor(target);
        if (result._tag === "Success" || isAtomCommandInterrupted(result)) {
          return;
        }
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Could not open file",
            description: error instanceof Error ? error.message : "An error occurred.",
            data: { ...threadToastData, whenNamesHidden: hiddenGitError },
          }),
        );
      })();
    },
    [workingTreeRoot, openInPreferredEditor, threadToastData],
  );

  const canPublishRepository =
    canWriteSourceControl && isRepo && gitStatusForActions !== null && !hasPrimaryRemote;

  const initializeGit = () => {
    void (async () => {
      const result = await initAction.run();
      if (result._tag === "Success" || isAtomCommandInterrupted(result)) {
        return;
      }
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Could not set up Git",
          description: gitFailureDescription(error),
          data: { ...threadToastData, whenNamesHidden: hiddenGitError },
        }),
      );
    })();
  };
  // With changes of its own a folder's next step is a commit, but it can take these in before.
  const waitingCommits =
    gitStatusForActions?.refName && !gitStatusForActions.unfinishedWork
      ? gitStatusForActions.behindCount
      : 0;
  const quickActionIcon = (
    <GitQuickActionIcon
      quickAction={quickAction}
      SourceControlIcon={SourceControlIcon}
      {...(isPanel ? { className: THREAD_DETAILS_PANEL_ICON_CLASS } : {})}
    />
  );
  const gitItems = (
    <>
      {gitActionMenuItems.map((item) => {
        const disabledReason = getGitActionDisabledReason({
          item,
          gitStatus: gitStatusForActions,
          isBusy: isGitActionRunning,
          hasOriginRemote: hasPrimaryRemote,
        });
        if (item.disabled && disabledReason && presentation === "menu") {
          return (
            <div key={`${item.id}-${item.label}`}>
              <MenuItem density={presentation === "menu" ? "touch" : "default"} disabled>
                <GitActionItemIcon icon={item.icon} SourceControlIcon={SourceControlIcon} />
                <MenuItemLabel>{item.label}</MenuItemLabel>
              </MenuItem>
              <p className="max-w-64 px-2 pb-2 text-xs text-muted-foreground">{disabledReason}</p>
            </div>
          );
        }
        if (item.disabled && disabledReason) {
          return (
            <MenuDisabledItem key={`${item.id}-${item.label}`} reason={disabledReason}>
              <GitActionItemIcon icon={item.icon} SourceControlIcon={SourceControlIcon} />
              <MenuItemLabel>{item.label}</MenuItemLabel>
            </MenuDisabledItem>
          );
        }

        return (
          <MenuItem
            density={presentation === "menu" ? "touch" : "default"}
            key={`${item.id}-${item.label}`}
            disabled={
              item.useQuickAction
                ? !!quickActionDisabledReason
                : !canWriteSourceControl || item.disabled
            }
            onClick={item.useQuickAction ? runQuickAction : () => openDialogForMenuItem(item)}
          >
            <GitActionItemIcon icon={item.icon} SourceControlIcon={SourceControlIcon} />
            <MenuItemLabel>{item.label}</MenuItemLabel>
          </MenuItem>
        );
      })}
      {quickAction.kind !== "run_pull" && waitingCommits > 0 && canWriteSourceControl ? (
        <MenuItem
          density={presentation === "menu" ? "touch" : "default"}
          disabled={isGitActionRunning}
          onClick={() => void pull((gitStatusForActions?.aheadCount ?? 0) > 0)}
        >
          <CloudDownloadIcon />
          <MenuItemLabel>
            {waitingCommits === 1 ? "Pull 1 commit" : `Pull ${waitingCommits} commits`}
          </MenuItemLabel>
        </MenuItem>
      ) : null}
      {serverConfig?.environment.capabilities.vcsUndoCommit === true &&
      canWriteSourceControl &&
      mayUndoCommit(gitStatusForActions) ? (
        <MenuItem
          density={presentation === "menu" ? "touch" : "default"}
          disabled={isGitActionRunning}
          onClick={() => void undoCommit()}
        >
          <Undo2Icon />
          <MenuItemLabel>Undo commit</MenuItemLabel>
        </MenuItem>
      ) : null}
      {canPublishRepository ? (
        <MenuItem
          density={presentation === "menu" ? "touch" : "default"}
          disabled={isGitActionRunning}
          onClick={() => {
            setIsPublishDialogOpen(true);
          }}
        >
          <CloudUploadIcon />
          <MenuItemLabel>Publish repository…</MenuItemLabel>
        </MenuItem>
      ) : null}
      {quickAction.kind === "ask_agent" ? (
        <p className="px-2 py-1.5 text-xs text-warning-foreground">{quickAction.hint}</p>
      ) : (
        gitStatusForActions?.refName === null && (
          <p className="px-2 py-1.5 text-xs text-warning-foreground">
            No branch is checked out. Make one to keep new commits and to push them.
          </p>
        )
      )}
      {gitStatusForActions &&
        gitStatusForActions.refName !== null &&
        !gitStatusForActions.hasWorkingTreeChanges &&
        gitStatusForActions.behindCount > 0 &&
        gitStatusForActions.aheadCount === 0 && (
          <p className="px-2 py-1.5 text-xs text-warning-foreground">
            The remote has new commits. Pull them first.
          </p>
        )}
      {gitStatusError && (
        <p className="px-2 py-1.5 text-xs text-destructive">
          {hidden ? "Git status unavailable." : gitStatusError}
        </p>
      )}
    </>
  );

  if (!gitCwd) return null;

  return (
    <>
      {presentation === "menu" ? (
        !isRepo ? (
          <MenuItem
            density={presentation === "menu" ? "touch" : "default"}

            disabled={initAction.isPending}
            onClick={initializeGit}
          >
            <GitBranchPlusIcon className="size-4" />
            <MenuItemLabel>
              {initAction.isPending ? "Initializing…" : "Initialize Git"}
            </MenuItemLabel>
          </MenuItem>
        ) : (
          <>
            <MenuItem
              density={presentation === "menu" ? "touch" : "default"}

              disabled={isGitActionRunning || quickAction.disabled || !!quickActionDisabledReason}
              onClick={runQuickAction}
            >
              <GitQuickActionIcon
                className="size-4"
                quickAction={quickAction}
                SourceControlIcon={SourceControlIcon}
              />
              <MenuItemLabel>{quickAction.label}</MenuItemLabel>
            </MenuItem>
            {quickActionDisabledReason && (
              <p className="max-w-64 px-2 py-1.5 text-xs text-warning-foreground">
                {quickActionDisabledReason}
              </p>
            )}
            <MenuSub
              onOpenChange={(open) => {
                if (open) requestVcsStatusRefresh(refreshVcsStatus, activeEnvironmentId, gitCwd);
              }}
            >
              <MenuSubTrigger density="touch" disabled={isGitActionRunning}>
                <SourceControlIcon className="size-4" />
                <MenuItemLabel>Git actions</MenuItemLabel>
              </MenuSubTrigger>
              <MenuSubPopup>{gitItems}</MenuSubPopup>
            </MenuSub>
          </>
        )
      ) : !isRepo ? (
        <ThreadDetailsControl
          size="xs"
          variant={isPanel ? "ghost" : "outline"}
          part="row"
          panel={isPanel}
          disabled={!canWriteSourceControl || initAction.isPending}
          onClick={initializeGit}
        >
          <GitBranchPlusIcon className="size-3.5" aria-hidden />
          <span className={cn("ml-0.5", isPanel && THREAD_DETAILS_PANEL_LABEL_CLASS)}>
            {initAction.isPending ? "Initializing…" : "Initialize Git"}
          </span>
        </ThreadDetailsControl>
      ) : compact && !gitActionProgress && !visibleInlineSuccess ? null : (
        <ActionGroup
          role="group"
          aria-label="Git actions"
          {...(isPanel ? { ref: panelAnchorRef } : {})}
          className={cn(
            "shrink-0",
            isPanel && THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS,
            isPanel && gitActionProgress && "bg-black/[0.035] dark:bg-white/[0.055]",
          )}
        >
          {gitActionProgress ? (
            <ThreadDetailsControl
              aria-label={
                gitActionProgress.output
                  ? `${gitActionProgress.status} ${gitActionProgress.output}`
                  : gitActionProgress.status
              }
              part="primary"
              panel={isPanel}
              multiline
              className={isPanel ? undefined : "max-w-72"}
              disabled
              size="xs"
              variant={isPanel ? "ghost" : "outline"}
            >
              <GitActionProgressButtonContent isPanel={isPanel} progress={gitActionProgress} />
            </ThreadDetailsControl>
          ) : isPanel &&
            visibleInlineSuccess &&
            (quickActionDisabledReason || visibleInlineSuccess.before === gitStatusForActions) ? (
            <ThreadDetailsControl part="primary" multiline disabled size="xs" variant="ghost">
              <GitActionSuccessButtonContent success={visibleInlineSuccess} />
            </ThreadDetailsControl>
          ) : quickActionDisabledReason ? (
            <Popover>
              <PopoverTrigger
                openOnHover
                render={
                  <ThreadDetailsControl
                    aria-disabled="true"
                    part="primary"
                    panel={isPanel}
                    size="xs"
                    variant={isPanel ? "ghost" : "outline"}
                  />
                }
              >
                {quickActionIcon}
                <span
                  className={cn(
                    "sr-only @3xl/header-actions:not-sr-only @3xl/header-actions:ml-0.5",
                    isPanel && cn("not-sr-only ml-0 truncate", THREAD_DETAILS_PANEL_LABEL_CLASS),
                  )}
                >
                  {quickAction.label}
                </span>
              </PopoverTrigger>
              <PopoverPopup tooltipStyle side="bottom" align="start">
                {quickActionDisabledReason}
              </PopoverPopup>
            </Popover>
          ) : (
            <QuickActionHint
              hint={
                quickAction.kind === "ask_agent"
                  ? `${quickAction.hint} Writes the task into the message box.`
                  : undefined
              }
            >
              <ThreadDetailsControl
                variant={isPanel ? "ghost" : "outline"}
                size="xs"
                part="primary"
                panel={isPanel}
                multiline={isPanel && visibleInlineSuccess !== null}
                aria-label={quickAction.label}
                disabled={isGitActionRunning}
                onClick={runQuickAction}
              >
                {isPanel && visibleInlineSuccess ? (
                  <GitActionSuccessButtonContent
                    success={visibleInlineSuccess}
                    next={{ icon: quickActionIcon, label: quickAction.label }}
                  />
                ) : (
                  <>
                    {quickActionIcon}
                    <span
                      className={cn(
                        "sr-only @3xl/header-actions:not-sr-only @3xl/header-actions:ml-0.5",
                        isPanel &&
                          cn("not-sr-only ml-0 truncate", THREAD_DETAILS_PANEL_LABEL_CLASS),
                      )}
                    >
                      {quickAction.label}
                    </span>
                  </>
                )}
              </ThreadDetailsControl>
            </QuickActionHint>
          )}
          {isPanel && gitActionProgress ? (
            // The menu is disabled while an action runs, so its chevron slot
            // hosts the elapsed counter instead, leaving the full row width to
            // the status text. Pinned to the title row so it stays put when
            // the output row expands below.
            <GitActionElapsedTime
              startedAtMs={gitActionProgress.startedAtMs}
              className="flex h-8 shrink-0 items-center self-start pe-2.5 text-2xs font-normal tabular-nums text-muted-foreground"
            />
          ) : (
            <>
              {isPanel ? (
                <span aria-hidden="true" className={THREAD_DETAILS_PANEL_SPLIT_SEPARATOR_CLASS} />
              ) : (
                <GroupSeparator className="hidden @3xl/header-actions:block" />
              )}
              <Menu
                onOpenChange={(open) => {
                  if (open) {
                    requestVcsStatusRefresh(refreshVcsStatus, activeEnvironmentId, gitCwd);
                  }
                }}
              >
                <MenuTrigger
                  render={
                    <ThreadDetailsControl
                      aria-label="Git action options"
                      size={isPanel ? "sm" : "icon-xs"}
                      variant={isPanel ? "ghost" : "outline"}
                      part="secondary"
                      panel={isPanel}
                    />
                  }
                  disabled={isGitActionRunning}
                >
                  <ChevronDownIcon
                    aria-hidden="true"
                    className={isPanel ? THREAD_DETAILS_PANEL_CHEVRON_CLASS : "size-4"}
                  />
                </MenuTrigger>
                <MenuPopup
                  align="end"
                  {...(isPanel ? { anchor: panelAnchorRef } : {})}
                  className={isPanel ? "w-(--anchor-width)" : "w-full"}
                >
                  {gitItems}
                </MenuPopup>
              </Menu>
            </>
          )}
        </ActionGroup>
      )}

      {isPanel && isRepo && showsChanges ? (
        <Tooltip disabled={changesSummary?.full === undefined}>
          <TooltipTrigger
            render={
              <ThreadDetailsControl
                type="button"
                variant="ghost"
                size="sm"
                part="row"
                disabled={!onOpenChanges}
                onClick={onOpenChanges}
                {...prepareDiffPanelOnHover}
              />
            }
          >
            <FileDiffIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
            <span className={cn("flex-1 text-left", THREAD_DETAILS_PANEL_LABEL_CLASS)}>
              Changes
            </span>
            {changesSummary ? (
              <span className="flex items-center gap-1 font-mono text-2xs tabular-nums">
                {changesSummary.insertions || changesSummary.deletions ? (
                  <>
                    {changesSummary.insertions ? (
                      <span className="text-success-foreground">{changesSummary.insertions}</span>
                    ) : null}
                    {changesSummary.deletions ? (
                      <span className="text-destructive">{changesSummary.deletions}</span>
                    ) : null}
                  </>
                ) : (
                  <span className="font-sans text-xs text-muted-foreground">
                    {changedFileCount === 0
                      ? "None"
                      : gitStatusForActions?.branchChanges?.files === undefined
                        ? workingTreeCount(allFiles, renames)
                        : `${changedFileCount.toLocaleString()} ${changedFileCount === 1 ? "file" : "files"}`}
                  </span>
                )}
              </span>
            ) : null}
          </TooltipTrigger>
          {changesSummary?.full ? <TooltipPopup>{changesSummary.full}</TooltipPopup> : null}
        </Tooltip>
      ) : null}

      <Dialog
        open={isCommitDialogOpen}
        onOpenChange={(open) => {
          if (!open) closeCommitDialog();
        }}
      >
        <DialogPopup className="max-w-3xl" initialFocus={commitMessageRef}>
          <DialogHeader>
            <DialogTitle>{COMMIT_DIALOG_TITLE}</DialogTitle>
            <DialogDescription>
              <span className="flex items-center gap-2">
                <GitBranchIcon aria-hidden className="size-4 shrink-0" />
                <span className="min-w-0 wrap-anywhere">
                  <span className="sr-only">Branch </span>
                  {gitStatusForActions?.refName != null
                    ? label("Branch", gitStatusForActions.refName, gitStatusForActions.refName)
                    : "(detached HEAD)"}
                </span>
                {isDefaultRef && (
                  <span className="shrink-0 text-xs text-warning-foreground">Default branch</span>
                )}
              </span>
              {commitBranchChanged && (
                <span className="text-warning-foreground">
                  The branch changed. Close this dialog and check the current branch before
                  committing.
                </span>
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <CommitFiles
              key={commitOpening}
              files={allFiles}
              renames={renames}
              selected={selectedFiles}
              onSelect={setChosenFiles}
              onOpen={canOperateThread && workingTreeRoot !== null ? openChangedFileInEditor : null}
            />
            <div className="space-y-1">
              <p className="text-sm font-medium">Commit message (optional)</p>
              <Textarea
                ref={commitMessageRef}
                aria-label="Commit message"
                aria-invalid={messageError !== null}
                value={dialogCommitMessage}
                onChange={(event) => setDialogCommitMessage(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey)) return;
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                  event.preventDefault();
                  if (canWriteSourceControl && !commitBlocked && !event.repeat)
                    runDialogAction(false);
                }}
                placeholder="Leave empty to auto-generate"
                size="sm"
              />
              {messageError && (
                <p role="alert" className="text-xs text-destructive">
                  {messageError}
                </p>
              )}
            </div>
          </DialogPanel>
          <DialogFooter variant="bare">
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                closeCommitDialog();
                editCommitDraft(successScopeKey, { message: "", files: null });
              }}
            >
              Cancel
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={!canChangeThreadBranch || commitBlocked}
              onClick={() => beforeNewBranch(() => runDialogAction(true))}
            >
              Commit on new branch
            </Button>
            <Button
              size="sm"
              disabled={!canWriteSourceControl || commitBlocked}
              onClick={() => runDialogAction(false)}
            >
              Commit
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>

      <PublishRepositoryDialog
        key={successScopeKey}
        open={isPublishDialogOpen}
        onOpenChange={setIsPublishDialogOpen}
        environmentId={activeEnvironmentId}
        threadRef={activeThreadRef}
        gitCwd={gitCwd}
      />

      <Dialog
        open={pendingDefaultBranchAction !== null}
        onOpenChange={(open) => {
          if (!open) {
            setPendingDefaultBranchAction(null);
          }
        }}
      >
        <DialogPopup className="max-w-xl">
          <DialogHeader>
            <DialogTitle>
              {pendingDefaultBranchActionCopy?.title ?? "Run action on default branch?"}
            </DialogTitle>
            <DialogDescription>
              {confirmationProblem ?? pendingDefaultBranchActionCopy?.description}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter variant="bare" className="sm:flex-wrap sm:items-center">
            <Button
              className="w-full sm:mr-auto sm:w-auto"
              variant="outline"
              size="sm"
              onClick={() => setPendingDefaultBranchAction(null)}
            >
              Cancel
            </Button>
            <Button
              className="w-full max-w-full sm:w-auto"
              variant="outline"
              size="sm-multiline"
              onClick={continuePendingDefaultBranchAction}
              disabled={!canWriteSourceControl || confirmationProblem !== null}
            >
              {pendingDefaultBranchActionCopy?.continueLabel ?? "Continue"}
            </Button>
            <Button
              className="w-full max-w-full sm:w-auto"
              size="sm-multiline"
              onClick={() => beforeNewBranch(checkoutFeatureBranchAndContinuePendingAction)}
              disabled={!canChangeThreadBranch || confirmationProblem !== null}
            >
              Use a new branch
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}
