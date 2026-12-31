/**
 * Right-click actions for a workspace file: reveal it in the environment's
 * file manager and open it in an editor. Reuse the chat file-chip menu's
 * machinery: reveal rides `shell.openInEditor` with `reveal: true`, which the
 * server only honors when its `shellRevealInFileManager` config flag is set.
 * Editors of a chat on another computer open here, over SSH.
 */
import {
  EDITORS,
  type ContextMenuItem,
  type EditorId,
  type EnvironmentId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import { useCallback, useMemo } from "react";
import { privacyLabel } from "@t3tools/client-runtime/privacy";

import { resolveDiffPathForWorkspace } from "./diffFileActions";
import {
  revealInFileExplorerLabelForKind,
  revealInFileExplorerLabelForOs,
} from "~/components/preview/fileExplorerLabel";
import { canCopyFile, copyLinkedFile } from "./lib/copyFile";
import { readLocalApi } from "./localApi";
import { openPathOverSsh, useRemoteCapableEditors, useRemoteOpenState } from "./remoteOpen";
import { serverEnvironment } from "./state/server";
import { shellEnvironment } from "./state/shell";
import { useAtomCommand } from "./state/use-atom-command";
import { resolvePathLinkTarget } from "@t3tools/shared/fileLinks";
import { toastManager } from "./components/ui/toast";
import { useAtomValue } from "@effect/atom-react";

export type FileContextMenuAction =
  | "reveal-in-folder"
  | "open"
  | "open-diff"
  | "copy-file"
  /** Submenu parent; never the activated id. */
  | "open-with"
  | `editor:${EditorId}`;

export interface FileContextMenuTarget {
  readonly environmentId: EnvironmentId | null;
  /** The chat whose file this is. "Copy file" needs it. */
  readonly threadId?: ThreadId | undefined;
  readonly isDirectory?: boolean | undefined;
  /** Repo- or workspace-relative file path, as shown in diffs. */
  readonly filePath: string;
  readonly workspaceRoot: string | undefined;
  readonly repositoryRoot?: string | undefined;
  readonly openDiff?: (() => void) | undefined;
}

export type WorkspaceDiffAction = (relativePath: string) => (() => void) | undefined;

/** Resolve only on right-click. Git and checkpoints use repository-relative paths. */
export function workspaceFileDiff(
  relativePath: string,
  workspaceRoot: string,
  workingTree:
    | { readonly rootPath?: string | undefined; readonly files: ReadonlyArray<{ path: string }> }
    | undefined,
  turns: ReadonlyArray<{ runId: RunId; status: string; files: ReadonlyArray<{ path: string }> }>,
) {
  const matches = ({ path }: { path: string }) =>
    resolveDiffPathForWorkspace({
      filePath: path,
      workspaceRoot,
      repositoryRoot: workingTree?.rootPath,
    }) === relativePath;
  const file = workingTree?.files.find(matches);
  if (file) return { kind: "unstaged" as const, path: file.path };
  for (let index = turns.length - 1; index >= 0; index--) {
    const turn = turns[index]!;
    if (turn.status !== "ready") continue;
    const changed = turn.files.find(matches);
    if (changed) return { kind: "turn" as const, runId: turn.runId, path: changed.path };
  }
}

/**
 * Absolute path on the environment host for a diff-style target, resolving
 * repo-relative paths through the workspace root like every other diff
 * surface. Returns null when the path cannot be resolved, which callers must
 * treat as "no file actions available".
 */
export function resolveFileContextMenuAbsolutePath(target: FileContextMenuTarget): string | null {
  const workspaceFilePath = resolveDiffPathForWorkspace({
    filePath: target.filePath,
    workspaceRoot: target.workspaceRoot,
    repositoryRoot: target.repositoryRoot,
  });
  if (workspaceFilePath === null) return null;
  if (target.workspaceRoot === undefined) {
    return workspaceFilePath.startsWith("/") || /^[a-zA-Z]:/.test(workspaceFilePath)
      ? workspaceFilePath
      : null;
  }
  return resolvePathLinkTarget(workspaceFilePath, target.workspaceRoot);
}

const EDITOR_LABEL_BY_ID = new Map(EDITORS.map((editor) => [editor.id, editor.label]));

export interface FileContextMenuCapabilities {
  readonly revealLabel: string | undefined;
  readonly canOpenDefault: boolean;
  readonly editorIds: ReadonlyArray<EditorId>;
}

/**
 * Menu items for a resolved file, offering only what the environment's config
 * advertises: default-app open, reveal (with server-provided wording), and an
 * "Open with" submenu of detected editors. Empty when nothing can act.
 */
export function buildFileContextMenuItems(input: {
  readonly hasAbsolutePath: boolean;
  readonly canOpenDiff?: boolean;
  readonly canCopyFile?: boolean;
  readonly capabilities: FileContextMenuCapabilities;
}): readonly ContextMenuItem<FileContextMenuAction>[] {
  const items: ContextMenuItem<FileContextMenuAction>[] = [];
  if (input.canOpenDiff) items.push({ id: "open-diff", label: "Open diff" });
  if (!input.hasAbsolutePath) return items;
  if (input.capabilities.canOpenDefault) {
    items.push({ id: "open", label: "Open", icon: "pencil" });
  }
  if (input.capabilities.revealLabel !== undefined) {
    items.push({
      id: "reveal-in-folder",
      label: input.capabilities.revealLabel,
      icon: "folder-tree",
    });
  }
  const editorIds = input.capabilities.editorIds.filter((id) => id !== "file-manager");
  if (editorIds.length > 0) {
    items.push({
      id: "open-with",
      label: "Open with",
      children: editorIds.map((editorId) => ({
        id: `editor:${editorId}` as FileContextMenuAction,
        label: EDITOR_LABEL_BY_ID.get(editorId) ?? editorId,
      })),
    });
  }
  if (input.canCopyFile) items.push({ id: "copy-file", label: "Copy file" });
  return items;
}

/**
 * Context-menu actions for files. The environment id is fixed per component
 * (a thread's environment, a file browser's environment), so capabilities
 * resolve once per hook call.
 */
/** Builds and dispatches the file context menu for one environment's files. */
export function useFileContextMenu(environmentId: EnvironmentId | null) {
  const openInEditor = useAtomCommand(shellEnvironment.openInEditor, { reportFailure: false });
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const remote = useRemoteOpenState(environmentId);
  const remoteCapableEditors = useRemoteCapableEditors();

  return useMemo(() => {
    const availableEditors = serverConfig?.availableEditors ?? [];
    const sshHost = remote.mode === "remote-links" ? remote.host.host : null;
    const capabilities: FileContextMenuCapabilities = {
      // The reveal wording comes from the server because on WSL the reveal can
      // run through Windows File Explorer even though the host reports Linux.
      revealLabel:
        environmentId !== null &&
        serverConfig?.shellRevealInFileManager === true &&
        serverConfig.availableEditors.includes("file-manager")
          ? serverConfig.shellRevealInFileManagerKind === undefined
            ? revealInFileExplorerLabelForOs(serverConfig.environment.platform.os)
            : revealInFileExplorerLabelForKind(serverConfig.shellRevealInFileManagerKind)
          : undefined,
      canOpenDefault: availableEditors.includes("file-manager"),
      // An editor of the other computer would open where nobody sees it.
      editorIds:
        remote.mode === "local-exec"
          ? availableEditors
          : sshHost === null
            ? []
            : remoteCapableEditors,
    };

    const activate = async (
      action: FileContextMenuAction,
      target: FileContextMenuTarget,
    ): Promise<void> => {
      if (action === "open-diff") return target.openDiff?.();
      const absolutePath = resolveFileContextMenuAbsolutePath(target);
      if (absolutePath === null || environmentId === null) return;
      if (action === "copy-file") {
        if (target.threadId)
          await copyLinkedFile({ environmentId, threadId: target.threadId, absolutePath });
        return;
      }

      const reveal = action === "reveal-in-folder";
      const editor =
        action === "open" || reveal
          ? ("file-manager" as const)
          : (action.slice("editor:".length) as EditorId);
      if (action !== "open" && !reveal && !capabilities.editorIds.includes(editor)) return;

      const opened =
        sshHost !== null && editor !== "file-manager"
          ? await openPathOverSsh({ editor, host: sshHost, absolutePath, file: true })
          : (
              await openInEditor({
                environmentId,
                input: { cwd: absolutePath, editor, ...(reveal ? { reveal: true } : {}) },
              })
            )._tag !== "Failure";
      if (opened) return;
      toastManager.add({
        type: "error",
        title:
          action === "open"
            ? "Could not open file"
            : reveal
              ? "Could not reveal file"
              : `Could not open in ${EDITOR_LABEL_BY_ID.get(editor) ?? editor}`,
        description: absolutePath,
        data: {
          whenNamesHidden: {
            description: privacyLabel(
              true,
              target.isDirectory ? "Folder" : "File",
              target.filePath,
              absolutePath,
            ),
          },
        },
      });
    };

    const buildItems = (target: FileContextMenuTarget) =>
      buildFileContextMenuItems({
        hasAbsolutePath: resolveFileContextMenuAbsolutePath(target) !== null,
        canOpenDiff: target.openDiff !== undefined,
        canCopyFile:
          target.threadId !== undefined &&
          target.isDirectory !== true &&
          canCopyFile(environmentId),
        capabilities,
      });
    const show = async (
      target: FileContextMenuTarget,
      position?: { x: number; y: number },
    ): Promise<void> => {
      const api = readLocalApi();
      const items = buildItems(target);
      if (items.length === 0 || api === undefined) return;
      const clicked = await api.contextMenu.show(items, position);
      if (clicked === null) return;
      await activate(clicked as FileContextMenuAction, target);
    };

    return {
      buildItems,
      capabilities,
      activate,
      show,
    };
  }, [environmentId, openInEditor, remote, remoteCapableEditors, serverConfig]);
}

/** Convenience callback for onContextMenu handlers. */
/** Returns an onContextMenu callback that shows the menu at the pointer. */
export function useFileContextMenuHandler(environmentId: EnvironmentId | null) {
  const contextMenu = useFileContextMenu(environmentId);
  return useCallback(
    (target: FileContextMenuTarget, event?: { clientX: number; clientY: number }) => {
      void contextMenu.show(target, event ? { x: event.clientX, y: event.clientY } : undefined);
    },
    [contextMenu],
  );
}
