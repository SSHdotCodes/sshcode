import { usePrivacyLabel } from "~/hooks/usePrivacyMode";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import { Skeleton } from "~/components/ui/skeleton";
import type { EnvironmentId } from "@t3tools/contracts";
import { ArrowLeftIcon, ChevronRightIcon } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { MiddleTruncate } from "~/components/ui/middle-truncate";

import { PierreEntryIcon } from "~/components/chat/PierreEntryIcon";
import {
  Menu,
  MenuGroup,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "~/components/ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { useResolvedTheme } from "~/hooks/useTheme";
import { useWorkspaceMutationRefresh } from "~/hooks/useWorkspaceMutationRefresh";
import { cn } from "~/lib/utils";
import type { fileDragProps } from "~/lib/fileDrag";
import { isAbsolutePath } from "@t3tools/shared/path";

import {
  type FileBreadcrumb,
  fileBreadcrumbChildren,
  fileBreadcrumbParent,
  fileBreadcrumbs,
  visibleBreadcrumbChildren,
} from "./filePath";
import { useProjectEntriesQuery } from "./projectFilesQueryState";

interface FileBreadcrumbsProps {
  readonly cwd: string;
  readonly environmentId: EnvironmentId;
  readonly onOpenFile: (relativePath: string) => void;
  readonly projectName: string;
  readonly relativePath: string;
  readonly isDirectory?: boolean;
  readonly dragProps?: ReturnType<typeof fileDragProps>;
  readonly workspaceMutationId: string | null;
}

function pathLabel(path: string, projectName: string): string {
  return path.slice(path.lastIndexOf("/") + 1) || projectName;
}

function BreadcrumbLabel(props: {
  readonly current?: boolean;
  readonly label: string;
  readonly pathLabel: string;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            className={cn(
              "block rounded-sm px-0.5",
              props.current
                ? "max-w-[100cqw] font-medium text-foreground"
                : "max-w-40 truncate text-muted-foreground",
            )}
          />
        }
      >
        {props.current ? (
          <MiddleTruncate value={props.label} className="align-bottom" showTitle={false} />
        ) : (
          props.label
        )}
      </TooltipTrigger>
      <TooltipPopup side="top">{props.pathLabel}</TooltipPopup>
    </Tooltip>
  );
}

function BreadcrumbMenuContent(props: {
  readonly cwd: string;
  readonly currentFilePath: string;
  readonly directoryPath: string;
  readonly environmentId: EnvironmentId;
  readonly onDirectoryChange: (path: string) => void;
  readonly onOpenChange: (open: boolean) => void;
  readonly onOpenFile: (path: string) => void;
  readonly projectName: string;
  readonly rootPath: string;
  readonly workspaceMutationId: string | null;
}) {
  const label = usePrivacyLabel();
  const entryLabel = (entry: { path: string; kind: string; label: string }, path = false) =>
    label(entry.kind === "file" ? "File" : "Folder", entry.path, path ? entry.path : entry.label);
  const entriesQuery = useProjectEntriesQuery(props.environmentId, props.cwd, props.directoryPath);
  useWorkspaceMutationRefresh({
    mutationId: props.workspaceMutationId,
    refresh: entriesQuery.refresh,
    resourceKey: `files:${props.environmentId}:${props.cwd}`,
  });
  const resolvedTheme = useResolvedTheme();
  const entries = entriesQuery.data?.entries ?? [];
  const entriesTruncated = entriesQuery.data?.truncated ?? false;
  const children = useMemo(
    () => fileBreadcrumbChildren(entries, props.directoryPath),
    [entries, props.directoryPath],
  );
  const visibleChildren = useMemo(
    () => visibleBreadcrumbChildren(children, props.currentFilePath),
    [children, props.currentFilePath],
  );
  const directoryAvailable = entriesQuery.data !== null;
  const parentPath = fileBreadcrumbParent(props.directoryPath);
  const canGoBack =
    props.directoryPath !== props.rootPath &&
    parentPath !== null &&
    (props.rootPath === "" ||
      parentPath === props.rootPath ||
      parentPath.startsWith(`${props.rootPath}/`));

  return (
    <MenuPopup
      align="start"
      side="bottom"
      onKeyDown={(event) => {
        if (event.key !== "ArrowLeft" || !canGoBack || parentPath === null) return;
        event.preventDefault();
        event.stopPropagation();
        props.onDirectoryChange(parentPath);
      }}
    >
      {canGoBack && parentPath !== null ? (
        <>
          <MenuItem closeOnClick={false} onClick={() => props.onDirectoryChange(parentPath)}>
            <ArrowLeftIcon />
            <span className="truncate">
              Back to{" "}
              {parentPath
                ? label("Folder", parentPath, pathLabel(parentPath, props.projectName))
                : props.projectName}
            </span>
          </MenuItem>
          <MenuSeparator />
        </>
      ) : null}
      <MenuGroup key={props.directoryPath}>
        {entriesQuery.isPending && entriesQuery.data === null ? (
          <div
            role="status"
            aria-label="Loading folder…"
            className="flex min-w-40 flex-col gap-2 px-2 py-2"
          >
            <span className="sr-only">Loading folder…</span>
            <div aria-hidden="true" className="flex items-center gap-2">
              <Skeleton className="size-3.5 shrink-0" />
              <Skeleton shape="pill" className="h-2.5 w-24" />
            </div>
            <div aria-hidden="true" className="flex items-center gap-2">
              <Skeleton className="size-3.5 shrink-0" />
              <Skeleton shape="pill" className="h-2.5 w-32" />
            </div>
          </div>
        ) : entriesQuery.error && entriesQuery.data === null ? (
          <MenuItem closeOnClick={false} onClick={entriesQuery.refresh}>
            <RefreshIcon refreshing={entriesQuery.isPending} />
            <span className="min-w-0 flex-1 truncate">Could not load. Try again</span>
          </MenuItem>
        ) : !directoryAvailable && !entriesTruncated ? (
          <MenuItem disabled>This folder is no longer available.</MenuItem>
        ) : children.length === 0 ? (
          <MenuItem disabled>
            {entriesTruncated
              ? "No entries from this folder are available in the partial workspace index."
              : "This folder is empty."}
          </MenuItem>
        ) : (
          // Files form a radio group keyed by path so the open file is marked as checked;
          // directories only navigate the menu, so they stay plain items.
          <MenuRadioGroup
            value={props.currentFilePath}
            onValueChange={(path) => {
              props.onOpenChange(false);
              props.onOpenFile(path);
            }}
          >
            {visibleChildren.entries.map((entry) => {
              const isCurrentFile = entry.kind === "file" && entry.path === props.currentFilePath;
              const row = (
                <>
                  <PierreEntryIcon pathValue={entry.path} kind={entry.kind} theme={resolvedTheme} />
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <span
                          className={cn(
                            "min-w-0 flex-1 truncate",
                            entry.ignored && "text-muted-foreground",
                          )}
                        />
                      }
                    >
                      {entryLabel(entry)}
                    </TooltipTrigger>
                    <TooltipPopup side="right">{entryLabel(entry, true)}</TooltipPopup>
                  </Tooltip>
                </>
              );
              return entry.kind === "directory" ? (
                <MenuItem
                  key={entry.path}
                  closeOnClick={false}
                  onClick={() => props.onDirectoryChange(entry.path)}
                >
                  {row}
                  <ChevronRightIcon />
                </MenuItem>
              ) : (
                <MenuRadioItem
                  key={entry.path}
                  value={entry.path}
                  closeOnClick
                  aria-current={isCurrentFile ? "page" : undefined}
                >
                  <span className="flex min-w-0 items-center gap-2">{row}</span>
                </MenuRadioItem>
              );
            })}
            {visibleChildren.currentEntryOutsideLimit ? (
              <>
                <MenuSeparator />
                <MenuRadioItem
                  key={visibleChildren.currentEntryOutsideLimit.path}
                  value={visibleChildren.currentEntryOutsideLimit.path}
                  closeOnClick
                  aria-current="page"
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <PierreEntryIcon
                      pathValue={visibleChildren.currentEntryOutsideLimit.path}
                      kind={visibleChildren.currentEntryOutsideLimit.kind}
                      theme={resolvedTheme}
                    />
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <span
                            className={cn(
                              "min-w-0 flex-1 truncate",
                              visibleChildren.currentEntryOutsideLimit.ignored &&
                                "text-muted-foreground",
                            )}
                          />
                        }
                      >
                        {entryLabel(visibleChildren.currentEntryOutsideLimit)}
                      </TooltipTrigger>
                      <TooltipPopup side="right">
                        {entryLabel(visibleChildren.currentEntryOutsideLimit, true)}
                      </TooltipPopup>
                    </Tooltip>
                  </span>
                </MenuRadioItem>
              </>
            ) : null}
          </MenuRadioGroup>
        )}
      </MenuGroup>
      {entriesQuery.error && entriesQuery.data !== null ? (
        <>
          <MenuSeparator />
          <MenuItem closeOnClick={false} onClick={entriesQuery.refresh}>
            <RefreshIcon refreshing={entriesQuery.isPending} />
            Refresh failed — retry
          </MenuItem>
        </>
      ) : null}
      {visibleChildren.omittedCount > 0 || entriesTruncated ? (
        <>
          <MenuSeparator />
          <MenuItem disabled>
            {visibleChildren.omittedCount > 0
              ? entriesTruncated
                ? "More items not shown. Open Files to browse all."
                : `${visibleChildren.omittedCount.toLocaleString()} more ${visibleChildren.omittedCount === 1 ? "item" : "items"}. Open Files to browse all.`
              : "Some workspace entries are not shown."}
          </MenuItem>
        </>
      ) : null}
    </MenuPopup>
  );
}

function DirectoryBreadcrumb(props: FileBreadcrumbsProps & { readonly crumb: FileBreadcrumb }) {
  const [open, setOpen] = useState(false);
  const label = usePrivacyLabel();
  const [directoryPath, setDirectoryPath] = useState(props.crumb.path);

  useEffect(() => {
    setOpen(false);
    setDirectoryPath(props.crumb.path);
  }, [props.crumb.path, props.relativePath]);

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (nextOpen) setDirectoryPath(props.crumb.path);
  };

  return (
    <Menu open={open} onOpenChange={handleOpenChange}>
      <Tooltip>
        <TooltipTrigger
          render={
            <MenuTrigger
              render={
                <button
                  type="button"
                  aria-label={`Browse ${props.crumb.label}`}
                  className="relative block max-w-40 cursor-pointer rounded-sm px-0.5 text-left text-muted-foreground outline-none pointer-coarse:after:-inset-y-3 pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:bg-accent data-popup-open:text-foreground"
                />
              }
            />
          }
        >
          <span className="block truncate">{props.crumb.label}</span>
        </TooltipTrigger>
        <TooltipPopup side="top">
          {props.crumb.path
            ? label("Folder", props.crumb.path, props.crumb.path)
            : props.projectName}
        </TooltipPopup>
      </Tooltip>
      {open ? (
        <BreadcrumbMenuContent
          cwd={props.cwd}
          currentFilePath={props.relativePath}
          directoryPath={directoryPath}
          environmentId={props.environmentId}
          onDirectoryChange={setDirectoryPath}
          onOpenChange={handleOpenChange}
          onOpenFile={props.onOpenFile}
          projectName={props.projectName}
          rootPath={props.crumb.path}
          workspaceMutationId={props.workspaceMutationId}
        />
      ) : null}
    </Menu>
  );
}

export function FileBreadcrumbs(props: FileBreadcrumbsProps) {
  const label = usePrivacyLabel();
  const hostPath = isAbsolutePath(props.relativePath);
  const breadcrumbs = useMemo(
    () => fileBreadcrumbs(props.projectName, props.relativePath),
    [props.projectName, props.relativePath],
  );

  return breadcrumbs.map((item, index) => {
    const kind = item.kind === "file" && !props.isDirectory ? "File" : "Folder";
    const crumb =
      item.kind === "project" ? item : { ...item, label: label(kind, item.path, item.label) };
    return (
      <div key={crumb.path || "project"} className="flex min-w-0 shrink-0 items-center">
        {index > 0 ? (
          <ChevronRightIcon className="mx-1 size-3.5 shrink-0 text-muted-foreground/60" />
        ) : null}
        {crumb.kind === "file" && !props.isDirectory ? (
          <span aria-current="page" {...props.dragProps}>
            <BreadcrumbLabel
              current
              label={crumb.label}
              pathLabel={label(kind, crumb.path, crumb.path)}
            />
          </span>
        ) : hostPath ? (
          <BreadcrumbLabel label={crumb.label} pathLabel={label(kind, crumb.path, crumb.path)} />
        ) : (
          <DirectoryBreadcrumb {...props} crumb={crumb} />
        )}
      </div>
    );
  });
}
