import * as Effect from "effect/Effect";
import {
  isAbsolutePath,
  isWindowsAbsolutePath,
  resolveWorkspaceFilePath,
} from "@t3tools/shared/path";

// Enough hits to look past same-named neighbours (`ChatView.test.tsx`) without
// asking for a full listing on a single click.
export const WORKSPACE_BASENAME_LOOKUP_LIMIT = 25;

// One counter for every caller: they all open the same panel, so the newest
// click wins regardless of which one started the lookup.
let latestLookupSequence = 0;

/** Call the returned predicate when the search settles; false means a later click superseded it. */
export function claimWorkspaceBasenameLookup(): () => boolean {
  latestLookupSequence += 1;
  const claimed = latestLookupSequence;
  return () => claimed === latestLookupSequence;
}

export interface WorkspaceEntryCandidate {
  readonly path: string;
  readonly kind: "file" | "directory";
}

function basenameOfPath(path: string): string {
  const separatorIndex = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return separatorIndex >= 0 ? path.slice(separatorIndex + 1) : path;
}

export function needsWorkspaceBasenameLookup(relativePath: string): boolean {
  const trimmed = relativePath.trim();
  return (
    trimmed !== "." &&
    trimmed !== ".." &&
    trimmed.length > 0 &&
    !trimmed.includes("/") &&
    !trimmed.includes("\\")
  );
}

export function pickWorkspaceBasenameMatch(
  basename: string,
  entries: ReadonlyArray<WorkspaceEntryCandidate>,
): string | null {
  const target = basename.trim();
  if (!target) return null;
  const files = entries.filter((entry) => entry.kind === "file");
  const exact = files.find((entry) => basenameOfPath(entry.path) === target);
  if (exact) return exact.path;
  // Folded matching covers casing that drifted from disk, but `FOO.ts` against
  // both `Foo.ts` and `foo.ts` has no right answer, so it resolves to nothing
  // rather than opening whichever the index ranked first.
  const folded = target.toLowerCase();
  const foldedMatches = files.filter(
    (entry) => basenameOfPath(entry.path).toLowerCase() === folded,
  );
  return foldedMatches.length === 1 ? (foldedMatches[0]?.path ?? null) : null;
}

/** A path from above the project that starts with the end of its folder: `app/src/x.ts` in `/work/app`. */
function withoutRepeatedFolder(relativePath: string, cwd: string): string | null {
  const segments = relativePath.split("/");
  const folders = cwd.replaceAll("\\", "/").split("/").filter(Boolean);
  const fold = (text: string | undefined) =>
    isWindowsAbsolutePath(cwd) ? text?.toLowerCase() : text;
  for (let count = Math.min(folders.length, segments.length - 1); count > 0; count--) {
    if (folders.slice(-count).every((folder, index) => fold(folder) === fold(segments[index])))
      return segments.slice(count).join("/");
  }
  return null;
}

/**
 * What to search the project for when a chat link's file is not where the link says, or null when
 * the link cannot be a short form. Agents often name a file from inside a package
 * (`cloud/http.ts`).
 */
export function workspaceLinkLookupQuery(relativePath: string, cwd: string): string | null {
  const path = relativePath.trim().replaceAll("\\", "/");
  if (isAbsolutePath(path) || /^(?:\.{1,2}|~)(?:\/|$)|\/$/.test(path) || path.length === 0)
    return null;
  return needsWorkspaceBasenameLookup(path) ? path : (withoutRepeatedFolder(path, cwd) ?? path);
}

/** The one file a chat link names by its filename or by the end of its path, else null. */
export function pickWorkspaceLinkMatch(
  relativePath: string,
  cwd: string,
  entries: ReadonlyArray<WorkspaceEntryCandidate>,
): string | null {
  const path = relativePath.trim().replaceAll("\\", "/");
  if (needsWorkspaceBasenameLookup(path)) return pickWorkspaceBasenameMatch(path, entries);
  const files = entries.flatMap((entry) =>
    entry.kind === "file" ? [{ found: entry.path, path: entry.path.replaceAll("\\", "/") }] : [],
  );
  const inside = withoutRepeatedFolder(path, cwd);
  const repeated = files.find((file) => file.path === inside);
  if (repeated) return repeated.found;
  const matches = files.filter((file) => file.path === path || file.path.endsWith(`/${path}`));
  return matches.length === 1 ? (matches[0]?.found ?? null) : null;
}

const LINKED_FILE_SEARCH_LIMIT_MS = 3_000;

/**
 * The file a chat link means when it is not where the link says: agents often name a file from
 * inside a package, or by its name alone. Null when the link is right as it is, could mean several
 * files, or its computer gives no answer, as while it reconnects.
 */
export function findWorkspaceLinkedFile(
  relativePath: string,
  cwd: string,
  computer: {
    readonly isMissing: (path: string) => Promise<boolean>;
    readonly search: (query: string) => Promise<ReadonlyArray<WorkspaceEntryCandidate>>;
  },
): Promise<string | null> {
  const query = workspaceLinkLookupQuery(relativePath, cwd);
  if (query === null) return Promise.resolve(null);
  const search = Effect.promise(async () =>
    // Known from the link's icon as a rule, so a link that is right opens at once.
    (await computer.isMissing(resolveWorkspaceFilePath(relativePath, cwd)))
      ? pickWorkspaceLinkMatch(relativePath, cwd, await computer.search(query))
      : null,
  );
  return Effect.runPromise(
    Effect.raceFirst(search, Effect.as(Effect.sleep(LINKED_FILE_SEARCH_LIMIT_MS), null)),
  );
}
