import { fileBasename, workspaceRelativeFilePath } from "@t3tools/shared/path";
import { isWorkspaceBrowserPreviewPath } from "@t3tools/shared/filePreview";
import {
  fileLinkRange,
  inlineCodeFilePathCandidate,
  inlineCodePathNamesFromWorkspaceRoot,
  normalizeMarkdownLinkDestination,
  resolveMarkdownFileLinkTarget,
  safeDecodeURIComponent,
} from "@t3tools/shared/markdownLinks";
import { parseFileUrlHref, splitFilePathPosition } from "@t3tools/shared/fileLinks";

import { formatWorkspaceRelativePath } from "./filePathDisplay";
import { isTerminalLinkActivation } from "./terminal-links";

export interface MarkdownFileLinkMeta {
  filePath: string;
  targetPath: string;
  displayPath: string;
  workspaceRelativePath: string | null;
  basename: string;
  line?: number;
  column?: number;
  /** The last line of a range such as `:12-20`. */
  endLine?: number;
  /** The heading of a Markdown file that the link names, as in `guide.md#setup`. */
  heading?: string;
}

export function shouldOpenMarkdownFileLinkInEditor(
  event: Pick<MouseEvent, "metaKey" | "ctrlKey">,
  platform?: string,
): boolean {
  return isTerminalLinkActivation(event, platform);
}

export function shouldOpenMarkdownFileLinkInBrowserByDefault(path: string): boolean {
  // A decoded file link may have a literal # or ? in the folder or filename.
  const file = isWorkspaceBrowserPreviewPath(path) ? path : path.split(/[?#]/, 1)[0];
  return /\.pdf$/i.test(file ?? "");
}

export function rewriteMarkdownFileUriHref(href: string | undefined): string | null {
  if (!href) return null;
  const target = parseFileUrlHref(normalizeMarkdownLinkDestination(href));
  return target ? `${target.path}${target.hash}` : null;
}

/**
 * Inline code spans mostly hold identifiers, commands, and refs (`node.meta`,
 * `origin/main`) rather than deliberate link destinations, so auto-linking
 * them demands stronger path evidence than an explicit markdown link does:
 * an unambiguous path prefix, a file extension, or a :line suffix.
 */
export function resolveInlineCodeFileLinkMeta(
  codeText: string,
  cwd?: string,
  baseDir: string | undefined = cwd,
): MarkdownFileLinkMeta | null {
  const candidate = inlineCodeFilePathCandidate(codeText);
  if (candidate === null) return null;

  return resolveMarkdownFileLinkMeta(
    candidate,
    cwd,
    inlineCodePathNamesFromWorkspaceRoot(candidate, cwd, baseDir) ? cwd : baseDir,
  );
}

export function resolveMarkdownFileLinkMeta(
  href: string | undefined,
  cwd?: string,
  baseDir: string | undefined = cwd,
): MarkdownFileLinkMeta | null {
  const targetPath = resolveMarkdownFileLinkTarget(href, cwd, baseDir);
  if (!href || !targetPath) return null;
  const meta = { ...buildFileLinkMetaFromTarget(targetPath, cwd), ...fileLinkRange(href) };
  const heading = /\.mdx?#(.+)$/i.exec(normalizeMarkdownLinkDestination(href))?.[1];
  return heading === undefined || meta.line !== undefined
    ? meta
    : { ...meta, heading: safeDecodeURIComponent(heading) };
}

function buildFileLinkMetaFromTarget(targetPath: string, cwd?: string): MarkdownFileLinkMeta {
  const { path, line, column } = splitFilePathPosition(targetPath);
  const workspaceRelativePath = workspaceRelativeFilePath(path, cwd);
  return {
    filePath: path,
    targetPath,
    // Copy relative path should work from the project root, with the same line and column.
    displayPath:
      workspaceRelativePath === null
        ? formatWorkspaceRelativePath(targetPath, cwd)
        : workspaceRelativePath + targetPath.slice(path.length),
    workspaceRelativePath,
    basename: fileBasename(path),
    ...(line !== undefined ? { line } : {}),
    ...(column !== undefined ? { column } : {}),
  };
}
