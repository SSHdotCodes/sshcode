import type { EnvironmentId, VcsListRefsResult } from "@t3tools/contracts";
import { ChevronDownIcon, GitBranchIcon } from "lucide-react";
import { useDeferredValue, useMemo, useState } from "react";

import { usePrivacyLabel } from "../hooks/usePrivacyMode";
import { usePaginatedBranches } from "../state/queries";
import { BranchPicker, BranchPickerRefItem } from "./BranchPicker";
import { resolveBranchTriggerLabel, sanitizeNewRefName } from "./BranchToolbar.logic";
import { MiddleTruncate } from "./ui/middle-truncate";
import { Button } from "./ui/button";
import { ComboboxTrigger } from "./ui/combobox";

/** Select a future worktree's base without changing the project's current checkout. */
export function WorktreeBaseBranchPicker({
  environmentId,
  baseRefs,
  cwd,
  value,
  onValueChange,
  startFromOrigin,
  onStartFromOriginChange,
  disabled = false,
  id,
}: {
  environmentId: EnvironmentId;
  baseRefs: VcsListRefsResult | null;
  cwd: string | null;
  value: string;
  onValueChange: (branch: string) => void;
  startFromOrigin: boolean;
  onStartFromOriginChange: (checked: boolean) => void;
  disabled?: boolean;
  id?: string;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query.trim());
  const branches = usePaginatedBranches({
    environmentId,
    cwd: open ? cwd : null,
    query: sanitizeNewRefName(deferredQuery),
  });
  const listedSelectedRef = value
    ? branches.refs.find((branch) => branch.name === value)
    : undefined;
  const selectedRef = listedSelectedRef ?? baseRefs?.refs.find((branch) => branch.name === value);
  const hasPrimaryRemote = (branches.data ?? baseRefs)?.hasPrimaryRemote;
  const label = resolveBranchTriggerLabel({
    activeWorktreePath: null,
    effectiveEnvMode: "worktree",
    resolvedActiveBranch: value || null,
    resolvedActiveBranchIsRemote: selectedRef ? selectedRef.isRemote === true : null,
    startFromOrigin,
    hasPrimaryRemote,
  });
  const shownLabel = usePrivacyLabel()("Branch", value, label);
  const branchByName = useMemo(
    () => new Map(branches.refs.map((branch) => [branch.name, branch])),
    [branches.refs],
  );
  const items = [...branchByName.keys()];
  const isLoading = query.trim() !== deferredQuery || (branches.isPending && !branches.data);
  const hasNextPage = branches.data?.nextCursor != null;
  const statusText =
    branches.isPending && branches.data === null
      ? "Loading branches…"
      : branches.isFetchingNextPage
        ? "Loading more branches…"
        : (branches.error ??
          (hasNextPage
            ? `Showing ${branches.refs.length} of ${branches.data?.totalCount} refs`
            : null));
  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (!next) setQuery("");
  };
  return (
    <BranchPicker
      items={items}
      filteredItems={items}
      value={value || null}
      query={query}
      resultsQuery={deferredQuery}
      isLoading={isLoading}
      onQueryChange={setQuery}
      open={open && !disabled}
      onOpenChange={handleOpenChange}
      onSelectItem={(name) => {
        onValueChange(name);
        handleOpenChange(false);
      }}
      hasNextPage={hasNextPage}
      isFetchingNextPage={branches.isFetchingNextPage}
      onLoadNext={branches.loadNext}
      statusText={statusText}
      originControl={
        hasPrimaryRemote !== false
          ? { checked: startFromOrigin, onCheckedChange: onStartFromOriginChange }
          : undefined
      }
      popupProps={{ align: "start", side: "bottom", className: "flex w-80 flex-col" }}
      renderItem={(name, index) => {
        const branch = branchByName.get(name);
        return branch ? (
          <BranchPickerRefItem
            branch={branch}
            projectCwd={cwd}
            index={index}
            onClick={() => {
              onValueChange(branch.name);
              handleOpenChange(false);
            }}
          />
        ) : null;
      }}
    >
      <ComboboxTrigger
        id={id}
        disabled={disabled || !cwd}
        render={<Button variant="outline" size="sm" />}
        className="w-full justify-between "
      >
        <GitBranchIcon className="size-3.5 shrink-0 text-muted-foreground" />
        <MiddleTruncate value={value ? shownLabel : label} className="flex-1 text-left" />
        <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
      </ComboboxTrigger>
    </BranchPicker>
  );
}
