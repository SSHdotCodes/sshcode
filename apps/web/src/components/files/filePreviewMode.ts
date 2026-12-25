import type { AssetResource, ProjectReadFileResult, ScopedThreadRef } from "@t3tools/contracts";
import { isAbsolutePath, workspaceRelativeFilePath } from "@t3tools/shared/path";

/** Resolve workspace links before choosing between the explorer and a file preview. */
export function resolveFilePreviewPath(path: string | null, cwd: string): string | null {
  if (path === null) return null;
  return path === "." || workspaceRelativeFilePath(path, cwd) === "." ? null : path;
}

export const isMarkdownPreviewFile = (path: string): boolean => /\.(?:md|mdx)$/i.test(path);

/** Copy only complete text, including the source of a rendered Markdown, HTML, or CSV preview. */
export function copyableFilePreviewContents(
  file: Pick<ProjectReadFileResult, "contents" | "truncated"> | null,
  canPreviewText: boolean,
): string | null {
  return canPreviewText && file && !file.truncated && file.contents.length > 0
    ? file.contents
    : null;
}

export function shouldShowFileExplorer(input: {
  readonly relativePath: string | null;
  readonly explorerOpen: boolean;
  readonly attachmentOpen: boolean;
}): boolean {
  if (input.attachmentOpen || (input.relativePath && isAbsolutePath(input.relativePath))) {
    return false;
  }
  return input.explorerOpen || input.relativePath === null;
}

export function setMarkdownTaskChecked(
  markdown: string,
  markerOffset: number,
  checked: boolean,
): string {
  if (
    markerOffset < 0 ||
    markdown[markerOffset] !== "[" ||
    !/[ xX]/.test(markdown[markerOffset + 1] ?? "") ||
    markdown[markerOffset + 2] !== "]"
  ) {
    return markdown;
  }

  return `${markdown.slice(0, markerOffset + 1)}${checked ? "x" : " "}${markdown.slice(markerOffset + 2)}`;
}

/**
 * The asset for a file the panel shows. A draft has no thread on the server
 * yet, so it names its workspace root instead of a thread to resolve one from.
 */
export function workspaceAssetResource(input: {
  readonly kind: "workspace-file" | "media-file";
  readonly threadRef: ScopedThreadRef;
  readonly draft: boolean;
  readonly workspaceRoot: string;
  readonly absolutePath: string;
}): AssetResource {
  if (input.draft) {
    return {
      _tag: "draft-workspace-file",
      cwd: input.workspaceRoot,
      path:
        input.kind === "workspace-file"
          ? (workspaceRelativeFilePath(input.absolutePath, input.workspaceRoot) ??
            input.absolutePath)
          : input.absolutePath,
    };
  }
  return { _tag: input.kind, threadId: input.threadRef.threadId, path: input.absolutePath };
}
