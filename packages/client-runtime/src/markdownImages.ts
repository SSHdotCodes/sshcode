import {
  isWindowsAbsolutePath,
  stripSlashPrefixedWindowsDrive,
  workspaceRelativeFilePath,
} from "@t3tools/shared/path";

import {
  normalizeMarkdownLinkDestination,
  safeDecodeURIComponent,
  splitMarkdownLinkSearchAndHash,
} from "@t3tools/shared/markdownLinks";
import { mediaMimeType } from "@t3tools/shared/filePreview";
import { parseFileUrlHref } from "@t3tools/shared/fileLinks";

const DIRECT_IMAGE_SOURCE_PATTERN = /^(?:https?:|data:|blob:|\/\/)/i;
const URI_SCHEME_PATTERN = /^[A-Za-z][A-Za-z0-9+.-]*:/;

export type MarkdownImageSource =
  | { readonly _tag: "Direct"; readonly uri: string }
  | {
      readonly _tag: "WorkspaceFile";
      readonly path: string;
      /** Resolved against the chat's folder, so it names a file on that host only. */
      readonly relative?: true;
    }
  | { readonly _tag: "Blocked" };

export function markdownImageSourceFragment(value: string): string {
  const source = normalizeMarkdownLinkDestination(value);
  const { path, hash } = splitMarkdownLinkSearchAndHash(source);
  return localImagePath(source) === path ? hash : "";
}

/**
 * The path a local picture is saved under. In `chart.svg#logo` the `#` starts a fragment; in
 * `Chart #2.png` nothing before it names a picture, so it is part of the file's own name.
 */
function localImagePath(source: string): string {
  const { path } = splitMarkdownLinkSearchAndHash(source);
  const literal = source.replaceAll("?", "%3F").replaceAll("#", "%23");
  return mediaMimeType(path) === null && mediaMimeType(literal) !== null ? source : path;
}

function joinWorkspacePath(workspaceRoot: string, relativePath: string): string {
  const separator = isWindowsAbsolutePath(workspaceRoot) ? "\\" : "/";
  const root = workspaceRoot.replace(/[\\/]+$/, "");
  const path = relativePath.replace(/[\\/]/g, separator).replace(/^[\\/]+/, "");
  return `${root}${separator}${path}`;
}

/**
 * Classifies a markdown image or video source by where its bytes must be loaded from.
 * Filesystem paths belong to the environment host and must never reach a
 * browser or native image component without first becoming a signed asset URL.
 */
export function classifyMarkdownImageSource(
  value: string | null | undefined,
  workspaceRoot?: string | null,
  threadRoot: string | null | undefined = workspaceRoot,
): MarkdownImageSource {
  if (value === null || value === undefined) return { _tag: "Blocked" };

  const source = normalizeMarkdownLinkDestination(value);
  if (source.length === 0 || source.startsWith("#") || source.startsWith("?")) {
    return { _tag: "Blocked" };
  }
  // Agents sometimes double the slash of an absolute path (`//Users/me/a.png`).
  // A protocol-relative URL names a host with a dot or port; a bare first
  // segment is the host's own filesystem root.
  const doubledRoot = /^\/\/([A-Za-z0-9_-]+)\//.exec(source);
  if (doubledRoot !== null && doubledRoot[1] !== "localhost") {
    return classifyMarkdownImageSource(source.slice(1), workspaceRoot, threadRoot);
  }
  if (DIRECT_IMAGE_SOURCE_PATTERN.test(source)) {
    return { _tag: "Direct", uri: source };
  }

  if (/^file:/i.test(source)) {
    const target = parseFileUrlHref(source);
    return target === null
      ? { _tag: "Blocked" }
      : {
          _tag: "WorkspaceFile",
          path: stripSlashPrefixedWindowsDrive(safeDecodeURIComponent(target.path)),
        };
  }

  const path = stripSlashPrefixedWindowsDrive(safeDecodeURIComponent(localImagePath(source)));
  if (path.length === 0) return { _tag: "Blocked" };
  if (path.startsWith("/") || isWindowsAbsolutePath(path)) {
    return { _tag: "WorkspaceFile", path };
  }
  if (URI_SCHEME_PATTERN.test(path) || path.startsWith("~/") || path.startsWith("~\\")) {
    return { _tag: "Blocked" };
  }
  if (!workspaceRoot) return { _tag: "Blocked" };

  return {
    _tag: "WorkspaceFile",
    path: joinWorkspacePath(workspaceRoot, path),
    ...(workspaceRelativeFilePath(workspaceRoot, threadRoot) === null ? {} : { relative: true }),
  };
}
