import { failureMessage } from "@t3tools/client-runtime/errors";
import { useAtomValue } from "@effect/atom-react";
import {
  type CheckpointDiffTarget,
  type ComposerPathSearchTarget,
} from "@t3tools/client-runtime/state/threads";
import {
  createThreadSearchResultsAtomFamily,
  makeThreadSearchKey,
  type EnvironmentThreadSearchMatch,
  type ThreadSearchResultsState,
} from "@t3tools/client-runtime/state/thread-search";
import { createVisibleThreadSearchResultsAtomFamily } from "@t3tools/client-runtime/state/bots";
import { type VcsRefTarget } from "@t3tools/client-runtime/state/vcs";
import type {
  EnvironmentId,
  ProjectContentMatch,
  ProjectEntry,
  ProjectEntryKind,
  ProjectSearchContentsInput,
  ThreadId,
  TurnItemId,
  VcsListRefsResult,
  VcsRef,
} from "@t3tools/contracts";
import { isOneEditApart } from "@t3tools/shared/threadSearch";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { useFilesystemReadAccess } from "./filesystem";
import { orchestrationEnvironment } from "./orchestration";
import { botThreadIdsAtom } from "./threads";
import { isPaginatedBranchesNextPagePending } from "./paginatedBranches";
import { projectContentSearch, projectEnvironment } from "./projects";
import { useEnvironmentQuery } from "./query";
import { vcsEnvironment } from "./vcs";

const PROJECT_PATH_SEARCH_DEBOUNCE_MS = 120;
const COMPOSER_PATH_SEARCH_LIMIT = 80;
const PROJECT_CONTENT_SEARCH_LIMIT = 500;
// Coalesce fast typing and leave the rest of the first 100 ms for the round trip and paint.
const SEARCH_DEBOUNCE_MS = 45;
const THREAD_SEARCH_REST_MS = 75;
const VCS_REF_LIST_LIMIT = 100;
const EMPTY_REFS: ReadonlyArray<VcsRef> = [];
const EMPTY_PROJECT_ENTRIES: ReadonlyArray<ProjectEntry> = [];
const EMPTY_CONTENT_MATCHES: ReadonlyArray<ProjectContentMatch> = [];
const INITIAL_BRANCH_CURSORS = [undefined] as const;
const EMPTY_THREAD_SEARCH_MATCHES: ReadonlyArray<EnvironmentThreadSearchMatch> = Object.freeze([]);
const NO_THREAD_SEARCH: {
  readonly matches: ReadonlyArray<EnvironmentThreadSearchMatch>;
  readonly query: string;
} = Object.freeze({ matches: EMPTY_THREAD_SEARCH_MATCHES, query: "" });
const EMPTY_THREAD_SEARCH_ATOM = Atom.make<ThreadSearchResultsState>({
  matches: EMPTY_THREAD_SEARCH_MATCHES,
  isLoading: false,
  failed: false,
}).pipe(Atom.withLabel("web:thread-search:empty"));

const serverThreadSearchResultsAtom = createThreadSearchResultsAtomFamily({
  getSearchAtom: (environmentId, query, cursor) =>
    orchestrationEnvironment.threadSearch({
      environmentId,
      input: { query, ...(cursor ? { cursor } : {}) },
    }),
  labelPrefix: "web:thread-search",
});
// Bot home chats show only in the Bots area, so search leaves them out like the lists do.
const threadSearchResultsAtom = createVisibleThreadSearchResultsAtomFamily({
  resultsAtom: serverThreadSearchResultsAtom,
  hiddenThreadIdsAtom: botThreadIdsAtom,
  labelPrefix: "web:thread-search",
});

/**
 * The value once it has rested for `delayMs`. With `leading`, a change after `restMs` counts at
 * once: a letter typed at a normal pace is searched right away, and only a burst waits for its end.
 */
export function useDebouncedValue<A>(
  value: A,
  delayMs: number,
  leading = false,
  restMs = delayMs,
): A {
  const [debounced, setDebounced] = useState(value);
  const changedAtRef = useRef(Infinity);

  useEffect(() => {
    const now = performance.now();
    const rested = now - changedAtRef.current > restMs;
    changedAtRef.current = now;
    if (leading && rested) {
      setDebounced(value);
      return;
    }
    const timer = window.setTimeout(() => {
      setDebounced(value);
    }, delayMs);
    return () => {
      window.clearTimeout(timer);
    };
  }, [delayMs, leading, restMs, value]);

  return debounced;
}

/**
 * Sends the search for a letter typed after a pause with the key press itself. The list that
 * shows the answer only asks once it has been redrawn for the letter, some frames later, and
 * then joins this search. Takes the text as typed, where the list follows a deferred one.
 */
export function useThreadSearchAhead(
  environmentIds: ReadonlyArray<EnvironmentId>,
  query: string,
): void {
  const typed = query.trim();
  const searchKey = useMemo(
    () =>
      environmentIds.length > 0 && typed.length >= 2
        ? makeThreadSearchKey(environmentIds, typed)
        : null,
    [environmentIds, typed],
  );
  const typedAtRef = useRef(Infinity);
  useEffect(() => {
    const now = performance.now();
    const rested = now - typedAtRef.current > THREAD_SEARCH_REST_MS;
    typedAtRef.current = now;
    // Released by the next letter, as the list lets go of a search that is no longer wanted.
    if (rested && searchKey !== null)
      return appAtomRegistry.mount(threadSearchResultsAtom(searchKey));
  }, [searchKey, typed]);
}

export function useThreadSearch(
  environmentIds: ReadonlyArray<EnvironmentId>,
  query: string,
): {
  readonly matches: ReadonlyArray<EnvironmentThreadSearchMatch>;
  /** The query `matches` came from; it only changes when results do. */
  readonly query: string;
  readonly failed: boolean;
  readonly isPending: boolean;
  readonly pagination: ThreadSearchResultsState["pagination"];
} {
  useThreadSearchAhead(environmentIds, query);
  const normalizedQuery = query.trim();
  const debouncedQuery = useDebouncedValue(
    normalizedQuery,
    SEARCH_DEBOUNCE_MS,
    true,
    THREAD_SEARCH_REST_MS,
  );
  const canSearch = environmentIds.length > 0 && normalizedQuery.length >= 2;
  const settledQuery = canSearch && normalizedQuery === debouncedQuery ? debouncedQuery : null;
  const searchKey = useMemo(
    () => (settledQuery === null ? null : makeThreadSearchKey(environmentIds, settledQuery)),
    [environmentIds, settledQuery],
  );
  const result = useAtomValue(
    searchKey === null ? EMPTY_THREAD_SEARCH_ATOM : threadSearchResultsAtom(searchKey),
  );
  const isDebouncing = canSearch && normalizedQuery !== debouncedQuery;
  // The last answer stays while the next letter is typed and searched, as on the phone. Without it
  // every row found by message text went away and came back with each key.
  const [last, setLast] = useState(NO_THREAD_SEARCH);
  const answered = settledQuery !== null && (!result.isLoading || result.matches.length > 0);
  let shown = last;
  if (answered) {
    if (last.matches !== result.matches || last.query !== settledQuery)
      shown = { matches: result.matches, query: settledQuery };
  } else if (
    !canSearch ||
    !(
      normalizedQuery.startsWith(last.query) ||
      last.query.startsWith(normalizedQuery) ||
      isOneEditApart(last.query, normalizedQuery)
    )
  ) {
    // After replacing the search, Enter must not open a hit from the old query.
    shown = NO_THREAD_SEARCH;
  } else if (last.matches.some((match) => !environmentIds.includes(match.environmentId))) {
    shown = {
      ...last,
      matches: last.matches.filter((match) => environmentIds.includes(match.environmentId)),
    };
  }
  if (shown !== last) setLast(shown);
  return {
    failed: settledQuery !== null && !result.isLoading && result.failed,
    pagination: result.pagination,
    matches: shown.matches,
    query: shown.query,
    isPending: canSearch && (isDebouncing || result.isLoading),
  };
}

function branchPageValues<Failure>(
  pages: ReadonlyArray<AsyncResult.AsyncResult<VcsListRefsResult, Failure>>,
): VcsListRefsResult[] {
  return pages.flatMap((page) => {
    const value = Option.getOrNull(AsyncResult.value(page));
    return value === null ? [] : [value];
  });
}

export function usePaginatedBranches(target: VcsRefTarget) {
  const query = target.query?.trim() ?? "";
  const targetKey =
    target.environmentId !== null && target.cwd !== null
      ? JSON.stringify([target.environmentId, target.cwd, query])
      : null;
  const [pagination, setPagination] = useState<{
    readonly targetKey: string | null;
    readonly cursors: ReadonlyArray<number | undefined>;
  }>({
    targetKey,
    cursors: INITIAL_BRANCH_CURSORS,
  });
  const cursors = pagination.targetKey === targetKey ? pagination.cursors : INITIAL_BRANCH_CURSORS;
  const pageAtoms = useMemo(
    () =>
      target.environmentId !== null && target.cwd !== null
        ? cursors.map((cursor) =>
            vcsEnvironment.listRefs({
              environmentId: target.environmentId!,
              input: {
                cwd: target.cwd!,
                ...(query.length > 0 ? { query } : {}),
                ...(cursor === undefined ? {} : { cursor }),
                limit: VCS_REF_LIST_LIMIT,
              },
            }),
          )
        : [],
    [cursors, query, target.cwd, target.environmentId],
  );
  const pagesAtom = useMemo(
    () =>
      Atom.make((get) => pageAtoms.map((atom) => get(atom))).pipe(
        Atom.withLabel(`web:vcs-ref-pages:${targetKey ?? "empty"}`),
      ),
    [pageAtoms, targetKey],
  );
  const results = useAtomValue(pagesAtom);
  const values = branchPageValues(results);
  const refs = new Map<string, VcsRef>();
  for (const value of values) {
    for (const ref of value.refs) {
      refs.set(ref.name, ref);
    }
  }
  const first = values[0] ?? null;
  const last = values.at(-1) ?? null;
  const data: VcsListRefsResult | null =
    first === null || last === null
      ? null
      : {
          refs: [...refs.values()],
          isRepo: first.isRepo,
          hasPrimaryRemote: first.hasPrimaryRemote,
          nextCursor: last.nextCursor,
          totalCount: Math.max(...values.map((value) => value.totalCount)),
        };
  const isPending = results.some((result) => result.waiting);
  const shown = useShownAnswer(
    { data: data === null ? null : results, isPending },
    [target.environmentId, target.cwd],
    query,
  );
  // While the next answer is still to come, the branches of the last one that match it as well.
  const keptPages = data === null && shown !== null ? shown.data : null;
  const keptRefs = useMemo(() => {
    if (keptPages === null) return EMPTY_REFS;
    const wanted = query.toLowerCase();
    const deduped = new Map<string, VcsRef>();
    for (const value of branchPageValues(keptPages)) {
      for (const ref of value.refs) {
        if (ref.name.toLowerCase().includes(wanted)) {
          deduped.set(ref.name, ref);
        }
      }
    }
    return [...deduped.values()];
  }, [keptPages, query]);
  const failed = results.find((result) => result._tag === "Failure");
  const isFetchingNextPage = isPaginatedBranchesNextPagePending(results);
  const error =
    failed?._tag === "Failure"
      ? failureMessage(Cause.squash(failed.cause), "Could not load the branches.")
      : null;
  const refresh = useCallback(() => {
    const firstPage = pageAtoms[0];
    setPagination({ targetKey, cursors: INITIAL_BRANCH_CURSORS });
    if (firstPage !== undefined) {
      appAtomRegistry.refresh(firstPage);
    }
  }, [pageAtoms, targetKey]);
  const loadNext = useCallback(() => {
    if (targetKey === null || data?.nextCursor === null || data?.nextCursor === undefined) {
      return;
    }
    // The page asked for last did not arrive: ask for it once more.
    const lastPage = pageAtoms.at(-1);
    if (lastPage !== undefined && results.at(-1)?._tag === "Failure") {
      appAtomRegistry.refresh(lastPage);
      return;
    }
    setPagination((current) => {
      const currentCursors =
        current.targetKey === targetKey ? current.cursors : INITIAL_BRANCH_CURSORS;
      return currentCursors.includes(data.nextCursor!)
        ? { targetKey, cursors: currentCursors }
        : { targetKey, cursors: [...currentCursors, data.nextCursor!] };
    });
  }, [data?.nextCursor, pageAtoms, results, targetKey]);

  return {
    data,
    refs: data?.refs ?? keptRefs,
    error,
    isPending,
    isFetchingNextPage,
    refresh,
    loadNext,
  };
}

type ProjectPathSearchTarget = ComposerPathSearchTarget & {
  readonly kind?: ProjectEntryKind | undefined;
  readonly imageOnly?: boolean | undefined;
};

export function areProjectPathSearchTargetsEqual(
  left: ProjectPathSearchTarget,
  right: ProjectPathSearchTarget,
): boolean {
  return (
    left.environmentId === right.environmentId &&
    left.cwd === right.cwd &&
    left.query === right.query &&
    left.kind === right.kind &&
    left.imageOnly === right.imageOnly
  );
}

/**
 * What a search shows: its own answer, or while that is still to come the last one from the same
 * source, so a list does not go empty at every letter. `query` names the one the answer belongs to.
 */
function useShownAnswer<Data, Query>(
  result: { readonly data: Data | null; readonly isPending: boolean },
  source: ReadonlyArray<unknown>,
  query: Query,
): { readonly data: Data; readonly query: Query } | null {
  const sourceKey = JSON.stringify(source);
  const [last, setLast] = useState<{
    readonly sourceKey: string;
    readonly data: Data;
    readonly query: Query;
  } | null>(null);
  if (result.data !== null) {
    if (last?.data !== result.data) setLast({ sourceKey, data: result.data, query });
    return { data: result.data, query };
  }
  return result.isPending && last?.sourceKey === sourceKey ? last : null;
}

export function useProjectPathSearch(
  target: ProjectPathSearchTarget,
  limit: number,
  options?: { readonly allowEmptyQuery?: boolean },
) {
  const allowEmptyQuery = options?.allowEmptyQuery === true;
  const normalizedTarget = useMemo(
    () => ({
      environmentId: target.environmentId,
      cwd: target.cwd,
      query: target.query == null ? null : target.query.trim(),
      kind: target.kind,
      imageOnly: target.imageOnly,
    }),
    [target.cwd, target.environmentId, target.imageOnly, target.kind, target.query],
  );
  const debouncedTarget = useDebouncedValue(
    normalizedTarget,
    PROJECT_PATH_SEARCH_DEBOUNCE_MS,
    true,
  );
  const fileAccess = useFilesystemReadAccess(debouncedTarget.environmentId);
  const { canReadFiles } = fileAccess;
  const searchTarget =
    debouncedTarget.environmentId !== null &&
    debouncedTarget.cwd !== null &&
    debouncedTarget.query !== null &&
    (allowEmptyQuery || debouncedTarget.query.length > 0)
      ? {
          environmentId: debouncedTarget.environmentId,
          input: {
            cwd: debouncedTarget.cwd,
            query: debouncedTarget.query,
            limit,
            ...(debouncedTarget.kind ? { kind: debouncedTarget.kind } : {}),
            ...(debouncedTarget.imageOnly ? { imageOnly: true } : {}),
          },
        }
      : null;
  const result = useEnvironmentQuery(
    canReadFiles && searchTarget !== null ? projectEnvironment.searchEntries(searchTarget) : null,
  );
  const hasTarget = searchTarget !== null;
  const shown = useShownAnswer(
    result,
    [
      debouncedTarget.environmentId,
      debouncedTarget.cwd,
      debouncedTarget.kind,
      debouncedTarget.imageOnly === true,
    ],
    debouncedTarget,
  );
  // Names the query the shown files answer, so nobody picks one of them for the new query.
  const shownTarget = shown?.query ?? debouncedTarget;

  return {
    entries: shown?.data.entries ?? EMPTY_PROJECT_ENTRIES,
    error:
      !hasTarget || fileAccess.isPending
        ? null
        : canReadFiles
          ? result.error
          : (fileAccess.error ?? "This connection cannot search host files."),
    isPending:
      !areProjectPathSearchTargetsEqual(normalizedTarget, debouncedTarget) ||
      (hasTarget && (fileAccess.isPending || result.isPending)),
    searchedTarget: shownTarget,
    searchedQuery: shownTarget.query ?? "",
    isSuccess:
      areProjectPathSearchTargetsEqual(normalizedTarget, debouncedTarget) && result.isSuccess,
    truncated: shown?.data.truncated ?? false,
    refresh: result.refresh,
  };
}

export function useComposerPathSearch(target: ComposerPathSearchTarget) {
  // A bare `@` lists files to pick from; outside a mention the query is null and nothing loads.
  return useProjectPathSearch(target, COMPOSER_PATH_SEARCH_LIMIT, { allowEmptyQuery: true });
}

interface ProjectContentSearchTarget {
  readonly environmentId: EnvironmentId | null;
  readonly cwd: string | null;
  readonly query: string;
  readonly caseSensitive: boolean;
  readonly wholeWord: boolean;
  readonly useRegex: boolean;
  readonly fileFilters?: ProjectSearchContentsInput["fileFilters"];
}

export function useProjectContentSearch(target: ProjectContentSearchTarget) {
  const hasTarget = target.environmentId !== null && target.cwd !== null;
  const fileAccess = useFilesystemReadAccess(target.environmentId);
  const canReadFiles = hasTarget && fileAccess.canReadFiles;
  const isCheckingAccess = hasTarget && fileAccess.isPending;
  // Whitespace is significant in content queries; trimming is only used to
  // decide whether the input is blank.
  const query = target.query;
  const hasQuery = query.trim().length > 0;
  const include = target.fileFilters?.include.trim() ?? "";
  const exclude = target.fileFilters?.exclude.trim() ?? "";
  const request = useMemo(
    () => ({
      query,
      ...(include || exclude ? { fileFilters: { include, exclude } } : {}),
    }),
    [query, include, exclude],
  );
  // Send the words and patterns together. Short queries still wait for a pause.
  const debounced = useDebouncedValue(request, SEARCH_DEBOUNCE_MS, query.trim().length > 2);
  const result = useEnvironmentQuery(
    canReadFiles &&
      target.environmentId !== null &&
      target.cwd !== null &&
      hasQuery &&
      debounced.query.trim().length > 0
      ? projectContentSearch({
          environmentId: target.environmentId,
          input: {
            cwd: target.cwd,
            ...debounced,
            limit: PROJECT_CONTENT_SEARCH_LIMIT,
            caseSensitive: target.caseSensitive,
            wholeWord: target.wholeWord,
            useRegex: target.useRegex,
          },
        })
      : null,
  );

  const shown = useShownAnswer(
    result,
    [
      target.environmentId,
      target.cwd,
      target.caseSensitive,
      target.wholeWord,
      target.useRegex,
      debounced.fileFilters,
    ],
    debounced.query,
  );
  const unsupported = debounced.fileFilters && shown && !shown.data.fileFiltersApplied;

  return {
    canReadFiles,
    isCheckingAccess,
    matches: unsupported ? EMPTY_CONTENT_MATCHES : (shown?.data.matches ?? EMPTY_CONTENT_MATCHES),
    error:
      !hasTarget || isCheckingAccess
        ? null
        : !canReadFiles
          ? (fileAccess.error ?? "This connection cannot search host files.")
          : unsupported
            ? "Update SSHCode on the project’s computer to filter files."
            : result.error,
    isPending:
      isCheckingAccess || (canReadFiles && hasQuery && (request !== debounced || result.isPending)),
    hasQuery,
    truncated: shown?.data.truncated ?? false,
    invalidRegex: target.useRegex && shown?.data.regexFallbackError !== undefined,
  };
}

export function useCheckpointDiff(
  target: CheckpointDiffTarget,
  options?: { readonly enabled?: boolean },
) {
  const enabled =
    options?.enabled !== false &&
    target.environmentId !== null &&
    target.threadId !== null &&
    target.fromTurnCount !== null &&
    target.toTurnCount !== null;
  const fullThreadTarget =
    enabled && target.fromTurnCount === 0
      ? {
          environmentId: target.environmentId!,
          input: {
            threadId: target.threadId!,
            toTurnCount: target.toTurnCount!,
            ignoreWhitespace: target.ignoreWhitespace,
          },
        }
      : null;
  const turnTarget =
    enabled && target.fromTurnCount !== 0
      ? {
          environmentId: target.environmentId!,
          input: {
            threadId: target.threadId!,
            fromTurnCount: target.fromTurnCount!,
            toTurnCount: target.toTurnCount!,
            ignoreWhitespace: target.ignoreWhitespace,
          },
        }
      : null;
  const fullThread = useEnvironmentQuery(
    fullThreadTarget === null ? null : orchestrationEnvironment.fullThreadDiff(fullThreadTarget),
  );
  const turn = useEnvironmentQuery(
    turnTarget === null ? null : orchestrationEnvironment.turnDiff(turnTarget),
  );
  return fullThreadTarget === null ? turn : fullThread;
}

/** Full input and output of one timeline item, fetched only while its row is open. */
export function useTurnItemDetail(
  target: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly itemId: TurnItemId;
    readonly revision: string;
  } | null,
) {
  return useEnvironmentQuery(
    target === null
      ? null
      : orchestrationEnvironment.turnItem({
          environmentId: target.environmentId,
          input: { threadId: target.threadId, itemId: target.itemId, revision: target.revision },
        }),
  );
}
