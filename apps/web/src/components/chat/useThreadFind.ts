import type { InlineSkill } from "@t3tools/shared/inlineSkills";
import type {
  OrchestrationV2ThreadProjection,
  OrchestrationV2SearchThreadResult,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { orchestrationEnvironment } from "~/state/orchestration";
import { useEnvironmentQuery } from "~/state/query";
import { useDebouncedValue } from "~/state/queries";
import {
  type ThreadFindPositionReader,
  type ThreadFindStart,
  stepThreadFindIndex,
} from "./threadFind";
import type { readThreadFindSelection } from "./threadFindPosition";
import { useSplitChatPane } from "./SplitChatPaneContext";
import { subscribeThreadFindOpen } from "./threadFindActionBus";
import { toastManager } from "../ui/toast";

const EMPTY_SKILLS: readonly InlineSkill[] = [];
/** The limits of `OrchestrationV2SearchThreadInput`; a search beyond them is refused as a whole. */
const MAX_SKILLS = 1_000;
const MAX_SKILL_NAME_LENGTH = 200;

const CLOSED_FIND = {
  threadKey: null as string | null,
  query: "",
  offset: 0,
  start: undefined as ThreadFindStart | undefined,
  focusRequestId: 0,
  navigationId: 0,
  requestId: 0,
  localSelection: null as {
    base: OrchestrationV2SearchThreadResult;
    baseNavigationId: number;
    activeIndex: number;
    match: NonNullable<OrchestrationV2SearchThreadResult["match"]>;
    navigationId: number;
  } | null,
};

/** Owns find state for the active thread and its environment. */
export function useThreadFind({
  thread,
  enabled,
  progressive = false,
  skills = EMPTY_SKILLS,
  content,
}: {
  thread: ScopedThreadRef | null;
  enabled: boolean;
  progressive?: boolean;
  skills?: readonly InlineSkill[];
  content:
    | (Pick<OrchestrationV2ThreadProjection, "visibleTurnItems" | "runs"> &
        Partial<Pick<OrchestrationV2ThreadProjection, "updatedAt">>)
    | undefined;
}) {
  const findSelectionReaderRef = useRef<(() => ReturnType<typeof readThreadFindSelection>) | null>(
    null,
  );
  const findPositionReaderRef = useRef<ThreadFindPositionReader | null>(null);
  const lastContentRef = useRef(content);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const refreshAfterSearchRef = useRef(false);
  const threadKey = thread ? scopedThreadKey(thread) : null;
  const [state, setState] = useState(CLOSED_FIND);
  if (state.threadKey !== null && (!enabled || state.threadKey !== threadKey))
    setState(CLOSED_FIND);
  const isOpen = enabled && threadKey !== null && state.threadKey === threadKey;
  const open = useCallback(() => {
    if (threadKey === null) return;
    if (!enabled) {
      toastManager.add({
        id: "thread-find-unavailable",
        title: "This computer cannot search in chats yet.",
        description: "Update SSHCode on it.",
      });
      return;
    }
    const selection = findSelectionReaderRef.current?.();
    const query = selection?.query ?? (state.threadKey === threadKey ? state.query : "");
    const start =
      selection?.start ??
      (query.trim() ? findPositionReaderRef.current?.(query.trim()) : undefined);
    setState((previous) => {
      const current = previous.threadKey === threadKey ? previous : CLOSED_FIND;
      return {
        ...current,
        threadKey,
        focusRequestId: previous.focusRequestId + 1,
        query,
        ...(query.trim()
          ? {
              start,
              offset: 0,
              localSelection: null,
              navigationId: current.navigationId + 1,
              requestId: current.navigationId + 1,
            }
          : {}),
      };
    });
  }, [enabled, state.query, state.threadKey, threadKey]);
  const close = useCallback(() => setState(CLOSED_FIND), []);
  // "Find in chat" names no chat: in split view it means the one in use.
  const focused = useSplitChatPane()?.focused ?? true;
  useEffect(() => (focused ? subscribeThreadFindOpen(open) : undefined), [focused, open]);

  const remote = useServerResults(
    isOpen ? thread : null,
    state.query,
    state.offset,
    state.requestId,
    state.start,
    skills,
    progressive,
  );
  const status: "loading" | "error" | null = remote.error
    ? "error"
    : remote.isPending && remote.data === null
      ? "loading"
      : null;
  const localSelection = rebaseLocalSelection(
    state.localSelection,
    remote.data,
    remote.navigationId,
  );
  const count = remote.data?.totalMatches ?? 0;
  const activeIndex = localSelection?.activeIndex ?? remote.data?.activeIndex ?? 0;
  const selectedMatch = localSelection?.match ?? remote.data?.match;
  const entryId = selectedMatch?.entryId;
  const runId = selectedMatch?.runId;
  const occurrence = selectedMatch?.occurrence;
  // Finishing the count must not rerender the timeline or request another jump.
  const match = useMemo(
    () =>
      entryId !== undefined && occurrence !== undefined
        ? { entryId, runId: runId ?? null, occurrence }
        : null,
    [entryId, runId, occurrence],
  );
  const counting = remote.data?.complete === false;
  const navigationId = localSelection?.navigationId ?? remote.navigationId;
  // The bar is handed on through a context above the whole timeline. A new function per streamed
  // chunk would make React walk every message for it, so its handlers read the latest step here.
  const stepRef = useRef((_delta: number) => {});
  const step = (delta: number) => {
    if (count === 0 || counting) return;
    setState((previous) => {
      const local = rebaseLocalSelection(previous.localSelection, remote.data, remote.navigationId);
      const pending = previous.navigationId !== (local?.navigationId ?? remote.navigationId);
      const selected = local?.match ?? remote.data?.match;
      const nextIndex = stepThreadFindIndex(
        local?.activeIndex ?? remote.data?.activeIndex ?? 0,
        count,
        delta,
      );
      const entry = remote.data?.navigation?.find(
        (entry) => nextIndex >= entry.startIndex && nextIndex < entry.startIndex + entry.count,
      );
      const nextNavigationId = previous.navigationId + 1;
      if (
        !pending &&
        !remote.isPending &&
        entry &&
        remote.data &&
        (!local ||
          local.base === remote.data ||
          remote.data.navigation?.some(
            (entry) =>
              entry.entryId === local.match.entryId && local.match.occurrence < entry.count,
          )) &&
        refreshTimerRef.current === null &&
        lastContentRef.current === content
      ) {
        return {
          ...previous,
          navigationId: nextNavigationId,
          localSelection: {
            base: remote.data,
            baseNavigationId: remote.navigationId,
            activeIndex: nextIndex,
            match: {
              entryId: entry.entryId,
              runId: entry.runId,
              occurrence: nextIndex - entry.startIndex,
            },
            navigationId: nextNavigationId,
          },
        };
      }
      return {
        ...previous,
        start:
          pending || !selected
            ? previous.start
            : { entryId: selected.entryId, occurrence: selected.occurrence },
        offset: pending ? previous.offset + delta : delta,
        navigationId: nextNavigationId,
        requestId: nextNavigationId,
      };
    });
  };

  useLayoutEffect(() => {
    stepRef.current = step;
  });
  const onNext = useCallback(() => stepRef.current(1), []);
  const onPrevious = useCallback(() => stepRef.current(-1), []);

  // Refresh at most once per 300 ms, even while tokens continue arriving.
  // An identity anchor keeps newly inserted matches from shifting the selection.
  const refreshLiveResultsRef = useRef(() => {});
  useLayoutEffect(() => {
    refreshLiveResultsRef.current = () => {
      if (!isOpen || !state.query.trim()) return;
      // Paging can change client content while the server is still counting.
      // Coalesce those updates instead of repeatedly restarting the scan.
      if (progressive && remote.isPending) {
        refreshAfterSearchRef.current = true;
        return;
      }
      if (!match || state.navigationId !== navigationId) {
        remote.refresh();
        return;
      }
      const start = { entryId: match.entryId, occurrence: match.occurrence };
      if (
        state.offset === 0 &&
        state.start?.entryId === start.entryId &&
        state.start.occurrence === start.occurrence &&
        state.requestId === state.navigationId
      ) {
        remote.refresh();
      } else {
        setState((previous) => ({
          ...previous,
          start,
          offset: 0,
          requestId: previous.navigationId,
        }));
      }
    };
  });
  useEffect(() => {
    if (!refreshAfterSearchRef.current || remote.isPending) return;
    refreshAfterSearchRef.current = false;
    if (!remote.error) refreshLiveResultsRef.current();
  }, [remote.isPending, remote.error]);
  useEffect(() => {
    const previous = lastContentRef.current;
    if (previous === content) return;
    lastContentRef.current = content;
    if (!isOpen || !state.query.trim() || refreshTimerRef.current !== null) return;
    // Find already searched the whole chat. Merging older pages, including the
    // second pass that fills in gaps, keeps the live revision and the last item.
    if (
      previous &&
      content &&
      previous.runs === content.runs &&
      previous.updatedAt === content.updatedAt &&
      previous.visibleTurnItems.length < content.visibleTurnItems.length &&
      previous.visibleTurnItems.at(-1)?.item === content.visibleTurnItems.at(-1)?.item
    )
      return;
    refreshTimerRef.current = setTimeout(() => {
      refreshTimerRef.current = null;
      refreshLiveResultsRef.current();
    }, 300);
  }, [content, isOpen, state.query]);
  useEffect(() => {
    if (!isOpen || threadKey === null || !state.query.trim()) return;
    return () => {
      if (refreshTimerRef.current !== null) clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = null;
      refreshAfterSearchRef.current = false;
    };
  }, [threadKey, isOpen, state.query]);

  const findExpanded = isOpen && state.query.trim().length > 0;
  const findQuery = isOpen && remote.data?.match ? state.query : "";
  const timelineProps = useMemo(
    () => ({
      findOpen: isOpen,
      // Keep folds open between keystrokes while the next result loads.
      findExpanded,
      findPositionReaderRef,
      findSelectionReaderRef,
      findQuery,
      activeFindMatch: match,
      findNavigationId: navigationId,
    }),
    [isOpen, findExpanded, findQuery, match, navigationId],
  );

  return {
    isOpen,
    open,
    close,
    barProps: {
      open: isOpen,
      query: state.query,
      matchCount: count,
      counting,
      activeIndex,
      status,
      navigationId: state.navigationId,
      settled:
        status === "error" || (status === null && !counting && navigationId === state.navigationId),
      focusRequestId: state.focusRequestId,
      onRetry: remote.refresh,
      onQueryChange: (query: string) => {
        const start = findPositionReaderRef.current?.(query.trim());
        setState((previous) => ({
          ...previous,
          query,
          offset: 0,
          start,
          localSelection: null,
          navigationId: previous.navigationId + 1,
          requestId: previous.navigationId + 1,
        }));
      },
      onNext,
      onPrevious,
      onClose: close,
    },
    timelineProps,
  };
}

/** A response for an older anchor can update counts without undoing newer local steps. */
function rebaseLocalSelection(
  selection: typeof CLOSED_FIND.localSelection,
  data: OrchestrationV2SearchThreadResult | null,
  navigationId: number,
) {
  if (!selection || !data) return null;
  if (selection.base === data && selection.baseNavigationId === navigationId) return selection;
  if (navigationId >= selection.navigationId) return null;
  const entry = data.navigation?.find((entry) => entry.entryId === selection.match.entryId);
  if (!entry || selection.match.occurrence >= entry.count) return selection;
  const activeIndex = entry.startIndex + selection.match.occurrence;
  return activeIndex === selection.activeIndex ? selection : { ...selection, activeIndex };
}

/** Query atoms cancel obsolete requests; navigation retains only the current query's result. */
function useServerResults(
  thread: ScopedThreadRef | null,
  query: string,
  offset: number,
  navigationId: number,
  start: ThreadFindStart | undefined,
  skills: readonly InlineSkill[],
  progressive: boolean,
) {
  const skillLabels = useMemo(
    () =>
      skills
        .filter(
          ({ name, displayName = "" }) =>
            name.length <= MAX_SKILL_NAME_LENGTH && displayName.length <= MAX_SKILL_NAME_LENGTH,
        )
        .slice(0, MAX_SKILLS)
        .map(({ name, displayName }) => ({ name, displayName })),
    [skills],
  );
  const normalizedQuery = query.trim();
  // A single letter would jump to its first match while the word is still being typed.
  const debouncedQuery = useDebouncedValue(normalizedQuery, 100, normalizedQuery.length > 1);
  const environmentId = thread?.environmentId;
  const threadId = thread?.threadId;
  const atom = useMemo(
    () =>
      environmentId && threadId && debouncedQuery && normalizedQuery === debouncedQuery
        ? (progressive
            ? orchestrationEnvironment.threadFindProgressive
            : orchestrationEnvironment.threadFind)({
            environmentId,
            input: {
              threadId,
              query: debouncedQuery,
              ...(start ? { start } : {}),
              ...(offset !== 0 ? { offset } : {}),
              skills: skillLabels,
              subagents: true,
            },
          })
        : null,
    [
      environmentId,
      threadId,
      debouncedQuery,
      normalizedQuery,
      start,
      offset,
      skillLabels,
      progressive,
    ],
  );
  const result = useEnvironmentQuery(atom);
  const key = thread
    ? JSON.stringify([thread.environmentId, thread.threadId, normalizedQuery, skillLabels])
    : null;
  const [previous, setPrevious] = useState({
    key,
    data: result.data,
    navigationId,
  });
  if (
    previous.key !== key ||
    (result.data !== null &&
      (!result.isPending || (progressive && previous.data !== result.data)) &&
      (previous.data !== result.data || previous.navigationId !== navigationId))
  ) {
    const response = result.data;
    setPrevious({
      key,
      data: response,
      navigationId,
    });
  }
  return {
    ...result,
    data: key === previous.key && !result.error ? previous.data : null,
    navigationId: previous.navigationId,
    isPending:
      thread !== null &&
      normalizedQuery.length > 0 &&
      (normalizedQuery !== debouncedQuery || result.isPending),
  };
}
