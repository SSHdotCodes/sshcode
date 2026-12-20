import {
  isHelperThreadId,
  ThreadId,
  usagePlanWeight,
  type UsageContributors,
  type UsageProviderKind,
} from "@t3tools/contracts";
import { totalTokens, type UsageRecord } from "@t3tools/provider-core/server/usage";
import * as DateTime from "effect/DateTime";

export interface ContributorTurn {
  readonly threadId: string;
  readonly title: string;
  readonly subagent: number;
  readonly driver: string;
  readonly sessionId: string | null;
  readonly start: string | null;
  readonly end: string | null;
  readonly complete: number;
  readonly tokens: number;
  readonly cached: number;
  readonly output: number;
}

interface Observations {
  start: number;
  end: number;
  tokens: number;
  cached: number;
  output: number;
  last: number;
}

type Windows = Map<UsageProviderKind, Map<string, Observations[]>>;

const MINUTE = 60_000;
/** The span a measured plan pace is split over: about the hour the pace itself covers. */
const RECENT_MS = 60 * MINUTE;
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

// A turn can run for days, cross the reset, or end without a final counter on
// restart. Use only saved response counts within its own time range. Context
// size is a snapshot of one request and cannot substitute for turn usage.
// Every turn in the last hour also gets a recent window, finished ones
// included, so a running chat's share of the pace has the whole hour beside it.
export function contributorSamples(
  turns: readonly ContributorTurn[],
  from: number,
  now: number,
  providers: ReadonlyMap<string, UsageProviderKind>,
) {
  const samples = new Map<ContributorTurn, Observations>();
  const recent = new Map<ContributorTurn, Observations>();
  const recentFrom = Math.max(from, now - RECENT_MS);
  const windows: Windows = new Map();
  const recentWindows: Windows = new Map();
  let earliest = Number.POSITIVE_INFINITY;
  const track = (
    into: Map<ContributorTurn, Observations>,
    index: Windows,
    turn: ContributorTurn,
    provider: UsageProviderKind,
    sessionId: string,
    start: number,
    end: number,
  ) => {
    const sample = { start, end, tokens: 0, cached: 0, output: 0, last: 0 };
    into.set(turn, sample);
    const sessions = index.get(provider) ?? new Map<string, Observations[]>();
    const list = sessions.get(sessionId) ?? [];
    list.push(sample);
    sessions.set(sessionId, list);
    index.set(provider, sessions);
    earliest = Math.min(earliest, start);
  };
  for (const turn of turns) {
    const provider = providers.get(turn.driver);
    if (!provider || !turn.sessionId || !turn.start) continue;
    const start = Date.parse(turn.start);
    if (!Number.isFinite(start)) continue;
    const end = turn.end ? Date.parse(turn.end) : now;
    if (end >= recentFrom) {
      track(
        recent,
        recentWindows,
        turn,
        provider,
        turn.sessionId,
        Math.max(start, recentFrom),
        end,
      );
    }
    if (turn.complete && turn.end && start >= from) continue;
    track(samples, windows, turn, provider, turn.sessionId, Math.max(start, from), end);
  }
  for (const index of [windows, recentWindows])
    for (const sessions of index.values())
      for (const list of sessions.values()) list.sort((a, b) => b.start - a.start);
  const add = (window: Observations, record: UsageRecord, at: number) => {
    window.tokens += totalTokens(record.totals);
    window.cached += record.totals.cachedInputTokens;
    window.output += record.totals.outputTokens;
    window.last = Math.max(at, window.last);
  };
  return {
    samples,
    recent,
    recentFrom,
    /**
     * Transcript files last written before this cannot hold a wanted response,
     * a minute early for coarse modification times. Undefined when nothing
     * needs saved responses at all.
     */
    oldestUseful: Number.isFinite(earliest) ? earliest - MINUTE : undefined,
    collect(
      provider: UsageProviderKind,
      records: readonly UsageRecord[],
      unique: (record: UsageRecord) => boolean,
    ) {
      const sessions = windows.get(provider);
      const recentSessions = recentWindows.get(provider);
      if (!sessions && !recentSessions) return;
      for (const record of records) {
        const at = record.timestampMs;
        if (at < from || at > now) continue;
        const contains = (w: Observations) => at >= w.start && at <= w.end;
        const window = sessions?.get(record.sessionId)?.find(contains);
        const latest =
          at >= recentFrom ? recentSessions?.get(record.sessionId)?.find(contains) : undefined;
        if ((!window && !latest) || !unique(record)) continue;
        if (window) add(window, record, at);
        if (latest) add(latest, record, at);
      }
    },
  };
}

type Activity = Pick<ReturnType<typeof contributorSamples>, "samples" | "recent" | "recentFrom">;

interface Mix {
  tokens: number;
  cachedTokens: number;
  outputTokens: number;
}

const byWeight = (a: Mix & { threadId: string }, b: Mix & { threadId: string }) =>
  usagePlanWeight(b) - usagePlanWeight(a) || a.threadId.localeCompare(b.threadId);

export function aggregateContributors(
  turns: readonly ContributorTurn[],
  { samples, recent, recentFrom }: Activity,
  since: string,
  readAt: string,
): UsageContributors {
  type Chat = UsageContributors["chats"][number] & Mix;
  const byThread = new Map<string, Chat>();
  let volume = 0,
    cachedTokens = 0,
    outputTokens = 0,
    subagentTokens = 0,
    incompleteTurns = 0,
    last = 0;
  for (const turn of turns) {
    const sample = samples.get(turn);
    const split = sample !== undefined && turn.start !== null && turn.start < since;
    // Never add a transcript count on top of the provider's final count.
    const saved =
      sample && sample.tokens > 0 && (split || !turn.end || sample.tokens > turn.tokens)
        ? sample
        : undefined;
    const tokens = saved?.tokens ?? (turn.end && !split ? turn.tokens : 0);
    if (turn.end && (split || !turn.complete) && !saved) incompleteTurns++;
    if (tokens <= 0) continue;
    if (saved) last = Math.max(last, saved.last);
    const cached = saved?.cached ?? turn.cached;
    const output = saved?.output ?? turn.output;
    volume += tokens;
    cachedTokens += cached;
    outputTokens += output;
    if (turn.subagent) subagentTokens += tokens;
    if (isHelperThreadId(turn.threadId)) continue;
    const previous = byThread.get(turn.threadId);
    const at = turn.end ?? readAt;
    byThread.set(turn.threadId, {
      threadId: ThreadId.make(turn.threadId),
      title: turn.title || "Chat",
      subagent: Boolean(turn.subagent),
      tokens: (previous?.tokens ?? 0) + tokens,
      cachedTokens: (previous?.cachedTokens ?? 0) + cached,
      outputTokens: (previous?.outputTokens ?? 0) + output,
      lastAt: previous && previous.lastAt > at ? previous.lastAt : at,
    });
  }
  const ranked = [...byThread.values()].sort(
    (a, b) =>
      b.tokens - a.tokens ||
      b.lastAt.localeCompare(a.lastAt) ||
      a.threadId.localeCompare(b.threadId),
  );
  // Clients rank plan points by weight, which token order can miss.
  const heaviest = new Set([...ranked].sort(byWeight).slice(0, 3));
  const chats = ranked.filter((chat, index) => index < 8 || heaviest.has(chat));

  const span: Mix = { tokens: 0, cachedTokens: 0, outputTokens: 0 };
  const running = new Set<string>();
  const recentByThread = new Map<string, Mix & { threadId: ThreadId }>();
  let recentLast = 0;
  for (const [turn, sample] of recent) {
    span.tokens += sample.tokens;
    span.cachedTokens += sample.cached;
    span.outputTokens += sample.output;
    recentLast = Math.max(recentLast, sample.last);
    if (isHelperThreadId(turn.threadId)) continue;
    if (!turn.end) running.add(turn.threadId);
    if (sample.tokens <= 0) continue;
    const chat = recentByThread.get(turn.threadId) ?? {
      threadId: ThreadId.make(turn.threadId),
      tokens: 0,
      cachedTokens: 0,
      outputTokens: 0,
    };
    chat.tokens += sample.tokens;
    chat.cachedTokens += sample.cached;
    chat.outputTokens += sample.output;
    recentByThread.set(turn.threadId, chat);
  }
  return {
    readAt,
    ...(last ? { lastSampleAt: iso(last) } : {}),
    totalTokens: volume,
    cachedTokens,
    outputTokens,
    subagentTokens,
    incompleteTurns,
    chats,
    recent: {
      since: iso(recentFrom),
      ...(recentLast ? { lastSampleAt: iso(recentLast) } : {}),
      ...span,
      chats: [...recentByThread.values()]
        .filter((chat) => running.has(chat.threadId))
        .sort(byWeight)
        .slice(0, 16),
    },
  };
}
