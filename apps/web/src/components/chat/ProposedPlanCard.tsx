import { privacyLabel } from "@t3tools/client-runtime/privacy";
import { usePrivacyLabel, usePrivacyMode } from "../../hooks/usePrivacyMode";
import { copyHiddenField } from "../../lib/copyHiddenField";
import {
  buildCollapsedProposedPlanPreviewMarkdown,
  proposedPlanFolds,
  proposedPlanTitle,
  stripDisplayedPlanMarkdown,
} from "@t3tools/shared/proposedPlanText";
import { memo, useCallback, useState, useId, useRef } from "react";
import { useFindRevealRef } from "./markdownFindContext";
import { usePersistentDisclosure } from "./usePersistentDisclosure";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { isUnconfirmed } from "@t3tools/client-runtime/state/send-once";
import { toastCommandFailure } from "~/state/commandFailureToast";
import {
  AuthFilesystemWriteScope,
  ProjectWriteFileError,
  type EnvironmentId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import {
  buildProposedPlanMarkdownFilename,
  downloadPlanAsTextFile,
  normalizePlanMarkdownForExport,
} from "../../proposedPlan";
import ChatMarkdown from "../ChatMarkdown";
import { EllipsisIcon } from "lucide-react";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { cn } from "~/lib/utils";
import { Badge } from "../ui/badge";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { showAnchoredCopySuccessToast } from "../ui/anchoredCopyToast";
import { projectEnvironment } from "~/state/projects";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useAtomCommand } from "~/state/use-atom-command";
import { readEnvironmentScope, useEnvironmentScope } from "~/state/session";
import * as Schema from "effect/Schema";

const isWriteFileError = Schema.is(ProjectWriteFileError);

export const ProposedPlanCard = memo(function ProposedPlanCard({
  planMarkdown,
  environmentId,
  threadRef,
  cwd,
  workspaceRoot,
  entryId,
  expandedEntries,
  onToggle,
  findActive = false,
}: {
  planMarkdown: string;
  environmentId: EnvironmentId;
  threadRef?: ScopedThreadRef | undefined;
  cwd: string | undefined;
  workspaceRoot: string | undefined;
  entryId: string;
  /** The chat's opened rows, so an open plan is still open after scrolling away and back. */
  expandedEntries: Set<string>;
  /** Called as the plan opens or closes, so the chat holds its place instead of following its end. */
  onToggle: (entryId: string, collapsed: boolean) => void;
  findActive?: boolean;
}) {
  const [expanded, setExpanded] = usePersistentDisclosure(expandedEntries, `plan:${entryId}`);
  const canWriteFiles = useEnvironmentScope(environmentId, AuthFilesystemWriteScope);
  const [isSaveDialogOpen, setIsSaveDialogOpen] = useState(false);
  const [savePath, setSavePath] = useState("");
  const privateLabel = usePrivacyLabel();
  const hidden = usePrivacyMode();
  /** The path at which another file was found: only a second press of the button replaces it. */
  const [takenPath, setTakenPath] = useState<string | null>(null);
  const [isSavingToWorkspace, setIsSavingToWorkspace] = useState(false);
  const writeProjectFile = useAtomCommand(projectEnvironment.writeFile, {
    reportFailure: false,
  });
  const actionsRef = useRef<HTMLButtonElement>(null);
  const savePathRef = useRef<HTMLInputElement>(null);
  const { copyToClipboard } = useCopyToClipboard({
    target: "plan",
    onCopy: () => showAnchoredCopySuccessToast(actionsRef),
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Could not copy plan",
          data: { whenNamesHidden: { description: "Error details hidden." } },
          description: error instanceof Error ? error.message : "An error occurred while copying.",
        }),
      );
    },
  });
  const savePathInputId = useId();
  const title = proposedPlanTitle(planMarkdown) ?? "Proposed plan";
  const canCollapse = proposedPlanFolds(planMarkdown);
  const displayedPlanMarkdown = stripDisplayedPlanMarkdown(planMarkdown);
  const collapsedPreview = canCollapse
    ? buildCollapsedProposedPlanPreviewMarkdown(planMarkdown, { maxLines: 10 })
    : null;
  const isCollapsed = canCollapse && !expanded;
  // While finding, the full plan stays mounted but clipped, so a match past the
  // preview can be counted and then opened only once it is selected.
  const showPreview = isCollapsed && !findActive;
  const revealForFind = useCallback(() => setExpanded(true), [setExpanded]);
  const findRevealRef = useFindRevealRef(revealForFind);
  const downloadFilename = buildProposedPlanMarkdownFilename(planMarkdown);
  const saveContents = normalizePlanMarkdownForExport(planMarkdown);
  const isPathTaken = takenPath !== null && takenPath === savePath.trim();

  const handleDownload = () => {
    downloadPlanAsTextFile(downloadFilename, saveContents);
  };

  const handleCopyPlan = () => {
    copyToClipboard(saveContents);
  };

  const openSaveDialog = () => {
    if (!canWriteFiles) return;
    if (!workspaceRoot) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Workspace path is unavailable",
          description: "This chat does not have a workspace path to save into.",
        }),
      );
      return;
    }
    setSavePath((existing) => (existing.length > 0 ? existing : downloadFilename));
    setTakenPath(null);
    setIsSaveDialogOpen(true);
  };

  const handleSaveToWorkspace = () => {
    const relativePath = savePath.trim();
    if (!workspaceRoot || !readEnvironmentScope(environmentId, AuthFilesystemWriteScope)) {
      return;
    }
    if (!relativePath) {
      toastManager.add({
        type: "warning",
        title: "Enter a workspace path",
      });
      return;
    }

    setIsSavingToWorkspace(true);
    void (async () => {
      const result = await writeProjectFile({
        environmentId,
        input: {
          cwd: workspaceRoot,
          relativePath,
          contents: saveContents,
          ...(takenPath === relativePath ? {} : { createOnly: true as const }),
        },
      });
      setIsSavingToWorkspace(false);
      if (result._tag === "Success") {
        setIsSaveDialogOpen(false);
        toastManager.add({
          type: "success",
          title: "Plan saved to workspace",
          description: result.value.relativePath,
          data: {
            whenNamesHidden: {
              description: privacyLabel(
                true,
                "File",
                result.value.relativePath,
                result.value.relativePath,
              ),
            },
          },
        });
        return;
      }
      savePathRef.current?.focus();
      const error = squashAtomCommandFailure(result);
      if (isWriteFileError(error) && error.failure === "file_changed") {
        setTakenPath(relativePath);
        return;
      }
      // A replacement may already have landed. Check for a file again on retry.
      if (isUnconfirmed(result)) setTakenPath(null);
      toastCommandFailure(result, "Could not save plan", {
        unconfirmed: "Check the file before saving the plan again.",
      });
    })();
  };

  return (
    <div className="rounded-3xl border border-border/80 bg-card/70 p-4 sm:p-5">
      <div className="flex items-start gap-3">
        <div className="flex min-w-0 flex-1 items-baseline gap-2 pt-1 sm:pt-0.5">
          <Badge variant="secondary">Plan</Badge>
          {/* Same heading level as the message author headings in the timeline,
              so a plan's own headings nest beneath it in the outline. */}
          <h3
            data-thread-find-text="true"
            className="wrap-anywhere text-sm font-medium text-foreground"
          >
            {title}
          </h3>
        </div>
        <Menu>
          <MenuTrigger
            render={
              <Button ref={actionsRef} aria-label="Plan actions" size="icon-xs" variant="outline" />
            }
          >
            <EllipsisIcon aria-hidden="true" className="size-4" />
          </MenuTrigger>
          <MenuPopup align="end">
            <MenuItem onClick={handleCopyPlan}>Copy to clipboard</MenuItem>
            <MenuItem onClick={handleDownload}>Download as markdown</MenuItem>
            <MenuItem
              onClick={openSaveDialog}
              disabled={!canWriteFiles || !workspaceRoot || isSavingToWorkspace}
            >
              Save to workspace
            </MenuItem>
          </MenuPopup>
        </Menu>
      </div>
      <div className="mt-4">
        <div
          ref={findRevealRef}
          className={cn("relative", isCollapsed && "max-h-104 overflow-hidden")}
          data-thread-find-text="true"
          data-thread-find-fold={isCollapsed ? "" : undefined}
        >
          {showPreview ? (
            <ChatMarkdown
              text={collapsedPreview ?? ""}
              cwd={cwd}
              environmentId={environmentId}
              threadRef={threadRef}
              isStreaming={false}
              headingLevelOffset={3}
            />
          ) : (
            <ChatMarkdown
              text={displayedPlanMarkdown}
              cwd={cwd}
              environmentId={environmentId}
              threadRef={threadRef}
              isStreaming={false}
              headingLevelOffset={3}
            />
          )}
          {isCollapsed ? (
            <div className="pointer-events-none absolute inset-x-0 bottom-0 h-24 bg-linear-to-t from-card/95 via-card/80 to-transparent" />
          ) : null}
        </div>
        {canCollapse ? (
          <div className="mt-4 flex justify-center">
            <Button
              size="sm"
              variant="outline"
              aria-expanded={expanded}
              data-scroll-anchor-ignore
              onClick={() => {
                onToggle(entryId, expanded);
                setExpanded(!expanded);
              }}
            >
              {expanded ? "Collapse plan" : "Expand plan"}
            </Button>
          </div>
        ) : null}
      </div>

      <Dialog
        open={isSaveDialogOpen}
        onOpenChange={(open) => {
          if (!isSavingToWorkspace) {
            setIsSaveDialogOpen(open);
          }
        }}
      >
        <DialogPopup className="max-w-xl">
          <DialogHeader>
            <DialogTitle>Save plan to workspace</DialogTitle>
            <DialogDescription>
              Enter a path relative to{" "}
              <code>
                {workspaceRoot == null
                  ? "the workspace"
                  : privateLabel("Folder", workspaceRoot, workspaceRoot)}
              </code>
              .
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <label htmlFor={savePathInputId} className="grid gap-1.5">
              <span className="text-xs font-medium text-foreground">Workspace path</span>
              <Input
                id={savePathInputId}
                ref={savePathRef}
                value={privateLabel("File", savePath, savePath)}
                onCopy={copyHiddenField(hidden, savePath)}
                onChange={(event) => setSavePath(event.target.value)}
                onKeyDown={(event) => {
                  if (
                    event.key !== "Enter" ||
                    event.nativeEvent.isComposing ||
                    event.keyCode === 229
                  )
                    return;
                  event.preventDefault();
                  // Holding Return must never confirm a replacement.
                  if (!event.repeat && !isSavingToWorkspace && !isPathTaken)
                    handleSaveToWorkspace();
                }}
                placeholder={privateLabel("File", downloadFilename, downloadFilename)}
                spellCheck={false}
                readOnly={hidden || isSavingToWorkspace}
              />
            </label>
            {isPathTaken ? (
              <p role="alert" className="mt-2 text-xs text-warning-foreground">
                There's already a file here.{" "}
                {hidden
                  ? "Turn off screen recording privacy to see which one before you replace it."
                  : "Replace its contents?"}
              </p>
            ) : null}
          </DialogPanel>
          <DialogFooter>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setIsSaveDialogOpen(false)}
              disabled={isSavingToWorkspace}
            >
              Cancel
            </Button>
            <Button
              size="sm"
              onClick={(event) => {
                // Save and Replace share a button. The second click cannot confirm an overwrite.
                if (event.detail <= 1) handleSaveToWorkspace();
              }}
              disabled={!canWriteFiles || isSavingToWorkspace || (isPathTaken && hidden)}
            >
              {isSavingToWorkspace ? "Saving…" : isPathTaken ? "Replace" : "Save"}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </div>
  );
});
