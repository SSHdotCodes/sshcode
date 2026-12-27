import { FolderGit2Icon, FolderIcon } from "lucide-react";
import { ProjectFavicon, type ProjectFaviconProject } from "./ProjectFavicon";
import { cn } from "~/lib/utils";

import { MiddleTruncate } from "./ui/middle-truncate";

export const COMMAND_PALETTE_META_ICON_CLASS = "size-3 shrink-0 text-muted-foreground/70";

export function CommandPaletteMetaDot() {
  return <span className="shrink-0 text-muted-foreground/50">·</span>;
}

export function ThreadCommandSubtitle(props: {
  project: ProjectFaviconProject | null;
  projectTitle: string | null;
  environmentLabel?: string | null;
  branch: string | null;
  worktreePath: string | null;
  isCurrent: boolean;
  className?: string;
}) {
  const isWorktree = props.worktreePath != null && props.worktreePath.trim().length > 0;
  const WorkspaceIcon = isWorktree ? FolderGit2Icon : FolderIcon;
  const projectLabel = props.projectTitle?.trim() || null;
  const branchLabel = props.branch?.trim() || null;

  if (!projectLabel && !branchLabel && !props.isCurrent) {
    return null;
  }

  return (
    <span
      className={cn(
        "inline-flex min-w-0 max-w-full items-center gap-1 text-xs text-muted-foreground",
        props.className,
      )}
    >
      {projectLabel ? (
        <span className="inline-flex min-w-0 items-center gap-1">
          {props.project ? (
            <ProjectFavicon project={props.project} className="size-3 shrink-0" />
          ) : null}
          <span className="min-w-0 truncate">{projectLabel}</span>
          {props.environmentLabel ? (
            <>
              <CommandPaletteMetaDot />
              <span className="shrink-0">{props.environmentLabel}</span>
            </>
          ) : null}
        </span>
      ) : null}

      {branchLabel ? (
        <>
          {projectLabel ? <CommandPaletteMetaDot /> : null}
          <span className="inline-flex min-w-0 items-center gap-1">
            <WorkspaceIcon className={COMMAND_PALETTE_META_ICON_CLASS} aria-hidden />
            <MiddleTruncate value={branchLabel} />
          </span>
        </>
      ) : null}

      {props.isCurrent ? (
        <>
          {projectLabel || branchLabel ? <CommandPaletteMetaDot /> : null}
          <span className="shrink-0">Current chat</span>
        </>
      ) : null}
    </span>
  );
}
