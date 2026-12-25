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
  /** Input written to the provider's cache, where it says so. Part of `tokens`. */
  readonly cacheWrite?: number;
  /** The agent sent subagents of its own, whose work its count leaves out. */
  readonly subagents?: number | null;
  /** When the session's next turn began. Until then, such subagents can still be working. */
  readonly nextStart?: string | null;
  readonly model?: string | null;
  /** The model and options its run asked for, as stored JSON. */
  readonly selection?: string | null;
  /** The chat this work was done for, across every level of subagents. */
  readonly rootId?: string | null;
  readonly rootTitle?: string | null;
  /** Set when that chat is itself a subagent: the chat that sent it runs on another computer. */
  readonly awayParentId?: string | null;
  readonly deleted?: number;
  /** See `withoutOwnCount`. */
  readonly subagentsOnly?: true;
}

/** A turn on a model the limit leaves out: only saved replies of its subagents can count. */
export const withoutOwnCount = (turn: ContributorTurn): ContributorTurn => ({
  ...turn,
  subagentsOnly: true,
  model: null,
  tokens: 0,
  cached: 0,
  output: 0,
  cacheWrite: 0,
});

interface Observations {
  start: number;
  end: number;
  tokens: number;
  cached: number;
  output: number;
  costUsd: number | undefined;
  last: number;
}

type Windows = Map<UsageProviderKind, Map<string, Observations[]>>;

const MINUTE = 60_000;
/** The span a measured plan pace is split over: about the hour the pace itself covers. */
const RECENT_MS = 60 * MINUTE;
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

/** Claude's own subagents write their replies under the chat's session. */
const leavesOutSubagents = (turn: ContributorTurn) =>
  Boolean(turn.subagents) && turn.driver === "claudeAgent";

const claudeModel = (id: string) => id.toLowerCase().replace(/\[.*$/, "");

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
  options: {
    /** List price of one saved response, or undefined when its model has none. */
    readonly price?: (record: UsageRecord) => number | undefined;
    /** Set for a limit that counts only these models. */
    readonly modelIds?: readonly string[] | undefined;
  } = {},
) {
  const limitModels = options.modelIds?.map(claudeModel);
  // A chat on one Claude model can send subagents on another.
  const counts = ({ provider, model }: UsageRecord) =>
    provider !== "claude" ||
    limitModels === undefined ||
    limitModels.some((id) => claudeModel(model).includes(id) || id.includes(claudeModel(model)));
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
    const sample = {
      start,
      end,
      tokens: 0,
      cached: 0,
      output: 0,
      costUsd: 0,
      last: 0,
    };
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
    const end =
      turn.end === null
        ? now
        : !leavesOutSubagents(turn)
          ? Date.parse(turn.end)
          : turn.nextStart
            ? Math.max(Date.parse(turn.end), Date.parse(turn.nextStart) - 1)
            : now;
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
    if (turn.complete && turn.end && start >= from && !leavesOutSubagents(turn)) continue;
    track(samples, windows, turn, provider, turn.sessionId, Math.max(start, from), end);
  }
  for (const index of [windows, recentWindows])
    for (const sessions of index.values())
      for (const list of sessions.values()) list.sort((a, b) => b.start - a.start);
  const add = (window: Observations, record: UsageRecord, at: number) => {
    window.tokens += totalTokens(record.totals);
    window.cached += record.totals.cachedInputTokens;
    window.output += record.totals.outputTokens;
    const price = totalTokens(record.totals) === 0 ? 0 : options.price?.(record);
    window.costUsd =
      price === undefined || window.costUsd === undefined ? undefined : window.costUsd + price;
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
        if (at < from || at > now || !counts(record)) continue;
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

/** What the price of a turn's own count depends on besides its model. */
export interface PricedMix extends Mix {
  readonly cacheWriteTokens: number;
  /** The part of them kept for an hour. */
  readonly hourCacheWriteTokens: number;
}

const byWeight = (a: Mix & { threadId: string }, b: Mix & { threadId: string }) =>
  usagePlanWeight(b) - usagePlanWeight(a) || a.threadId.localeCompare(b.threadId);

/** Chats sent to a client, and subagents within one. Everything past them still counts in the totals. */
const MAX_WORK_ITEMS = 40;
const MAX_WORK_SUBAGENTS = 12;

type Work = NonNullable<UsageContributors["work"]>;
type WorkAmount = Work["total"];

/** Adds `more` in place. One unpriced part leaves the whole without a price. */
function addAmount(into: { -readonly [K in keyof WorkAmount]: WorkAmount[K] }, more: WorkAmount) {
  into.tokens += more.tokens;
  into.cachedTokens += more.cachedTokens;
  into.outputTokens += more.outputTokens;
  into.costUsd =
    into.costUsd === undefined || more.costUsd === undefined
      ? undefined
      : into.costUsd + more.costUsd;
}

const NOTHING = { tokens: 0, cachedTokens: 0, outputTokens: 0, costUsd: 0 };

/** Rolls turns up to the chat they were done for, by price where every model has one. */
function rollUpWork() {
  interface Member {
    readonly amount: Parameters<typeof addAmount>[0];
    readonly title: string;
    readonly models: Map<string, Parameters<typeof addAmount>[0]>;
    lastAt: string;
  }
  interface Group {
    readonly title: string;
    readonly away: boolean;
    readonly members: Map<string, Member>;
  }
  const total = { ...NOTHING };
  const groups = new Map<string, Group>();
  return {
    add(turn: ContributorTurn, amount: WorkAmount, at: string) {
      addAmount(total, amount);
      if (turn.deleted || isHelperThreadId(turn.threadId)) return;
      const away = Boolean(turn.awayParentId);
      const chatId = turn.awayParentId || turn.rootId || turn.threadId;
      const group = groups.get(chatId) ?? {
        title: away ? "" : turn.rootTitle || turn.title || "Chat",
        away,
        members: new Map<string, Member>(),
      };
      const member = group.members.get(turn.threadId) ?? {
        amount: { ...NOTHING },
        title: turn.title || "Chat",
        models: new Map(),
        lastAt: at,
      };
      addAmount(member.amount, amount);
      if (at > member.lastAt) member.lastAt = at;
      if (turn.model) {
        const model = member.models.get(turn.model) ?? { ...NOTHING };
        addAmount(model, amount);
        member.models.set(turn.model, model);
      }
      group.members.set(turn.threadId, member);
      groups.set(chatId, group);
    },
    result(): Work {
      // Prices and token weights are different scales, so one of them ranks everything.
      const weigh = (amount: WorkAmount) =>
        total.costUsd === undefined ? usagePlanWeight(amount) : (amount.costUsd ?? 0);
      const heaviest = <A extends WorkAmount>(list: readonly A[]) =>
        [...list].sort((a, b) => weigh(b) - weigh(a));
      const items = [...groups].map(([chatId, group]) => {
        const amount = { ...NOTHING };
        const models = new Map<string, Parameters<typeof addAmount>[0]>();
        let lastAt = "";
        for (const member of group.members.values()) {
          addAmount(amount, member.amount);
          if (member.lastAt > lastAt) lastAt = member.lastAt;
          for (const [model, used] of member.models) {
            const sum = models.get(model) ?? { ...NOTHING };
            addAmount(sum, used);
            models.set(model, sum);
          }
        }
        const subagents = [...group.members].filter(([threadId]) => threadId !== chatId);
        return {
          threadId: ThreadId.make(chatId),
          title: group.title,
          ...(group.away ? { away: true as const } : {}),
          ...amount,
          lastAt,
          models: heaviest([...models].map(([model, used]) => ({ model, ...used }))),
          subagentCount: subagents.length,
          subagents: heaviest(
            subagents.map(([threadId, member]) => ({
              threadId: ThreadId.make(threadId),
              title: member.title,
              ...member.amount,
              lastAt: member.lastAt,
              models: heaviest([...member.models].map(([model, used]) => ({ model, ...used }))).map(
                ({ model }) => model,
              ),
            })),
          ).slice(0, MAX_WORK_SUBAGENTS),
        };
      });
      return { total, count: items.length, items: heaviest(items).slice(0, MAX_WORK_ITEMS) };
    },
  };
}

export function aggregateContributors(
  turns: readonly ContributorTurn[],
  { samples, recent, recentFrom }: Activity,
  since: string,
  readAt: string,
  /** List price of a turn's own count, or undefined when its model has none. */
  priceOf: (turn: ContributorTurn, mix: PricedMix) => number | undefined = () => undefined,
): UsageContributors {
  type Chat = UsageContributors["chats"][number] & Mix;
  const byThread = new Map<string, Chat>();
  const work = rollUpWork();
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
      sample && sample.tokens > 0 && (split || !turn.end || sample.tokens >= turn.tokens)
        ? sample
        : undefined;
    const tokens = saved?.tokens ?? (turn.end && !split ? turn.tokens : 0);
    if (
      turn.end &&
      (split || !turn.complete || leavesOutSubagents(turn)) &&
      !saved &&
      !turn.subagentsOnly
    )
      incompleteTurns++;
    if (tokens <= 0) continue;
    if (saved) last = Math.max(last, saved.last);
    const cached = saved?.cached ?? turn.cached;
    const output = saved?.output ?? turn.output;
    volume += tokens;
    cachedTokens += cached;
    outputTokens += output;
    if (turn.subagent) subagentTokens += tokens;
    const at = turn.end ?? readAt;
    const mix = { tokens, cachedTokens: cached, outputTokens: output };
    const cacheWriteTokens = turn.cacheWrite ?? 0;
    // A turn's own count has no lifetimes: Claude Code on a plan writes hour-long entries.
    const hourCacheWriteTokens = turn.driver === "claudeAgent" ? cacheWriteTokens : 0;
    const costUsd = saved
      ? saved.costUsd
      : priceOf(turn, { ...mix, cacheWriteTokens, hourCacheWriteTokens });
    work.add(turn, { ...mix, costUsd }, at);
    if (turn.deleted || isHelperThreadId(turn.threadId)) continue;
    const previous = byThread.get(turn.threadId);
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
    work: work.result(),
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
