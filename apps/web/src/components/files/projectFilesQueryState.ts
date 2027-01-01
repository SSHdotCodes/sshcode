import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { failureMessage } from "@t3tools/client-runtime/errors";
import type { OptimisticProjectFile } from "@t3tools/client-runtime/state/projects";
import {
  type EnvironmentId,
  type ProjectListEntriesResult,
  ProjectReadFileError,
  type ProjectReadFileResult,
  T3_PROJECT_FILE_NAME,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";
import { useCallback } from "react";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useFilesystemReadAccess } from "~/state/filesystem";
import { projectEnvironment } from "~/state/projects";
import { useProjectPathSearch } from "~/state/queries";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";

import { mergeFileEdits } from "./mergeFileEdits";
import { keepUnsavedFile, type UnsavedFile, type UnsavedFileRecord } from "./unsavedFileRecords";

const EMPTY_PROJECT_FILE_PATH = "";
const EMPTY_PROJECT_ENTRIES_QUERY_ATOM = Atom.make(
  AsyncResult.initial<ProjectListEntriesResult, never>(false),
);
const EMPTY_PROJECT_FILE_QUERY_ATOM = Atom.make(
  AsyncResult.initial<ProjectReadFileResult, never>(false),
).pipe(Atom.withLabel("project-file-query:empty"));
const isProjectReadFileError = Schema.is(ProjectReadFileError);
/** A pending in-app write to the file, overlaying the query until confirmed. */
export function optimisticFileAtom(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string,
) {
  return projectEnvironment.optimisticFile({ environmentId, cwd, relativePath });
}

// Dirty contents must survive a closed preview, including failed or unauthorized saves, and the
// end of this window.
const unsavedFileMounts = new Map<
  ReturnType<typeof optimisticFileAtom>,
  {
    readonly file: Pick<UnsavedFile, "environmentId" | "cwd" | "relativePath">;
    /** What went out to be saved without an answer. It may have reached the disk. */
    readonly sent: Set<string>;
    readonly recovered: boolean;
    readonly write: () => Promise<void>;
    readonly release: () => void;
  }
>();

export function getProjectFileContentsSent(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string,
): Set<string> | undefined {
  return unsavedFileMounts.get(optimisticFileAtom(environmentId, cwd, relativePath))?.sent;
}

/** The files of a project with an edit that no save has confirmed. */
export function unsavedProjectFilePaths(environmentId: EnvironmentId, cwd: string): string[] {
  return [...unsavedFileMounts.values()].flatMap(({ file }) =>
    file.environmentId === environmentId && file.cwd === cwd ? [file.relativePath] : [],
  );
}

/** Reads a file again that was renamed, deleted or put back. */
export function refreshProjectFileQuery(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string,
): void {
  appAtomRegistry.refresh(getProjectFileQueryAtom(environmentId, cwd, relativePath));
}

function holdUnsavedFile(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string,
  recovered?: UnsavedFileRecord,
) {
  const atom = optimisticFileAtom(environmentId, cwd, relativePath);
  if (unsavedFileMounts.has(atom)) return;
  const sent = new Set(recovered?.sent);
  const record = keepUnsavedFile(() => {
    const edit = appAtomRegistry.get(atom);
    return edit && edit.confirmedAgainst === undefined
      ? {
          environmentId,
          cwd,
          relativePath,
          contents: edit.data.contents,
          base: edit.base,
          sent: [...sent],
        }
      : null;
  }, recovered?.key);
  const unsubscribe = appAtomRegistry.subscribe(atom, record.changed);
  unsavedFileMounts.set(atom, {
    file: { environmentId, cwd, relativePath },
    sent,
    recovered: recovered !== undefined,
    write: record.write,
    release: () => {
      unsubscribe();
      record.forget();
    },
  });
}

function releaseUnsavedFile(atom: ReturnType<typeof optimisticFileAtom>): void {
  const held = unsavedFileMounts.get(atom);
  unsavedFileMounts.delete(atom);
  held?.release();
}

/** Takes on an edit that a window left behind, unless this one has an edit of the file already. */
export async function restoreUnsavedProjectFile(file: UnsavedFileRecord): Promise<boolean> {
  const { environmentId, cwd, relativePath, contents, base } = file;
  const atom = optimisticFileAtom(environmentId, cwd, relativePath);
  if (unsavedFileMounts.has(atom)) return false;
  holdUnsavedFile(environmentId, cwd, relativePath, file);
  appAtomRegistry.set(atom, {
    confirmedAgainst: undefined,
    data: wholeFile(relativePath, contents),
    base,
  });
  await unsavedFileMounts.get(atom)?.write();
  return true;
}

/** Has the browser ask before it leaves a page that still holds edits no save has confirmed. */
export function askBeforeLosingFileEdits(event: Pick<Event, "preventDefault">): void {
  if (unsavedFileMounts.size > 0) event.preventDefault();
}

// Not in the desktop app: there it would keep the window open without a word, and quitting waits
// for what is still being saved.
if (typeof window !== "undefined" && window.desktopBridge === undefined)
  window.addEventListener?.("beforeunload", askBeforeLosingFileEdits);

interface ProjectQueryState<A> {
  readonly data: A | null;
  readonly error: string | null;
  readonly isPending: boolean;
  readonly refresh: () => void;
}

interface ProjectFileQueryState extends ProjectQueryState<ProjectReadFileResult> {
  /** The revision behind the text on screen, which a newer read may have overtaken. */
  readonly base: ProjectReadFileResult | null;
  readonly readError: ProjectReadFileError | null;
  /** The path exists but is not a regular file, typically a directory. */
  readonly isNotFile: boolean;
}

function getProjectEntriesQueryAtom(
  environmentId: EnvironmentId,
  cwd: string,
  directoryPath?: string,
) {
  return projectEnvironment.listEntries({
    environmentId,
    input: { cwd, ...(directoryPath !== undefined ? { directoryPath } : {}) },
  });
}

export function getProjectFileQueryAtom(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string | null,
) {
  return projectEnvironment.readFile({
    environmentId,
    input: {
      cwd,
      relativePath: relativePath ?? EMPTY_PROJECT_FILE_PATH,
      // Settings write the project file back whole, so it has to be plain UTF-8.
      ...(relativePath === T3_PROJECT_FILE_NAME ? {} : { anyEncoding: true as const }),
    },
  });
}

/** A save can succeed just as the connection drops. Keep the saved text over the
 * previous read until any fresh read succeeds, even if the first retry failed. */
function currentOverlay(overlay: OptimisticProjectFile | null, read: ProjectReadFileResult | null) {
  return overlay?.confirmedAgainst === undefined || !read || overlay.confirmedAgainst === read
    ? overlay
    : null;
}

export function setProjectFileQueryData(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string,
  contents: string,
  displayedBase?: ProjectReadFileResult | null,
): void {
  const atom = optimisticFileAtom(environmentId, cwd, relativePath);
  holdUnsavedFile(environmentId, cwd, relativePath);
  const read =
    displayedBase ??
    Option.getOrNull(
      AsyncResult.value(
        appAtomRegistry.get(getProjectFileQueryAtom(environmentId, cwd, relativePath)),
      ),
    );
  const overlay = currentOverlay(appAtomRegistry.get(atom), read);
  const base = overlay ? overlay.base : (read ?? undefined);
  appAtomRegistry.set(atom, {
    confirmedAgainst: undefined,
    data: wholeFile(relativePath, contents),
    base,
  });
}

function wholeFile(relativePath: string, contents: string): ProjectReadFileResult {
  return {
    relativePath,
    contents,
    byteLength: new TextEncoder().encode(contents).byteLength,
    truncated: false,
  };
}

/** Even an edit with a revision may be going to an older server after a restart. */
export function checkBeforeFileSave(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string,
  retrying: boolean,
) {
  const atom = optimisticFileAtom(environmentId, cwd, relativePath);
  const base = appAtomRegistry.get(atom)?.base;
  return (
    base !== undefined &&
    (retrying || base.revision === undefined || unsavedFileMounts.get(atom)?.recovered === true)
  );
}

/** No base means a restore. Older servers give us a base without a revision. */
export function getProjectFileWriteCondition(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string,
) {
  const base = appAtomRegistry.get(optimisticFileAtom(environmentId, cwd, relativePath))?.base;
  if (!base) return { createOnly: true } as const;
  return base.revision === undefined ? {} : { ifRevision: base.revision };
}

/** `contents` are on disk now, so later edits build on them, also ones made while they were saved. */
export function setProjectFileBase(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string,
  contents: string,
  revision: string | undefined,
): void {
  const atom = optimisticFileAtom(environmentId, cwd, relativePath);
  const current = appAtomRegistry.get(atom);
  if (!current) return;
  const base = wholeFile(relativePath, contents);
  appAtomRegistry.set(atom, {
    ...current,
    base: revision === undefined ? base : { ...base, revision },
  });
}

async function readProjectFileAgain(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string,
): Promise<ProjectReadFileResult | "gone" | null> {
  const queryAtom = projectEnvironment.readFile({
    environmentId,
    input: { cwd, relativePath, includeTruncatedRevision: true },
  });
  appAtomRegistry.refresh(queryAtom);
  const result = await executeAtomQuery(appAtomRegistry, queryAtom, {
    reportDefect: false,
    reportFailure: false,
  });
  if (result._tag === "Success") return result.value;
  const error = Cause.squash(result.cause);
  return isProjectReadFileError(error) &&
    error.failure === "operation_failed" &&
    (error.operation === "realpath-target" || error.operation === undefined)
    ? "gone"
    : null;
}

/** Why only the person can say what becomes of an unsaved edit. */
export type FileConflict =
  | { readonly reason: "gone" }
  | { readonly reason: "sameLines" | "tooLong"; readonly disk: ProjectReadFileResult };

/**
 * Moves an unsaved edit onto what the file holds now, and returns the contents to save, or what
 * keeps the two apart. Null when that could not be read, so a later save has to find out.
 */
export async function rebaseProjectFileQueryData(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string,
): Promise<
  | { readonly contents: string; readonly onDisk: boolean }
  | { readonly conflict: FileConflict }
  | null
> {
  const disk = await readProjectFileAgain(environmentId, cwd, relativePath);
  const atom = optimisticFileAtom(environmentId, cwd, relativePath);
  const current = appAtomRegistry.get(atom);
  if (!current || current.confirmedAgainst !== undefined || disk === null) return null;
  if (disk === "gone") return { conflict: { reason: "gone" } };
  if (disk.truncated) return { conflict: { reason: "tooLong", disk } };
  const sent = unsavedFileMounts.get(atom)?.sent;
  // Such a save did reach the disk, only its answer got lost. The edit goes on from there.
  const base = sent?.has(disk.contents) ? disk : current.base;
  // No other can reach it any more: each was to replace a revision that is gone.
  sent?.clear();
  if (!base || base.truncated) return { conflict: { reason: "sameLines", disk } };
  const merged = mergeFileEdits(base.contents, current.data.contents, disk.contents);
  if (merged === null) return { conflict: { reason: "sameLines", disk } };
  appAtomRegistry.set(atom, {
    confirmedAgainst: undefined,
    data: wholeFile(relativePath, merged),
    base: disk,
  });
  return { contents: merged, onDisk: merged === disk.contents };
}

/** Accept the conflicting lines on disk. Return any other edits that still need saving. */
export function keepUncontestedFileEdits(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string,
  conflict: FileConflict,
): string | null {
  if (conflict.reason !== "sameLines" || conflict.disk.revision === undefined) return null;
  const atom = optimisticFileAtom(environmentId, cwd, relativePath);
  const current = appAtomRegistry.get(atom);
  if (!current?.base || current.base.truncated || current.confirmedAgainst !== undefined)
    return null;
  // Give the revision that prompted the question priority, then save against that
  // same revision so a newer edit on disk goes through the normal conflict check.
  const contents = mergeFileEdits(
    current.base.contents,
    conflict.disk.contents,
    current.data.contents,
    {
      keepMine: true,
    },
  );
  if (contents === conflict.disk.contents) return null;
  appAtomRegistry.set(atom, {
    confirmedAgainst: undefined,
    data: wholeFile(relativePath, contents),
    base: conflict.disk,
  });
  return contents;
}

/** The person chose their edit over the change on disk; returns the contents to save over it. */
export async function keepProjectFileQueryData(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string,
  conflict: FileConflict,
  stillAsked: () => boolean,
): Promise<string | null> {
  // The answer covers the change that prompted the question. A later change must
  // go through the ordinary revision check and merge, even after the editor closed.
  const disk =
    conflict.reason === "sameLines" ||
    (conflict.reason === "tooLong" && conflict.disk.revision !== undefined)
      ? conflict.disk
      : await readProjectFileAgain(environmentId, cwd, relativePath);
  // A new question or a decision to drop the edit can overtake the read.
  if (!stillAsked()) return null;
  const atom = optimisticFileAtom(environmentId, cwd, relativePath);
  const current = appAtomRegistry.get(atom);
  if (!current || current.confirmedAgainst !== undefined || disk === null) return null;
  // A missing file or an older server's partial preview has no revision. If the file came back
  // or the preview changed, retry against the original base to ask again.
  if (conflict.reason === "gone" && disk !== "gone") return current.data.contents;
  if (
    conflict.reason === "tooLong" &&
    (disk === "gone" ||
      !disk.truncated ||
      disk.byteLength !== conflict.disk.byteLength ||
      disk.contents !== conflict.disk.contents)
  )
    return current.data.contents;
  // Their edit wins only where the two collide. What somebody changed elsewhere in the file stays.
  const contents =
    disk !== "gone" && conflict.reason === "sameLines" && current.base && !current.base.truncated
      ? mergeFileEdits(current.base.contents, current.data.contents, disk.contents, {
          keepMine: true,
        })
      : current.data.contents;
  appAtomRegistry.set(atom, {
    confirmedAgainst: undefined,
    data: wholeFile(relativePath, contents),
    base: disk === "gone" ? undefined : disk,
  });
  return contents;
}

export function getOptimisticProjectFileQueryData(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string,
): ProjectReadFileResult | null {
  const overlay = appAtomRegistry.get(optimisticFileAtom(environmentId, cwd, relativePath));
  if (overlay?.confirmedAgainst === undefined) return overlay?.data ?? null;
  const result = appAtomRegistry.get(getProjectFileQueryAtom(environmentId, cwd, relativePath));
  return currentOverlay(overlay, Option.getOrNull(AsyncResult.value(result)))?.data ?? null;
}

/** The contents the Files panel shows, read outside React so it is current within a frame. */
export function getProjectFileContents(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string,
): string | undefined {
  const optimistic = getOptimisticProjectFileQueryData(environmentId, cwd, relativePath);
  if (optimistic) return optimistic.contents;
  const result = appAtomRegistry.get(getProjectFileQueryAtom(environmentId, cwd, relativePath));
  return Option.getOrUndefined(AsyncResult.value(result))?.contents;
}

export function getUnsavedProjectFileQueryData(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string,
): ProjectReadFileResult | null {
  const optimistic = appAtomRegistry.get(optimisticFileAtom(environmentId, cwd, relativePath));
  return optimistic?.confirmedAgainst === undefined ? (optimistic?.data ?? null) : null;
}

export function confirmProjectFileQueryData(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string,
  contents: string,
): boolean {
  const atom = optimisticFileAtom(environmentId, cwd, relativePath);
  const optimisticFile = appAtomRegistry.get(atom);
  if (optimisticFile?.data.contents !== contents) return false;

  const queryAtom = getProjectFileQueryAtom(environmentId, cwd, relativePath);
  const confirmed = {
    ...optimisticFile,
    confirmedAgainst: Option.getOrNull(AsyncResult.value(appAtomRegistry.get(queryAtom))),
  };
  appAtomRegistry.set(atom, confirmed);
  releaseUnsavedFile(atom);
  appAtomRegistry.refresh(queryAtom);
  void executeAtomQuery(appAtomRegistry, queryAtom, {
    reportDefect: false,
    reportFailure: false,
  }).then((result) => {
    if (result._tag === "Success" && appAtomRegistry.get(atom) === confirmed) {
      appAtomRegistry.set(atom, null);
    }
  });
  return true;
}

export function resolveProjectFileQueryData(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string | null,
  data: ProjectReadFileResult | null,
): ProjectReadFileResult | null {
  if (relativePath === null) return data;
  const overlay = appAtomRegistry.get(optimisticFileAtom(environmentId, cwd, relativePath));
  return currentOverlay(overlay, data)?.data ?? data;
}

export function clearProjectFileQueryData(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string,
): void {
  const atom = optimisticFileAtom(environmentId, cwd, relativePath);
  // Conflict reads use a separate query. Discarding an edit must also renew the preview.
  appAtomRegistry.refresh(getProjectFileQueryAtom(environmentId, cwd, relativePath));
  appAtomRegistry.set(atom, null);
  releaseUnsavedFile(atom);
}

function failureCause<A>(result: AsyncResult.AsyncResult<A, unknown>): unknown {
  return result._tag === "Failure" ? Cause.squash(result.cause) : null;
}

function errorMessage(cause: unknown): string | null {
  return cause === null ? null : failureMessage(cause, "Workspace query failed.");
}

export function useProjectEntriesQuery(
  environmentId: EnvironmentId,
  cwd: string,
  directoryPath?: string,
): ProjectQueryState<ProjectListEntriesResult> {
  const fileAccess = useFilesystemReadAccess(environmentId);
  const { canReadFiles } = fileAccess;
  const atom = canReadFiles
    ? getProjectEntriesQueryAtom(environmentId, cwd, directoryPath)
    : EMPTY_PROJECT_ENTRIES_QUERY_ATOM;
  const result = useAtomValue(atom);
  const refreshAtom = useAtomRefresh(atom);
  const refresh = useCallback(() => refreshAtom(), [refreshAtom]);
  return {
    data: Option.getOrNull(AsyncResult.value(result)),
    error: fileAccess.isPending
      ? null
      : canReadFiles
        ? errorMessage(failureCause(result))
        : (fileAccess.error ?? "This connection cannot read host files."),
    isPending: fileAccess.isPending || result.waiting,
    refresh,
  };
}

/**
 * Backing query for the project file picker: a debounced, bounded, file-only
 * server search. An empty query is a valid request — the index answers it
 * with frecency-ordered files, so the picker's initial view is recent files
 * without transferring the full workspace listing. `matchedQuery` is the
 * query the returned entries were computed for, so the caller can highlight
 * against results instead of half-typed input.
 */
export function useProjectFilePickerQuery(
  environmentId: EnvironmentId,
  cwd: string,
  query: string,
  limit: number,
  options?: { readonly imageOnly?: boolean },
) {
  const search = useProjectPathSearch(
    {
      environmentId,
      cwd,
      query,
      kind: "file",
      ...(options?.imageOnly ? { imageOnly: true } : {}),
    },
    limit,
    { allowEmptyQuery: true },
  );

  return {
    // While pending these can answer the query before, so a picker shows them but opens none.
    entries: search.entries,
    error: search.error,
    isPending: search.isPending,
    matchedQuery: search.searchedQuery,
  };
}

export function useProjectFileQuery(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string | null,
  enabled = true,
): ProjectFileQueryState {
  // The caller decides what to read. A media path is not skipped here: a folder
  // named `assets.png` is only knowable as a folder from the read failure.
  const fileAccess = useFilesystemReadAccess(environmentId);
  const { canReadFiles } = fileAccess;
  const isQueryEnabled = enabled && relativePath !== null;
  const atom =
    isQueryEnabled && canReadFiles
      ? getProjectFileQueryAtom(environmentId, cwd, relativePath)
      : EMPTY_PROJECT_FILE_QUERY_ATOM;
  const result = useAtomValue(atom);
  const refreshAtom = useAtomRefresh(atom);
  const refresh = useCallback(() => refreshAtom(), [refreshAtom]);
  const data = Option.getOrNull(AsyncResult.value(result));
  const optimisticResult = useAtomValue(
    optimisticFileAtom(environmentId, cwd, relativePath ?? EMPTY_PROJECT_FILE_PATH),
  );
  const optimisticFile = relativePath === null ? null : currentOverlay(optimisticResult, data);
  const cause = failureCause(result);
  const readError = isProjectReadFileError(cause) ? cause : null;

  return {
    data: canReadFiles ? (optimisticFile?.data ?? data) : null,
    base: canReadFiles ? (optimisticFile?.base ?? data) : null,
    error:
      !isQueryEnabled || fileAccess.isPending
        ? null
        : canReadFiles
          ? errorMessage(cause)
          : (fileAccess.error ?? "This connection cannot read host files."),
    isPending: isQueryEnabled && (fileAccess.isPending || result.waiting),
    readError,
    isNotFile: readError?.failure === "path_not_file",
    refresh,
  };
}
