import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { FileDiffMetadata } from "@pierre/diffs";
import { forgetPatchVersion, patchNeedsReading } from "@t3tools/client-runtime/state/review";
import type { EnvironmentId, ReviewDiffPreviewSource } from "@t3tools/contracts";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  compareFilePaths,
  getDiffLineStat,
  getRenderablePatch,
  resolveFileDiffPath,
  type RenderablePatch,
} from "~/lib/diffRendering";
import { reviewEnvironment } from "~/state/review";

/** The first files, and any others that were asked for by name. */
interface RequestedFiles {
  readonly scope: string;
  readonly count: number;
  readonly paths: ReadonlySet<string>;
}
const BATCH_SIZE = 4;
const PREVIEW_BATCH_SIZE = 32;
const firstBatch = (scope: string): RequestedFiles => ({
  scope,
  count: BATCH_SIZE,
  paths: new Set(),
});

/** A shortened patch is complete up to its last file header. Git counts a deletion
 * and an addition for a type change as one path, even when the old file was empty. */
function completePreviewFiles(diff: string | undefined, theme: string) {
  const files = new Map<string, FileDiffMetadata[]>();
  const last = diff?.lastIndexOf("\ndiff --git ") ?? -1;
  if (!diff || last < 0) return files;
  const patch = getRenderablePatch(diff.slice(0, last), `diff-panel:${theme}`, {
    compactPartialHunkOffsets: true,
  });
  if (patch?.kind === "files") {
    for (const file of patch.files) {
      const path = resolveFileDiffPath(file);
      const blocks = files.get(path);
      if (blocks) blocks.push(file);
      else files.set(path, [file]);
    }
  }
  return files;
}

export function useReviewFilePatches({
  enabled = true,
  environmentId,
  cwd,
  source,
  baseRef,
  ignoreWhitespace,
  theme,
  revision,
  preview,
}: {
  enabled?: boolean;
  environmentId: EnvironmentId | undefined;
  cwd: string | undefined;
  source: ReviewDiffPreviewSource | null;
  baseRef: string | null;
  ignoreWhitespace: boolean;
  theme: "light" | "dark";
  revision: string | undefined;
  preview: RenderablePatch | null;
}) {
  const registry = useContext(RegistryContext);
  // With versions, a new diff only reads the files that changed.
  const versioned = source?.files?.some((file) => file.version !== undefined) === true;
  const scope = JSON.stringify([
    environmentId,
    cwd,
    source?.kind,
    versioned ? null : source?.diffHash,
    baseRef,
    ignoreWhitespace,
  ]);
  const [storedRequest, setRequested] = useState(() => firstBatch(scope));
  const requested = useMemo(
    () => (storedRequest.scope === scope ? storedRequest : firstBatch(scope)),
    [storedRequest, scope],
  );
  const files = useMemo(
    () => source?.files?.toSorted((a, b) => compareFilePaths(a.path, b.path)) ?? [],
    [source?.files],
  );
  const complete = useMemo(() => completePreviewFiles(source?.diff, theme), [source?.diff, theme]);
  const verified = useMemo(() => {
    const matches = new Map<number, FileDiffMetadata[]>();
    if (complete.size === 0) return matches;
    for (const [index, file] of files.entries()) {
      const blocks = complete.get(file.path);
      // A deletion alone could be followed by a new block just beyond the cut.
      if (
        !blocks ||
        file.previousPath !== null ||
        !blocks.some((block) => block.type === "change" || block.type === "new")
      )
        continue;
      const stat = getDiffLineStat(blocks);
      if (stat.additions === file.additions && stat.deletions === file.deletions)
        matches.set(index, blocks);
    }
    return matches;
  }, [complete, files]);
  const included = useMemo(
    () =>
      new Map(
        [...verified].filter(
          ([index]) => index < requested.count || requested.paths.has(files[index]!.path),
        ),
      ),
    [verified, requested, files],
  );
  const queries = useMemo(
    () =>
      !enabled || !environmentId || !cwd || !source
        ? []
        : files.flatMap((file, index) => {
            if (index >= requested.count && !requested.paths.has(file.path)) return [];
            if (included.has(index)) return [];
            return {
              index,
              version: file.version,
              query: reviewEnvironment.diffFilePatch({
                environmentId,
                input: {
                  cacheKey: scope,
                  request: {
                    cwd,
                    ...(baseRef ? { baseRef } : {}),
                    ignoreWhitespace,
                    file: {
                      path: file.path,
                      previousPath: file.previousPath,
                      // Without a base branch, Changes compared the working tree with HEAD.
                      // Rediscovering the branch for each file is slow and can switch bases mid-list.
                      sourceKind: baseRef === null ? "working-tree" : source.kind,
                    },
                  },
                },
              }),
            };
          }),
    [
      enabled,
      environmentId,
      cwd,
      source,
      files,
      requested,
      included,
      scope,
      baseRef,
      ignoreWhitespace,
    ],
  );
  const previousPreview = useRef({ scope, revision, queries: [] as typeof queries });
  useEffect(() => {
    const previous = previousPreview.current;
    previousPreview.current = { scope, revision, queries };
    const shown = new Set(previous.queries.map((entry) => entry.query));
    const renewed = previous.scope === scope && previous.revision !== revision;
    for (const { query, version } of queries) {
      const result = registry.get(query);
      if (patchNeedsReading(query, { version, result, opened: !shown.has(query), renewed }))
        registry.refresh(query);
    }
  }, [scope, revision, queries, registry]);
  // Derived atoms parse each query result once, even when another file finishes loading.
  const parsedQuery = useMemo(
    () =>
      Atom.family((query: ReturnType<typeof reviewEnvironment.diffFilePatch>) =>
        Atom.map(query, (result) =>
          AsyncResult.map(result, (source) => {
            let patch = getRenderablePatch(source.diff, `diff-panel:${theme}`, {
              compactPartialHunkOffsets: true,
            });
            if (patch?.kind === "files" && patch.files.length === 1 && source.files?.length === 1) {
              const stat = source.files[0]!;
              const file = { ...patch.files[0]!, name: stat.path };
              if (stat.previousPath !== null) file.prevName = stat.previousPath;
              else delete file.prevName;
              patch = { ...patch, files: [file] };
            }
            return { source, patch };
          }),
        ),
      ),
    [theme],
  );
  const livePatches = useAtomValue(
    useMemo(
      () =>
        Atom.make(
          (get) => new Map(queries.map(({ index, query }) => [index, get(parsedQuery(query))])),
        ),
      [queries, parsedQuery],
    ),
  );
  const [retainedPatches, setRetainedPatches] = useState<{
    readonly scope: string;
    readonly patches: typeof livePatches;
  } | null>(null);
  if (
    enabled &&
    source !== null &&
    (retainedPatches?.scope !== scope || retainedPatches.patches !== livePatches)
  ) {
    setRetainedPatches({ scope, patches: livePatches });
  } else if (retainedPatches !== null && (source === null || retainedPatches.scope !== scope)) {
    setRetainedPatches(null);
  }
  const patches =
    !enabled && source !== null && retainedPatches?.scope === scope
      ? retainedPatches.patches
      : livePatches;
  const pendingIndex = files.findIndex((_, index) => {
    if (included.has(index)) return false;
    const patch = patches.get(index);
    return !patch || patch._tag === "Initial";
  });
  const settledFileCount = source
    ? pendingIndex < 0
      ? files.length
      : pendingIndex
    : preview?.kind === "files"
      ? preview.files.length
      : 0;
  const loadNextFiles = useCallback(
    () =>
      setRequested((current) => {
        const previous = current.scope === scope ? current : firstBatch(scope);
        // Fill a screen of folded headers from the patch already in hand. Stop at
        // the first gap so later files don't move as earlier ones arrive.
        let end = settledFileCount;
        while (end < settledFileCount + PREVIEW_BATCH_SIZE && verified.has(end)) end++;
        const count = Math.max(settledFileCount + BATCH_SIZE, end);
        if (count <= previous.count) return current;
        // By name too: a file an agent adds above them does not push the last ones out.
        const names = files.slice(0, count).map((file) => file.path);
        return { ...previous, count, paths: new Set([...previous.paths, ...names]) };
      }),
    [files, scope, settledFileCount, verified],
  );
  const requestFile = useCallback(
    (path: string) =>
      setRequested((current) => {
        const previous = current.scope === scope ? current : firstBatch(scope);
        return previous.paths.has(path)
          ? current
          : { ...previous, paths: new Set([...previous.paths, path]) };
      }),
    [scope],
  );
  const retryInputsRef = useRef({ queries, files });
  useLayoutEffect(() => {
    retryInputsRef.current = { queries, files };
  }, [queries, files]);
  const retry = useCallback(
    (path: string) => {
      const { queries, files } = retryInputsRef.current;
      const query = queries.find(({ index }) => files[index]?.path === path)?.query;
      if (query) registry.refresh(query);
    },
    [registry],
  );
  const rereadAll = useCallback(() => {
    for (const { query } of retryInputsRef.current.queries) forgetPatchVersion(query);
  }, []);
  const renderableFiles = useMemo(
    () =>
      source
        ? files.flatMap((file, index): FileDiffMetadata | FileDiffMetadata[] => {
            const fromPreview = included.get(index);
            if (fromPreview) return fromPreview;
            const result = patches.get(index);
            if (result?._tag === "Success" && result.value.patch?.kind === "files") {
              const loaded = result.value.patch.files.filter(
                (candidate) => resolveFileDiffPath(candidate) === file.path,
              );
              if (loaded.length) return loaded;
            }
            const placeholderType =
              file.status === "added"
                ? "new"
                : file.status === "deleted"
                  ? "deleted"
                  : file.status === "renamed" || file.previousPath
                    ? "rename-changed"
                    : "change";
            return {
              name: file.path,
              ...(file.previousPath ? { prevName: file.previousPath } : {}),
              type: placeholderType,
              hunks: [],
              additionLines: [],
              deletionLines: [],
              additionCharacterCount: 0,
              deletionCharacterCount: 0,
              splitLineCount: 0,
              unifiedLineCount: 0,
              isPartial: true,
              cacheKey: `${scope}:${file.path}:pending`,
            };
          })
        : (preview?.kind === "files" ? preview.files : []).toSorted((a, b) =>
            compareFilePaths(resolveFileDiffPath(a), resolveFileDiffPath(b)),
          ),
    [source, files, patches, scope, preview, included],
  );
  const fileStates = useMemo(
    () =>
      new Map(
        files.map((file, index) => {
          const patch = patches.get(index);
          return [
            file.path,
            {
              error:
                patch?._tag === "Failure" ||
                (patch?._tag === "Success" &&
                  (patch.value.patch?.kind !== "files" ||
                    !patch.value.patch.files.some(
                      (candidate) => resolveFileDiffPath(candidate) === file.path,
                    ))),
              truncated: patch?._tag === "Success" && patch.value.source.truncated,
            },
          ] as const;
        }),
      ),
    [files, patches],
  );
  const readyFilePaths = useMemo(
    () =>
      new Set(
        files
          .filter((_, index) => {
            if (included.has(index)) return true;
            const patch = patches.get(index);
            return patch && patch._tag !== "Initial";
          })
          .map((file) => file.path),
      ),
    [files, patches, included],
  );
  return {
    scope,
    fileStates,
    isPending:
      enabled &&
      [...livePatches.values()].some((patch) => patch._tag === "Initial" || patch.waiting),
    retry,
    /** Has the next preview read every file again, also those that did not change. */
    rereadAll,
    requestFile,
    readyFilePaths,
    renderableFiles,
    settledFileCount,
    loadNextFiles,
  };
}
