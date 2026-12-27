import {
  fileBasename,
  isAbsolutePath,
  isWindowsAbsolutePath,
  stripSlashPrefixedWindowsDrive,
} from "./path.ts";

// `:12`, `:12:3`, and the ranges `:12-20` and `:12:3-20:5`.
const POSITION_SUFFIX_CAPTURE_PATTERN = /:(\d+)(?:[-–](\d+)|:(\d+)(?:[-–](?:(\d+):)?\d+)?)?$/;

const POSITION_HASH_PATTERN = /^#L(\d+)(?:C(\d+))?(?:-L?(\d+)(?:C\d+)?)?$/i;

/**
 * Turns a `file:` URL into a host path, still percent-encoded so callers that
 * decode every destination in one place do not decode file URLs twice. A
 * non-localhost authority becomes a UNC share. `sandbox:/tmp/a.md` is how Codex
 * links to a file on the computer it runs on.
 */
export function parseFileUrlHref(
  href: string,
): { readonly path: string; readonly hash: string } | null {
  try {
    const parsed = new URL(href);
    if (parsed.protocol === "sandbox:" && !parsed.hostname && parsed.pathname.startsWith("/")) {
      return { path: stripSlashPrefixedWindowsDrive(parsed.pathname), hash: parsed.hash };
    }
    if (parsed.protocol.toLowerCase() !== "file:") return null;

    const uncHostname = parsed.hostname.toLowerCase() === "localhost" ? "" : parsed.hostname;
    const path = uncHostname
      ? `\\\\${uncHostname}${parsed.pathname.replaceAll("/", "\\")}`
      : parsed.pathname;
    if (path.length === 0) return null;
    return { path: stripSlashPrefixedWindowsDrive(path), hash: parsed.hash };
  } catch {
    return null;
  }
}

export interface FilePathPosition {
  readonly path: string;
  readonly line?: number;
  readonly column?: number;
  /** Where a range such as `:12-20` ends. A file opens at `line`, so only labels show this. */
  readonly endLine?: number;
}

export function splitFilePathPosition(path: string, hash = ""): FilePathPosition {
  const suffixMatch = path.match(POSITION_SUFFIX_CAPTURE_PATTERN);
  const hashMatch = suffixMatch ? null : hash.match(POSITION_HASH_PATTERN);
  const [lineText, columnText, endText] = suffixMatch
    ? [suffixMatch[1], suffixMatch[3], suffixMatch[2] ?? suffixMatch[4]]
    : [hashMatch?.[1], hashMatch?.[2], hashMatch?.[3]];
  if (lineText === undefined) return { path };

  const line = Number.parseInt(lineText, 10);
  const column = Number.parseInt(columnText ?? "0", 10);
  const endLine = Number.parseInt(endText ?? "0", 10);
  return {
    path: suffixMatch ? path.slice(0, -suffixMatch[0].length) : path,
    ...(line > 0 ? { line } : {}),
    ...(column > 0 ? { column } : {}),
    ...(line > 0 && endLine > line ? { endLine } : {}),
  };
}

/** The path as editors open it, at one place: the end of a range is left out. */
export function formatFilePathPosition(position: FilePathPosition): string {
  if (!position.line) return position.path;
  return `${position.path}:${position.line}${position.column ? `:${position.column}` : ""}`;
}

function isWindowsPathStyle(value: string): boolean {
  return isWindowsAbsolutePath(value) || /[A-Za-z]:\\/.test(value);
}

const DOT_SEGMENT_PATTERN = /(?:^|[\\/])\.\.?(?:$|[\\/])/;

function normalizeDotSegments(path: string, separator: "/" | "\\"): string {
  if (!DOT_SEGMENT_PATTERN.test(path)) return path;

  let root = "";
  let rest = path;
  const uncMatch = /^(\\\\[^\\/]+\\[^\\/]+)(?:[\\/](.*))?$/.exec(path);
  const driveMatch = /^([A-Za-z]:)[\\/](.*)$/.exec(path);
  if (uncMatch) {
    root = `${uncMatch[1]}\\`;
    rest = uncMatch[2] ?? "";
  } else if (driveMatch) {
    root = `${driveMatch[1]}${separator}`;
    rest = driveMatch[2] ?? "";
  } else if (path.startsWith("/") || path.startsWith("\\")) {
    root = separator;
    rest = path.replace(/^[\\/]+/, "");
  }

  const stack: string[] = [];
  for (const segment of rest.split(/[\\/]+/)) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") {
        stack.pop();
      } else if (root === "") {
        stack.push("..");
      }
      continue;
    }
    stack.push(segment);
  }

  if (stack.length === 0) {
    return root || ".";
  }
  return `${root}${stack.join(separator)}`;
}

function joinPath(base: string, next: string, separator: "/" | "\\"): string {
  const cleanBase = base.replace(/[\\/]+$/, "");
  const joined =
    separator === "\\"
      ? `${cleanBase}\\${next.replaceAll("/", "\\")}`
      : `${cleanBase}/${next.replace(/^\/+/, "")}`;
  return normalizeDotSegments(joined, separator);
}

function inferHomeFromCwd(cwd: string): string | undefined {
  const posixUser = cwd.match(/^\/Users\/([^/]+)/);
  if (posixUser?.[1]) {
    return `/Users/${posixUser[1]}`;
  }

  const posixHome = cwd.match(/^\/home\/([^/]+)/);
  if (posixHome?.[1]) {
    return `/home/${posixHome[1]}`;
  }

  const windowsUser = cwd.match(/^([A-Za-z]:[\\/]Users[\\/][^\\/]+)/);
  if (windowsUser?.[1]) {
    return windowsUser[1];
  }

  return undefined;
}

export function resolvePathLinkTarget(rawPath: string, cwd: string): string {
  const position = splitFilePathPosition(rawPath);
  const { path } = position;

  let resolvedPath = path;
  if (path.startsWith("~/")) {
    const home = inferHomeFromCwd(cwd);
    if (home) {
      const separator: "/" | "\\" = isWindowsPathStyle(home) ? "\\" : "/";
      resolvedPath = joinPath(home, path.slice(2), separator);
    }
  } else if (!isAbsolutePath(path)) {
    const separator: "/" | "\\" = isWindowsPathStyle(cwd) ? "\\" : "/";
    resolvedPath = joinPath(cwd, path, separator);
  } else if (DOT_SEGMENT_PATTERN.test(path)) {
    const separator: "/" | "\\" = path.includes("\\") ? "\\" : "/";
    resolvedPath = normalizeDotSegments(path, separator);
  }

  return formatFilePathPosition({ ...position, path: resolvedPath });
}

function pathParentSegments(path: string): string[] {
  const normalized = path.replaceAll("\\", "/");
  const segments = normalized.split("/").filter((segment) => segment.length > 0);
  return segments.slice(0, -1);
}

export function buildFileLinkParentSuffixByPath(
  filePaths: ReadonlyArray<string>,
): Map<string, string> {
  const groups = new Map<string, Set<string>>();
  for (const filePath of filePaths) {
    const normalizedPath = filePath.replaceAll("\\", "/");
    const pathSegments = normalizedPath.split("/").filter((segment) => segment.length > 0);
    const basename = pathSegments[pathSegments.length - 1];
    if (!basename) continue;
    const group = groups.get(basename) ?? new Set<string>();
    group.add(normalizedPath);
    groups.set(basename, group);
  }

  const suffixByPath = new Map<string, string>();
  for (const group of groups.values()) {
    const uniquePaths = [...group];
    if (uniquePaths.length < 2) continue;

    const parentSegmentsByPath = new Map(
      uniquePaths.map((filePath) => [filePath, pathParentSegments(filePath)]),
    );
    const minUniqueDepthByPath = new Map<string, number>();

    for (const filePath of uniquePaths) {
      const segments = parentSegmentsByPath.get(filePath) ?? [];
      let resolvedDepth = segments.length;
      for (let depth = 1; depth <= segments.length; depth += 1) {
        const candidate = segments.slice(-depth).join("/");
        const collision = uniquePaths.some((otherPath) => {
          if (otherPath === filePath) return false;
          const otherSegments = parentSegmentsByPath.get(otherPath) ?? [];
          return otherSegments.slice(-depth).join("/") === candidate;
        });
        if (!collision) {
          resolvedDepth = depth;
          break;
        }
      }
      minUniqueDepthByPath.set(filePath, resolvedDepth);
    }

    for (const filePath of uniquePaths) {
      const segments = parentSegmentsByPath.get(filePath) ?? [];
      if (segments.length === 0) continue;
      const minUniqueDepth = minUniqueDepthByPath.get(filePath) ?? 1;
      const suffixDepth = Math.min(segments.length, Math.max(minUniqueDepth, 2));
      suffixByPath.set(filePath, segments.slice(-suffixDepth).join("/"));
    }
  }

  return suffixByPath;
}

/** Visible text of a file chip, shared by Markdown rendering and thread search. */
const STORED_ATTACHMENT =
  /\/attachments\/[a-z0-9_-]*[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?:-[a-z0-9]+)?(\.[a-z0-9]+)?$/i;

/**
 * The name to show for a file SSHCode stored for a chat, whose own file name is the chat's id and
 * a random one: what the agent called it, or just its kind. Undefined for any other file.
 */
export function storedAttachmentName(path: string, calledBy = ""): string | undefined {
  const match = STORED_ATTACHMENT.exec(path.replaceAll("\\", "/"));
  if (!match) return undefined;
  const called = calledBy.trim();
  return called !== "" && !/[\\/]/.test(called) ? called : `attachment${match[1] ?? ""}`;
}

export function fileLinkLabel(
  file: FilePathPosition,
  parentSuffixByPath: ReadonlyMap<string, string>,
  calledBy?: string,
): string {
  const suffix = parentSuffixByPath.get(file.path.replaceAll("\\", "/"));
  return [
    storedAttachmentName(file.path, calledBy) ?? fileBasename(file.path),
    suffix,
    file.line
      ? `L${file.line}${file.column ? `:C${file.column}` : ""}${file.endLine ? `–${file.endLine}` : ""}`
      : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
}
