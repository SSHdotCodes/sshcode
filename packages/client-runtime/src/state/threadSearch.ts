import {
  EnvironmentId,
  type OrchestrationProjectShell,
  TurnItemId,
  type OrchestrationV2ProjectedTurnItem,
  OrchestrationSearchThreadsInput,
  type OrchestrationSearchThreadsResult,
  type OrchestrationThreadSearchMatch,
  type ThreadSearchStatus,
} from "@t3tools/contracts";
import {
  compareThreadSearchOrder,
  makeThreadSearchContextMatcher,
  makeThreadSearchTitleStrength,
  threadSearchFolderName,
} from "@t3tools/shared/threadSearch";
import { threadPullRequestSearchTerms } from "@t3tools/shared/threadPullRequests";
import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import { displayThreadTitle } from "../privacy.ts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";

export interface EnvironmentThreadSearchMatch extends OrchestrationThreadSearchMatch {
  readonly environmentId: EnvironmentId;
}

export interface ThreadSearchResultsState {
  readonly matches: ReadonlyArray<EnvironmentThreadSearchMatch>;
  readonly isLoading: boolean;
  readonly failed: boolean;
  readonly pagination?: {
    readonly isLoading: boolean;
    readonly failed: boolean;
    readonly loadMore: () => void;
  };
}

type SearchCursor = NonNullable<OrchestrationSearchThreadsInput["cursor"]>;
interface SearchPage {
  readonly environmentId: EnvironmentId;
  readonly cursor?: SearchCursor;
}

const ThreadSearchKey = Schema.fromJsonString(
  Schema.Tuple([Schema.Array(EnvironmentId), OrchestrationSearchThreadsInput.fields.query]),
);
const decodeThreadSearchKey = Schema.decodeUnknownOption(ThreadSearchKey);

export function makeThreadSearchKey(
  environmentIds: ReadonlyArray<EnvironmentId>,
  query: string,
): string {
  return JSON.stringify([
    [...environmentIds].sort((left, right) => left.localeCompare(right)),
    query,
  ]);
}

function parseThreadSearchKey(key: string) {
  return decodeThreadSearchKey(key);
}

type ThreadSearchChat = Pick<EnvironmentThreadSearchMatch, "environmentId" | "threadId">;
/** What a chat's shell says of its moves. */
export interface ThreadSearchMoves {
  readonly movedFrom?: ThreadSearchChat | undefined;
  readonly movedTo?: ThreadSearchChat | undefined;
}

export function threadSearchMatchKey(match: ThreadSearchChat): string {
  return JSON.stringify([match.environmentId, match.threadId]);
}

export function threadSearchContextTerms(
  thread: {
    readonly title: string;
    readonly worktreePath?: string | null;
    readonly branch?: string | null;
  } & Parameters<typeof threadPullRequestSearchTerms>[0],
  project?: Pick<OrchestrationProjectShell, "title" | "workspaceRoot" | "repositoryIdentity">,
): string[] {
  const folder = (path: string | null | undefined) => path?.split(/[\\/]/).findLast(Boolean);
  const worktree = folder(thread.worktreePath);
  // Project names count only for a real repository: "No project" and its
  // scratch folder are shared by every scratch chat.
  const repository = project?.repositoryIdentity ? project : undefined;
  const displayTitle = displayThreadTitle(thread.title);
  return [
    displayTitle,
    displayTitle !== thread.title ? thread.title : undefined,
    worktree ? threadSearchFolderName(worktree) : undefined,
    thread.branch,
    repository?.title,
    folder(repository?.workspaceRoot),
    project?.repositoryIdentity?.canonicalKey,
    project?.repositoryIdentity?.origin?.canonicalKey,
    project?.repositoryIdentity?.displayName,
    ...threadPullRequestSearchTerms(thread),
  ].filter((term): term is string => !!term);
}

export function resolveThreadSearchActivityAt(thread: {
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly unsettledAt?: string | null | undefined;
  readonly latestUserMessageAt?: string | null | undefined;
  readonly latestRun?:
    | {
        readonly requestedAt: string | null;
        readonly startedAt: string | null;
        readonly completedAt: string | null;
      }
    | null
    | undefined;
}): string | null {
  let latest: string | null = null;
  let latestMs = Number.NEGATIVE_INFINITY;
  for (const candidate of [
    thread.unsettledAt,
    thread.latestUserMessageAt,
    thread.latestRun?.requestedAt,
    thread.latestRun?.startedAt,
    thread.latestRun?.completedAt,
  ]) {
    if (!candidate) continue;
    const parsed = Date.parse(candidate);
    if (parsed > latestMs) {
      latest = candidate;
      latestMs = parsed;
    }
  }
  if (latest !== null) return latest;
  if (Number.isFinite(Date.parse(thread.updatedAt))) return thread.updatedAt;
  return Number.isFinite(Date.parse(thread.createdAt)) ? thread.createdAt : null;
}

export function isThreadSearchMatchAbout(match: OrchestrationThreadSearchMatch): boolean {
  return (
    match.about ??
    (match.messageId === null &&
      !match.matchedModel &&
      !match.matchedHarness &&
      !match.titleCorrection)
  );
}

/**
 * A chat that moved leaves an archived original behind with the same words in it. Where a search
 * finds both, the live chat goes just above the best placed of its originals, or the latest of
 * them where the live chat was not found. Rows arrive ranked; `movesOf` gives each its key and what
 * is known of its moves: the chat it was, or became.
 */
export function placeLiveChatsFirst<T>(
  rows: ReadonlyArray<T>,
  movesOf: (row: T) => {
    readonly key: string;
    readonly movedFrom?: string | undefined;
    readonly movedTo?: string | undefined;
  },
): ReadonlyArray<T> {
  const moves = rows.map(movesOf);
  const became = new Map<string, string>();
  for (const { key, movedFrom } of moves) if (movedFrom !== undefined) became.set(movedFrom, key);
  // The original knows best what it became.
  for (const { key, movedTo } of moves) if (movedTo !== undefined) became.set(key, movedTo);
  if (became.size === 0) return rows;
  const indexes = new Map(moves.map(({ key }, index) => [key, index]));
  const placed = new Set<number>();
  for (const [index, { key }] of moves.entries()) {
    let next = became.get(key);
    if (next !== undefined) {
      let latest = index;
      // A chat can move many times; a damaged record could even lead back to itself.
      const seen = new Set([key]);
      while (next !== undefined && !seen.has(next)) {
        seen.add(next);
        latest = indexes.get(next) ?? latest;
        next = became.get(next);
      }
      if (next === undefined) placed.add(latest);
    }
    placed.add(index);
  }
  return [...placed].map((index) => rows[index]!);
}

/** Fills in what a found chat became where its server did not say but the loaded chat does. */
export function withLoadedMoves(
  matches: ReadonlyArray<EnvironmentThreadSearchMatch>,
  threads: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly id: EnvironmentThreadSearchMatch["threadId"];
    readonly source: Pick<ThreadSearchMoves, "movedTo">;
  }>,
): ReadonlyArray<EnvironmentThreadSearchMatch> {
  if (matches.every((match) => match.movedTo !== undefined)) return matches;
  const moves = new Map(
    threads.flatMap(({ environmentId, id, source: { movedTo } }) =>
      movedTo === undefined
        ? []
        : [[threadSearchMatchKey({ environmentId, threadId: id }), movedTo] as const],
    ),
  );
  if (moves.size === 0) return matches;
  return matches.map((match) => {
    const movedTo = match.movedTo ?? moves.get(threadSearchMatchKey(match));
    return movedTo === undefined ? match : { ...match, movedTo };
  });
}

/** A whole title outranks a newer, longer title with the same words, in either order. */
export function makeChatTitleStrength(query: string, includeWholeTitle = true) {
  const strength = makeThreadSearchTitleStrength(query);
  const words = (text: string): string[] =>
    text
      .normalize("NFD")
      .replace(/\p{M}/gu, "")
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? [];
  const terms = [...new Set(words(query))];
  const single = /^[\p{L}\p{N}]+$/u.test(query) ? terms[0] : undefined;
  return (title: string) => {
    const parts = words(title);
    const whole =
      includeWholeTitle &&
      terms.length > 0 &&
      parts.length === terms.length &&
      terms.every((term) => parts.includes(term));
    // Like the index, keep opening prompts level with whole title words. Only a title
    // containing the letters inside another word ranks below them.
    const fragment =
      single && !parts.includes(single) && parts.some((part) => part.includes(single));
    return strength(title) + Number(whole) + Number(Boolean(single) && !fragment);
  };
}

export function mergeThreadSearchResults<T, R>(input: {
  readonly query: string;
  readonly threads: ReadonlyArray<T>;
  readonly matches: ReadonlyArray<EnvironmentThreadSearchMatch>;
  readonly keyOf: (thread: T) => string;
  readonly titleOf: (thread: T) => string;
  readonly activityAt: (thread: T) => string | null;
  readonly contextTerms: (thread: T) => ReadonlyArray<string>;
  /** The chat's shell, which says where it moved from or to. */
  readonly movesOf?: (thread: T) => ThreadSearchMoves | undefined;
  readonly fromMatch: (match: EnvironmentThreadSearchMatch) => R;
}): Array<T | R> {
  const matchesContext = makeThreadSearchContextMatcher(input.query);
  const titleStrength = makeChatTitleStrength(input.query);
  const matches = new Map(input.matches.map((match) => [threadSearchMatchKey(match), match]));
  const rows: Array<
    ThreadSearchMoves & {
      row: T | R;
      key: string;
      about: boolean;
      literal: boolean;
      matchStrength: number;
      closeness: number | undefined;
      activityAt: string | null;
    }
  > = [];
  for (const thread of input.threads) {
    const key = input.keyOf(thread);
    const title = input.titleOf(thread);
    const match = matches.get(key);
    const moves = input.movesOf?.(thread);
    matches.delete(key);
    const about =
      input.contextTerms(thread).some(matchesContext) ||
      (match !== undefined && isThreadSearchMatchAbout(match));
    if (about || match)
      rows.push({
        row: thread,
        key,
        about,
        literal: match?.literal === true || matchesContext(title),
        matchStrength: about
          ? Math.max(match?.matchStrength ?? 0, 1 + titleStrength(title))
          : (match?.matchStrength ?? 1),
        closeness: match?.closeness,
        activityAt: input.activityAt(thread),
        movedFrom: moves?.movedFrom,
        movedTo: moves?.movedTo ?? match?.movedTo,
      });
  }
  for (const [key, match] of matches) {
    const displayTitle = match.title ? displayThreadTitle(match.title) : "";
    const titleMatches =
      match.title !== undefined && (matchesContext(displayTitle) || matchesContext(match.title));
    const about = isThreadSearchMatchAbout(match) || titleMatches;
    rows.push({
      row: input.fromMatch(match),
      key,
      about,
      literal: match.literal === true || titleMatches,
      matchStrength: about
        ? Math.max(match.matchStrength ?? 0, 1 + titleStrength(displayTitle))
        : (match.matchStrength ?? 1),
      closeness: match.closeness,
      activityAt: match.activityAt ?? match.messageCreatedAt,
      movedTo: match.movedTo,
    });
  }
  rows.sort(
    (left, right) => compareThreadSearchOrder(left, right) || left.key.localeCompare(right.key),
  );
  return placeLiveChatsFirst(rows, ({ key, movedFrom, movedTo }) => ({
    key,
    movedFrom: movedFrom && threadSearchMatchKey(movedFrom),
    movedTo: movedTo && threadSearchMatchKey(movedTo),
  })).map(({ row }) => row);
}

/**
 * The matches a search already shows, where an answer brings the same ones again: the last one of
 * a search often only says that it is complete, and the whole list was redrawn for it.
 */
export function keepShownMatches(
  shown: Option.Option<ThreadSearchResultsState>,
  matches: ThreadSearchResultsState["matches"],
): ThreadSearchResultsState["matches"] {
  return Option.isSome(shown) && JSON.stringify(shown.value.matches) === JSON.stringify(matches)
    ? shown.value.matches
    : matches;
}

/**
 * Combines one search query atom per environment. Invalid search keys, failed
 * requests, and disconnected environments contribute no content matches,
 * preserving local title search as the compatibility fallback.
 */
export function createThreadSearchResultsAtomFamily<E>(options: {
  readonly getSearchAtom: (
    environmentId: EnvironmentId,
    query: string,
    cursor?: SearchCursor,
  ) => Atom.Atom<AsyncResult.AsyncResult<OrchestrationSearchThreadsResult, E>>;
  readonly labelPrefix: string;
}) {
  return Atom.family((key: string) => {
    const request = Atom.make<{
      readonly pages: ReadonlyArray<SearchPage>;
      readonly matches: ReadonlyArray<EnvironmentThreadSearchMatch>;
    } | null>(null).pipe(Atom.setIdleTTL(0));
    return Atom.make((get): ThreadSearchResultsState => {
      const parsedKey = parseThreadSearchKey(key);
      if (Option.isNone(parsedKey)) {
        return { matches: [], isLoading: false, failed: false };
      }

      const [environmentIds, query] = parsedKey.value;
      const pending = get(request);
      const pages =
        pending?.pages ?? environmentIds.map((environmentId): SearchPage => ({ environmentId }));
      const matches = new Map(
        pending?.matches.map((match) => [threadSearchMatchKey(match), match] as const),
      );
      const next: SearchPage[] = [];
      const failedPages: Array<ReturnType<typeof options.getSearchAtom>> = [];
      let isLoading = false;

      for (const { environmentId, cursor } of pages) {
        const source = options.getSearchAtom(environmentId, query, cursor);
        const result = get(source);
        const waiting = result.waiting || (pending !== null && AsyncResult.isInitial(result));
        isLoading ||= waiting;
        if (pending && waiting) {
          if (cursor) next.push({ environmentId, cursor });
          continue;
        }
        if (AsyncResult.isFailure(result)) {
          failedPages.push(source);
          if (cursor) next.push({ environmentId, cursor });
        }
        const value = Option.getOrNull(AsyncResult.value(result));
        if (value === null) continue;
        if (!AsyncResult.isFailure(result) && value.nextCursor)
          next.push({ environmentId, cursor: value.nextCursor });
        for (const match of value.matches) {
          const scopedMatch = { ...match, environmentId };
          const matchKey = threadSearchMatchKey(scopedMatch);
          if (!matches.has(matchKey)) matches.set(matchKey, scopedMatch);
        }
      }

      const sorted = [...matches.values()].sort(
        (left, right) =>
          compareThreadSearchOrder(
            {
              about: isThreadSearchMatchAbout(left),
              literal: left.literal,
              matchStrength: left.matchStrength,
              closeness: left.closeness,
              activityAt: left.activityAt ?? left.messageCreatedAt,
            },
            {
              about: isThreadSearchMatchAbout(right),
              literal: right.literal,
              matchStrength: right.matchStrength,
              closeness: right.closeness,
              activityAt: right.activityAt ?? right.messageCreatedAt,
            },
          ) || threadSearchMatchKey(left).localeCompare(threadSearchMatchKey(right)),
      );
      const visible = keepShownMatches(get.self<ThreadSearchResultsState>(), sorted);
      const base = {
        matches: visible,
        isLoading: pending === null && isLoading,
        // "Nothing found" is only true when every computer could be searched.
        failed: pending === null && failedPages.length > 0 && visible.length === 0,
      };
      if (!next.length || (pending === null && isLoading)) return base;
      const registry = get.registry;
      return {
        ...base,
        pagination: {
          isLoading,
          failed: pending !== null && failedPages.length > 0,
          loadMore: () => {
            // An old event handler or a double tap must not replace a page already in flight.
            if (isLoading || registry.get(request) !== pending) return;
            registry.set(request, { pages: next, matches: visible });
            if (pending) for (const page of failedPages) registry.refresh(page);
          },
        },
      };
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`${options.labelPrefix}:${key}`));
  });
}

const AWAY = new Set<EnvironmentConnectionPhase>([
  "offline",
  "connecting",
  "reconnecting",
  "error",
]);

/**
 * What there is to say when a search found nothing, or null when every computer was searched. One
 * that isn't connected is not searched, so the chat may well be there; one that is switched off in
 * the app is left out.
 */
export function threadSearchNotice(
  search: Pick<ThreadSearchResultsState, "failed"> & { readonly isPending: boolean },
  computers: ReadonlyArray<{ readonly label: string; readonly phase: EnvironmentConnectionPhase }>,
): string | null {
  if (search.isPending) return "Searching chat messages…";
  const away = computers.filter(({ phase }) => AWAY.has(phase));
  const searched = computers.some(({ phase }) => phase === "connected");
  const failed = search.failed || (away.length > 0 && !searched);
  const outcome = failed ? "Couldn't search messages" : "No matching chats";
  if (away.length === 0) return failed ? outcome : null;
  return away.length === 1
    ? `${outcome}. ${away[0]!.label} isn't connected.`
    : `${outcome}. ${away.length} computers aren't connected.`;
}

/** How far a computer's chat search is, for its settings. */
export function threadSearchStatusText(status: ThreadSearchStatus): string {
  const { embeddedChunks, totalChunks, modelStatus } = status;
  const meaning =
    modelStatus === "unavailable"
      ? "Keyword only"
      : modelStatus === "checking"
        ? "Checking model"
        : embeddedChunks < totalChunks
          ? `Meaning search ${Math.floor((embeddedChunks / totalChunks) * 100)}% ready`
          : "Meaning search ready";
  return [
    `Indexed ${status.indexedMessages.toLocaleString()} of ${status.totalMessages.toLocaleString()} messages`,
    status.model,
    meaning,
    ...(status.paused ? ["Paused"] : []),
  ].join(" · ");
}

/** A search selection survives navigation until the destination timeline can reveal it. */
export const pendingThreadSearchJumpAtom = Atom.make<EnvironmentThreadSearchMatch | null>(
  null,
).pipe(Atom.keepAlive);

export type TimelineJumpTarget = Pick<
  import("../threadMedia.ts").ThreadMediaItem,
  "sourceItemId" | "messageId"
> & {
  /** A find result uses its entry ID across the visible transcript, including inherited rows. */
  readonly sourceThreadId?: import("@t3tools/contracts").ThreadId;
};
export interface TimelineJumpRequest {
  readonly item: TimelineJumpTarget;
  readonly sequence: number;
  readonly highlight?: boolean;
}
/** In a forked chat the earlier messages still belong to its source, so the target names no chat. */
export function searchJumpTarget(match: EnvironmentThreadSearchMatch): TimelineJumpTarget | null {
  return match.messageId
    ? {
        sourceItemId: TurnItemId.make(match.messageId),
        messageId: match.messageId,
      }
    : null;
}
export function matchesTimelineJump(
  projected: OrchestrationV2ProjectedTurnItem | undefined,
  target: TimelineJumpTarget,
) {
  return (
    projected !== undefined &&
    (target.sourceThreadId === undefined || projected.sourceThreadId === target.sourceThreadId) &&
    (projected.sourceItemId === target.sourceItemId ||
      (target.sourceThreadId === undefined && projected.item.id === target.sourceItemId) ||
      (target.messageId !== undefined &&
        "messageId" in projected.item &&
        projected.item.messageId === target.messageId))
  );
}
