import type { OrchestrationV2ThreadProjection, VcsStatusResult } from "@t3tools/contracts";
import { isAbsolutePath, workspaceRelativeFilePath } from "@t3tools/shared/path";
import { resolveDiffPathForWorkspace } from "../diffFileActions";
import type { TurnDiffSummary } from "../types";

/**
 * Names the latest thing after which files on disk may have changed: a settled item, the end of a
 * turn, a rewind, or a commit, pull or branch switch in this app (`gitChanges` counts them). File tools are explicit; completed commands are included because a shell
 * command can mutate the workspace without reporting the paths it touched. An undone turn's
 * checkpoint stays in the list as a stale one, so the latest that is kept tells of a rewind.
 */
export function deriveWorkspaceMutationId(
  visibleTurnItems: OrchestrationV2ThreadProjection["visibleTurnItems"],
  turnDiffSummaries: ReadonlyArray<Pick<TurnDiffSummary, "completedAt" | "status">>,
  gitChanges: number,
): string | null {
  const item = visibleTurnItems.findLast(
    ({ item }) =>
      (item.type === "command_execution" || item.type === "file_change") &&
      item.status !== "pending" &&
      item.status !== "running" &&
      item.status !== "waiting",
  )?.item;
  const latest = turnDiffSummaries.at(-1);
  if (item === undefined && latest === undefined && gitChanges === 0) return null;
  const kept = turnDiffSummaries.findLast(({ status }) => status !== "stale");
  return JSON.stringify([
    item?.id ?? null,
    latest?.completedAt ?? null,
    kept?.completedAt ?? null,
    gitChanges,
  ]);
}

/**
 * What Git last said of one open file. Its own chat is not all that changes a file: a subagent,
 * another chat or a terminal does so too, and only the folder's Git status tells of those.
 */
export function openFileChange(
  relativePath: string | null,
  files: VcsStatusResult["workingTree"]["files"] | undefined,
  workspace?: {
    readonly cwd?: string | undefined;
    readonly rootPath?: string | undefined;
  },
): string | null {
  if (relativePath === null || files === undefined) return null;
  const normalized =
    workspace?.cwd !== undefined && isAbsolutePath(relativePath)
      ? workspaceRelativeFilePath(relativePath, workspace.cwd)
      : relativePath.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
  if (normalized === null || normalized === ".") return null;
  // When both the chat's folder and repository root are known, resolve each Git path
  // to the chat's folder so sibling packages with the same filename cannot collide.
  const file =
    workspace?.cwd !== undefined && workspace.rootPath !== undefined
      ? files.find(
          ({ path }) =>
            resolveDiffPathForWorkspace({
              filePath: path,
              workspaceRoot: workspace.cwd,
              repositoryRoot: workspace.rootPath,
            }) === normalized,
        )
      : (files.find(({ path }) => path === normalized) ??
        files.find(({ path }) => path.endsWith(`/${normalized}`)));
  return file === undefined ? null : `${file.insertions}:${file.deletions}`;
}
