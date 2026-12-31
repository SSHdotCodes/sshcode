// @effect-diagnostics globalDate:off -- Pure aggregation formats supplied instants in the viewer's zone.
import type { ProviderInstanceId, ThreadId, ThreadUsage } from "@t3tools/contracts";
import { EMPTY_TOTALS, totalTokens, type UsageRecord } from "@t3tools/provider-core/server/usage";
import * as Effect from "effect/Effect";
import { makeDayFormatter } from "./usageAggregation.ts";
import { priceUsage, type RateTable } from "./usagePricing.ts";
import { claudeSidechain, type UsageSessionDetail } from "./usageSessionDetails.ts";

export interface UsageThreadBinding {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly instanceId: ProviderInstanceId;
  readonly sessionId: string;
  readonly parentThreadId: ThreadId | null;
}
export interface ThreadUsageSource {
  readonly instanceId?: string | undefined;
  readonly instanceIds?: readonly string[] | undefined;
  readonly accountFor?: (
    record: Pick<UsageRecord, "sessionId" | "timestampMs">,
  ) => string | undefined;
  readonly files:
    | readonly {
        readonly path: string;
        readonly records: readonly UsageRecord[];
        readonly details?: readonly UsageSessionDetail[];
      }[]
    | null;
}

export interface AggregateThreadUsageInput {
  readonly threadId: ThreadId;
  readonly now: number;
  readonly timeZone: string;
  readonly weeklyStartMs: number | null;
  readonly weeklyEndMs: number | null;
  readonly accountInstanceIds: readonly string[];
  readonly bindings: readonly UsageThreadBinding[];
  readonly appSubagentRuns?: readonly {
    readonly id: string;
    readonly threadId: ThreadId;
    readonly model: string;
  }[];
  readonly sources: readonly ThreadUsageSource[];
  readonly rates: RateTable;
  readonly priceOverrides?: RateTable;
  readonly modelAliases?: ReadonlyMap<string, string>;
}

const YIELD_EVERY_RECORDS = 1_000;

interface FileRecordMeta {
  readonly minTimestampMs: number;
  readonly maxTimestampMs: number;
  readonly sessionIds: ReadonlySet<string>;
}

const fileRecordMetaCache = new WeakMap<readonly UsageRecord[], FileRecordMeta>();

function getFileRecordMeta(records: readonly UsageRecord[]): FileRecordMeta {
  const cached = fileRecordMetaCache.get(records);
  if (cached !== undefined) return cached;
  let minTimestampMs = Number.POSITIVE_INFINITY;
  let maxTimestampMs = Number.NEGATIVE_INFINITY;
  const sessionIds = new Set<string>();
  for (const record of records) {
    if (record.timestampMs < minTimestampMs) minTimestampMs = record.timestampMs;
    if (record.timestampMs > maxTimestampMs) maxTimestampMs = record.timestampMs;
    sessionIds.add(record.sessionId);
  }
  const meta: FileRecordMeta = { minTimestampMs, maxTimestampMs, sessionIds };
  fileRecordMetaCache.set(records, meta);
  return meta;
}

interface IndexedFile {
  readonly index: number;
  readonly path: string;
  readonly records: readonly UsageRecord[];
  readonly details: readonly UsageSessionDetail[] | undefined;
  readonly source: ThreadUsageSource;
  readonly sidechain: ReturnType<typeof claudeSidechain>;
  readonly meta: FileRecordMeta;
}

interface WeeklyAccountCacheEntry {
  readonly rates: RateTable;
  readonly priceOverrides: RateTable | undefined;
  readonly modelAliases: ReadonlyMap<string, string> | undefined;
  readonly weeklyTotal: number;
  readonly costBySessionKey: ReadonlyMap<string, number>;
}

interface CorpusIndex {
  readonly files: readonly IndexedFile[];
  readonly filesBySession: ReadonlyMap<string, readonly IndexedFile[]>;
  readonly childSessionsByParent: ReadonlyMap<string, ReadonlySet<string>>;
  readonly parentsByChild: ReadonlyMap<string, ReadonlySet<string>>;
  readonly filesWithCompactions: readonly IndexedFile[];
  readonly filesWithSubagents: readonly IndexedFile[];
  readonly maxTimestampMs: number;
  readonly weeklyCache: Map<string, WeeklyAccountCacheEntry>;
}

const corpusIndexCache = new WeakMap<readonly ThreadUsageSource[], CorpusIndex>();

function getCorpusIndex(sources: readonly ThreadUsageSource[]): CorpusIndex {
  const cached = corpusIndexCache.get(sources);
  if (cached !== undefined) return cached;
  const files: IndexedFile[] = [];
  const filesBySession = new Map<string, IndexedFile[]>();
  const childSessionsByParent = new Map<string, Set<string>>();
  const parentsByChild = new Map<string, Set<string>>();
  const filesWithCompactions: IndexedFile[] = [];
  const filesWithSubagents: IndexedFile[] = [];
  let maxTimestampMs = Number.NEGATIVE_INFINITY;

  const addFileSession = (sessionId: string, file: IndexedFile) => {
    let list = filesBySession.get(sessionId);
    if (list === undefined) {
      list = [];
      filesBySession.set(sessionId, list);
    }
    if (list[list.length - 1] !== file) list.push(file);
  };
  const addLineage = (sessionId: string, parentSessionId: string) => {
    let children = childSessionsByParent.get(parentSessionId);
    if (children === undefined) {
      children = new Set();
      childSessionsByParent.set(parentSessionId, children);
    }
    children.add(sessionId);
    let parents = parentsByChild.get(sessionId);
    if (parents === undefined) {
      parents = new Set();
      parentsByChild.set(sessionId, parents);
    }
    parents.add(parentSessionId);
  };

  for (const source of sources) {
    for (const file of source.files ?? []) {
      const sidechain = claudeSidechain(file.path, file.records);
      const meta = getFileRecordMeta(file.records);
      if (meta.maxTimestampMs > maxTimestampMs) maxTimestampMs = meta.maxTimestampMs;
      const indexed: IndexedFile = {
        index: files.length,
        path: file.path,
        records: file.records,
        details: file.details,
        source,
        sidechain,
        meta,
      };
      files.push(indexed);
      if (sidechain !== null) {
        addFileSession(sidechain.sessionId, indexed);
        addLineage(sidechain.sessionId, sidechain.parentSessionId);
      } else {
        for (const sessionId of meta.sessionIds) addFileSession(sessionId, indexed);
      }
      let hasCompaction = false;
      let hasSubagent = sidechain !== null;
      for (const detail of file.details ?? []) {
        if (detail.kind === "compaction") hasCompaction = true;
        else if (detail.kind === "subagent") {
          hasSubagent = true;
          addLineage(detail.sessionId, detail.parentSessionId);
        }
      }
      if (hasCompaction) filesWithCompactions.push(indexed);
      if (hasSubagent) filesWithSubagents.push(indexed);
    }
  }

  const index: CorpusIndex = {
    files,
    filesBySession,
    childSessionsByParent,
    parentsByChild,
    filesWithCompactions,
    filesWithSubagents,
    maxTimestampMs,
    weeklyCache: new Map(),
  };
  corpusIndexCache.set(sources, index);
  return index;
}

const instanceFor = (source: ThreadUsageSource, sessionId: string, timestampMs: number) =>
  source.accountFor?.({ sessionId, timestampMs }) ?? source.instanceId ?? "";

function sourceMatchesAccount(
  source: ThreadUsageSource,
  accountInstances: ReadonlySet<string>,
): boolean {
  if (source.instanceIds !== undefined) {
    return source.instanceIds.some((id) => accountInstances.has(id));
  }
  return accountInstances.has(source.instanceId ?? "");
}

/**
 * Returns every sessionId (plus its native parent sessionIds) with usage in the
 * weekly window for `accountInstanceIds`, so callers can resolve only those bindings.
 */
export function collectWeeklyAccountSessions(input: {
  readonly sources: readonly ThreadUsageSource[];
  readonly accountInstanceIds: readonly string[];
  readonly weeklyStartMs: number | null;
  readonly weeklyEndMs: number | null;
  readonly now: number;
}): readonly string[] {
  if (input.weeklyStartMs === null || input.weeklyEndMs === null) return [];
  const corpus = getCorpusIndex(input.sources);
  const accountInstances = new Set(input.accountInstanceIds);
  const sessions = new Set<string>();
  for (const file of corpus.files) {
    if (file.records.length === 0) continue;
    if (!sourceMatchesAccount(file.source, accountInstances)) continue;
    if (file.meta.maxTimestampMs < input.weeklyStartMs) continue;
    if (file.meta.minTimestampMs >= input.weeklyEndMs) continue;
    for (const raw of file.records) {
      if (
        raw.timestampMs > input.now ||
        raw.timestampMs < input.weeklyStartMs ||
        raw.timestampMs >= input.weeklyEndMs
      ) {
        continue;
      }
      const session = file.sidechain?.sessionId ?? raw.sessionId;
      if (accountInstances.has(instanceFor(file.source, session, raw.timestampMs))) {
        sessions.add(session);
      }
    }
  }
  // Walk native parent session links so child sessions resolve their bound parent chat.
  const queue = [...sessions];
  for (let i = 0; i < queue.length; i += 1) {
    const parents = corpus.parentsByChild.get(queue[i]!);
    if (parents === undefined) continue;
    for (const parent of parents) {
      if (!sessions.has(parent)) {
        sessions.add(parent);
        queue.push(parent);
      }
    }
  }
  return [...sessions];
}

/** A record under the model the user mapped its model to. */
export function aliasRecord(
  raw: UsageRecord,
  modelAliases: ReadonlyMap<string, string> | undefined,
): UsageRecord {
  const alias = modelAliases?.get(raw.model);
  if (alias === undefined) return raw;
  const { rateModel: _rateModel, ...aliased } = raw;
  return { ...aliased, model: alias };
}

function makeKeyInterner() {
  const sessionKeys = new Map<string | null, Map<string, string>>();
  return (instance: string | null, session: string) => {
    let sessions = sessionKeys.get(instance);
    if (!sessions) sessionKeys.set(instance, (sessions = new Map()));
    let identity = sessions.get(session);
    if (!identity) sessions.set(session, (identity = JSON.stringify([instance, session])));
    return identity;
  };
}

function buildLineageContext(input: AggregateThreadUsageInput, corpus: CorpusIndex) {
  const key = makeKeyInterner();
  const owners = new Map<string, UsageThreadBinding>();
  const accountInstances = new Set(input.accountInstanceIds);
  const chats = new Map(input.bindings.map((binding) => [binding.threadId, binding]));
  // The same native session may be bound more than once after resume. Attribute to
  // the first owner, never bill the same session independently to several chats.
  for (const binding of input.bindings)
    if (!owners.has(key(binding.instanceId, binding.sessionId)))
      owners.set(key(binding.instanceId, binding.sessionId), binding);
  // A canonical transcript directory can serve several logins for the same account.
  for (const binding of input.bindings) {
    if (!accountInstances.has(binding.instanceId)) continue;
    for (const instance of input.accountInstanceIds) {
      const sessionKey = key(instance, binding.sessionId);
      if (!owners.has(sessionKey)) owners.set(sessionKey, binding);
    }
  }
  const parents = new Map<string, string>();
  const reportedChildren = new Set<string>();
  for (const file of corpus.filesWithSubagents) {
    const instances = file.source.instanceIds ?? [file.source.instanceId ?? ""];
    const addParent = (sessionId: string, parentSessionId: string) => {
      for (const instance of instances)
        parents.set(key(instance, sessionId), key(instance, parentSessionId));
      reportedChildren.add(key(instanceFor(file.source, sessionId, input.now), sessionId));
    };
    for (const detail of file.details ?? []) {
      if (detail.kind === "subagent") addParent(detail.sessionId, detail.parentSessionId);
    }
    if (file.sidechain) addParent(file.sidechain.sessionId, file.sidechain.parentSessionId);
  }
  const ownerCache = new Map<
    string,
    { owner: UsageThreadBinding; nativeSubagent: boolean } | null
  >();
  const ownerOf = (sessionKey: string) => {
    if (ownerCache.has(sessionKey)) return ownerCache.get(sessionKey)!;
    const visited = new Set<string>();
    let current = sessionKey;
    while (!visited.has(current)) {
      visited.add(current);
      const owner = owners.get(current);
      if (owner) {
        const result = { owner, nativeSubagent: current !== sessionKey };
        ownerCache.set(sessionKey, result);
        return result;
      }
      const parent = parents.get(current);
      if (!parent) break;
      current = parent;
    }
    ownerCache.set(sessionKey, null);
    return null;
  };
  const ancestryCache = new Map<ThreadId, Set<ThreadId>>();
  const noAncestors = new Set<ThreadId>();
  const ancestors = (binding: UsageThreadBinding) => {
    const cached = ancestryCache.get(binding.threadId);
    if (cached) return cached;
    const ids = new Set<ThreadId>([binding.threadId]);
    let current = binding;
    while (current.parentThreadId && !ids.has(current.parentThreadId)) {
      ids.add(current.parentThreadId);
      const parent = chats.get(current.parentThreadId);
      if (!parent) break;
      current = parent;
    }
    ancestryCache.set(binding.threadId, ids);
    return ids;
  };
  return { key, accountInstances, chats, reportedChildren, ownerOf, ancestors, noAncestors };
}

/** Collects files that can contribute to `threadId` (own sessions + app/native subagents). */
function collectChatFiles(
  input: AggregateThreadUsageInput,
  corpus: CorpusIndex,
  ancestors: (binding: UsageThreadBinding) => Set<ThreadId>,
): readonly IndexedFile[] {
  const chatSessions = new Set<string>();
  for (const binding of input.bindings) {
    if (ancestors(binding).has(input.threadId)) {
      chatSessions.add(binding.sessionId);
    }
  }
  const queue = [...chatSessions];
  for (let i = 0; i < queue.length; i += 1) {
    const children = corpus.childSessionsByParent.get(queue[i]!);
    if (children === undefined) continue;
    for (const child of children) {
      if (!chatSessions.has(child)) {
        chatSessions.add(child);
        queue.push(child);
      }
    }
  }
  if (chatSessions.size === 0) return [];
  const selected = new Map<number, IndexedFile>();
  for (const session of chatSessions) {
    for (const file of corpus.filesBySession.get(session) ?? []) {
      selected.set(file.index, file);
    }
  }
  return [...selected.values()].sort((a, b) => a.index - b.index);
}

/** Collects files needed for the weekly account total, preserving cross-file dedupe order. */
function collectWeeklyFiles(
  input: AggregateThreadUsageInput,
  corpus: CorpusIndex,
  accountInstances: ReadonlySet<string>,
): readonly IndexedFile[] {
  if (input.weeklyStartMs === null || input.weeklyEndMs === null) return [];
  const selected = new Map<number, IndexedFile>();
  const sessionsNeedingHistory = new Set<string>();
  for (const file of corpus.files) {
    if (file.records.length === 0) continue;
    if (!sourceMatchesAccount(file.source, accountInstances)) continue;
    if (file.meta.maxTimestampMs < input.weeklyStartMs) continue;
    if (file.meta.minTimestampMs >= input.weeklyEndMs) continue;
    selected.set(file.index, file);
    if (file.sidechain !== null) {
      if ((corpus.filesBySession.get(file.sidechain.sessionId)?.length ?? 0) > 1) {
        sessionsNeedingHistory.add(file.sidechain.sessionId);
      }
    } else {
      for (const sessionId of file.meta.sessionIds) {
        if ((corpus.filesBySession.get(sessionId)?.length ?? 0) > 1) {
          sessionsNeedingHistory.add(sessionId);
        }
      }
    }
  }
  // Include earlier files of multi-file sessions so cross-file dedupe matches full-scan order.
  for (const sessionId of sessionsNeedingHistory) {
    for (const file of corpus.filesBySession.get(sessionId) ?? []) {
      if (sourceMatchesAccount(file.source, accountInstances)) {
        selected.set(file.index, file);
      }
    }
  }
  return [...selected.values()].sort((a, b) => a.index - b.index);
}

function finalizeThreadUsage(
  input: AggregateThreadUsageInput,
  corpus: CorpusIndex,
  ctx: ReturnType<typeof buildLineageContext>,
  state: {
    readonly allTime: { tokens: typeof EMPTY_TOTALS; costUsd: number; unpricedTokens: number };
    readonly today: { tokens: typeof EMPTY_TOTALS; costUsd: number; unpricedTokens: number };
    readonly subagentRuns: Set<string>;
    readonly models: Map<string, { runs: Set<string>; tokens: number }>;
    readonly perSubagent: ReadonlyMap<ThreadId, { costUsd: number; unpricedTokens: number }>;
    readonly appRunThreads: Set<ThreadId>;
    readonly recordedSessions: Set<string>;
    readonly weekly: Map<ThreadId, number>;
    readonly weeklyTotal: number;
    readonly ownWeekly: number;
  },
): ThreadUsage {
  const { key, chats, reportedChildren, ownerOf, ancestors } = ctx;
  const compactEvents = new Map<string, Extract<UsageSessionDetail, { kind: "compaction" }>>();
  for (const file of corpus.filesWithCompactions) {
    for (const detail of file.details ?? []) {
      if (detail.kind !== "compaction" || detail.timestampMs > input.now) continue;
      const session = file.sidechain?.sessionId ?? detail.sessionId;
      const instance = instanceFor(file.source, session, detail.timestampMs);
      const owned = ownerOf(key(instance, session));
      if (!owned || owned.owner.threadId !== input.threadId || owned.nativeSubagent) continue;
      const identity = key(instance, `${detail.sessionId}:${detail.timestampMs}`);
      const previous = compactEvents.get(identity);
      if (previous?.origin !== "boundary" || detail.origin === "boundary")
        compactEvents.set(identity, detail);
    }
  }
  for (const sessionKey of reportedChildren) {
    if (state.recordedSessions.has(sessionKey)) continue;
    const owned = ownerOf(sessionKey);
    if (
      !owned ||
      !ancestors(owned.owner).has(input.threadId) ||
      (!owned.nativeSubagent && owned.owner.threadId === input.threadId)
    )
      continue;
    if (!owned.nativeSubagent && state.appRunThreads.has(owned.owner.threadId)) continue;
    const model = state.models.get("Unknown model") ?? { runs: new Set<string>(), tokens: 0 };
    model.runs.add(sessionKey);
    state.models.set("Unknown model", model);
    state.subagentRuns.add(sessionKey);
  }
  // Codex can persist both the replacement history and its completion notification.
  // Match that pair before counting; a notification-only rollout still contributes.
  const boundaries = [...compactEvents.values()].filter((detail) => detail.origin === "boundary");
  for (const [identity, detail] of compactEvents) {
    if (
      detail.origin === "notification" &&
      boundaries.some(
        (boundary) =>
          boundary.sessionId === detail.sessionId &&
          Math.abs(boundary.timestampMs - detail.timestampMs) < 1000,
      )
    )
      compactEvents.delete(identity);
  }
  let last: ThreadUsage["compactions"]["last"] = null;
  let summarizedTokens = 0;
  let unknownSizes = 0;
  for (const detail of compactEvents.values()) {
    summarizedTokens += detail.beforeTokens ?? 0;
    if (detail.beforeTokens === null) unknownSizes++;
    if (last === null || detail.timestampMs > Date.parse(last.at))
      last = {
        beforeTokens: detail.beforeTokens,
        afterTokens: detail.afterTokens,
        at: new Date(detail.timestampMs).toISOString(),
      };
  }
  const selectedChat = chats.get(input.threadId);
  const selectedAncestors = selectedChat ? ancestors(selectedChat) : new Set<ThreadId>();
  const ranked = [...state.weekly].sort((a, b) => b[1] - a[1]);
  const selected = ranked.slice(0, 5);
  // Keep this chat visible even when it falls outside the top five.
  const own = ranked.find(([id]) => id === input.threadId);
  if (own && !selected.some(([id]) => id === input.threadId)) selected.push(own);
  const share = (cost: number) => (100 * cost) / state.weeklyTotal;
  return {
    readAt: new Date(input.now).toISOString(),
    allTime: state.allTime,
    today: state.today,
    compactions: {
      count: compactEvents.size,
      summarizedTokens,
      unknownSizes,
      last,
    },
    subagentRuns: state.subagentRuns.size,
    subagents: [...state.models]
      .map(([model, value]) => ({ model, runs: value.runs.size, tokens: value.tokens }))
      .sort((a, b) => b.tokens - a.tokens),
    perSubagent: [...state.perSubagent].map(([threadId, { costUsd, unpricedTokens }]) => ({
      threadId,
      costUsd,
      unpricedTokens,
    })),
    weeklyShare:
      state.weeklyTotal > 0 && input.weeklyStartMs !== null && input.weeklyEndMs !== null
        ? {
            percent: share(state.ownWeekly),
            startsAt: new Date(input.weeklyStartMs).toISOString(),
            endsAt: new Date(input.weeklyEndMs).toISOString(),
            chats: selected.map(([threadId, cost]) => ({
              threadId,
              title: `${chats.get(threadId)?.title ?? "Chat"}${threadId !== input.threadId && selectedAncestors.has(threadId) ? " (other work)" : ""}`,
              percent: share(cost),
            })),
            othersPercent: Math.max(
              0,
              100 - selected.reduce((sum, [, cost]) => sum + share(cost), 0),
            ),
          }
        : null,
    notes: [],
  };
}

/**
 * Attributes each billed event once; native and app-owned subagents roll into their ancestors.
 * The account's weekly breakdown is kept per corpus and window, so another chat reads only its own
 * transcripts. Yields, because a long chat holds hundreds of thousands of records.
 */
export const aggregateThreadUsage = Effect.fn("Usage.aggregateThreadUsage")(function* (
  input: AggregateThreadUsageInput,
) {
  const corpus = getCorpusIndex(input.sources);
  const ctx = buildLineageContext(input, corpus);
  const { key, accountInstances, chats, reportedChildren, ownerOf, ancestors, noAncestors } = ctx;
  const empty = () => ({ tokens: { ...EMPTY_TOTALS }, costUsd: 0, unpricedTokens: 0 });
  const allTime = empty();
  const today = empty();
  const toDay = makeDayFormatter(input.timeZone);
  const todayKey = toDay(input.now);
  const subagentRuns = new Set<string>();
  const models = new Map<string, { runs: Set<string>; tokens: number }>();
  const appRunThreads = new Set<ThreadId>();
  for (const run of input.appSubagentRuns ?? []) {
    const chat = chats.get(run.threadId);
    if (!chat || run.threadId === input.threadId || !ancestors(chat).has(input.threadId)) continue;
    const id = `run:${run.id}`;
    const name = input.modelAliases?.get(run.model) ?? run.model;
    const model = models.get(name) ?? { runs: new Set<string>(), tokens: 0 };
    model.runs.add(id);
    models.set(name, model);
    subagentRuns.add(id);
    appRunThreads.add(run.threadId);
  }
  const recordedSessions = new Set<string>();
  // By the subagent of this chat that the usage comes under, however deep.
  const perSubagent = new Map<ThreadId, ReturnType<typeof empty>>();
  const amountUnder = new Map<ThreadId, ReturnType<typeof empty>>();
  const subagentAmount = (owner: UsageThreadBinding) => {
    const known = amountUnder.get(owner.threadId);
    if (known) return known;
    let subagent = owner.threadId;
    for (const id of ancestors(owner)) {
      if (id === input.threadId) break;
      subagent = id;
    }
    const amount = perSubagent.get(subagent) ?? empty();
    perSubagent.set(subagent, amount);
    amountUnder.set(owner.threadId, amount);
    return amount;
  };
  const add = (
    amount: ReturnType<typeof empty>,
    record: UsageRecord,
    cost: number,
    unpriced: boolean,
  ) => {
    amount.tokens.uncachedInputTokens += record.totals.uncachedInputTokens;
    amount.tokens.cachedInputTokens += record.totals.cachedInputTokens;
    amount.tokens.cacheCreationTokens += record.totals.cacheCreationTokens;
    amount.tokens.outputTokens += record.totals.outputTokens;
    amount.tokens.reasoningTokens += record.totals.reasoningTokens;
    amount.costUsd += cost;
    if (unpriced) amount.unpricedTokens += totalTokens(record.totals);
  };

  let processedSinceYield = 0;

  // 1) This chat + its subagents (only the files belonging to this chat's sessions).
  const chatFiles = collectChatFiles(input, corpus, ancestors);
  const chatSeen = new Map<UsageRecord["provider"], Map<string, Set<string>>>();
  for (const file of chatFiles) {
    for (const raw of file.records) {
      processedSinceYield += 1;
      if (processedSinceYield >= YIELD_EVERY_RECORDS) {
        processedSinceYield = 0;
        yield* Effect.yieldNow;
      }
      const session = file.sidechain?.sessionId ?? raw.sessionId;
      const instance = instanceFor(file.source, session, raw.timestampMs);
      const sessionKey = key(instance, session);
      if (reportedChildren.has(sessionKey)) recordedSessions.add(sessionKey);
      if (raw.timestampMs > input.now) continue;
      const owned = ownerOf(sessionKey);
      const chain = owned ? ancestors(owned.owner) : noAncestors;
      if (!chain.has(input.threadId)) continue;
      if (raw.dedupeKey !== null) {
        const inAccount = accountInstances.has(instance);
        let sessions = chatSeen.get(raw.provider);
        if (!sessions) chatSeen.set(raw.provider, (sessions = new Map()));
        // Claude copies message records forward across resumed and forked sessions
        // with the same message/request dedupeKey.
        const scope = raw.provider === "claude" ? "" : session;
        const identity = inAccount ? key(null, scope) : key(instance, scope);
        let events = sessions.get(identity);
        if (!events) sessions.set(identity, (events = new Set()));
        if (events.has(raw.dedupeKey)) continue;
        events.add(raw.dedupeKey);
      }
      const record = aliasRecord(raw, input.modelAliases);
      const priced = priceUsage(input.rates, record, input.priceOverrides);
      add(allTime, record, priced.costUsd, priced.costSource === "unpriced");
      if (toDay(record.timestampMs) === todayKey)
        add(today, record, priced.costUsd, priced.costSource === "unpriced");
      if (owned && owned.owner.threadId !== input.threadId)
        add(subagentAmount(owned.owner), record, priced.costUsd, priced.costSource === "unpriced");
      if (owned && (owned.nativeSubagent || owned.owner.threadId !== input.threadId)) {
        const countSession = owned.nativeSubagent || !appRunThreads.has(owned.owner.threadId);
        if (countSession) subagentRuns.add(sessionKey);
        const model = models.get(record.model) ?? { runs: new Set<string>(), tokens: 0 };
        if (countSession) model.runs.add(sessionKey);
        model.tokens += totalTokens(record.totals);
        models.set(record.model, model);
      }
    }
  }

  // 2) Account weekly share, cached per (corpus, account, weekly window, pricing).
  const weekly = new Map<ThreadId, number>();
  let weeklyTotal = 0;
  let ownWeekly = 0;
  if (input.weeklyStartMs !== null && input.weeklyEndMs !== null) {
    const canCacheWeekly = corpus.maxTimestampMs <= input.now;
    const weeklyCacheKey = `${[...accountInstances].sort().join("\0")}:${input.weeklyStartMs}:${input.weeklyEndMs}`;
    let cachedWeekly = canCacheWeekly ? corpus.weeklyCache.get(weeklyCacheKey) : undefined;
    if (
      cachedWeekly === undefined ||
      cachedWeekly.rates !== input.rates ||
      cachedWeekly.priceOverrides !== input.priceOverrides ||
      cachedWeekly.modelAliases !== input.modelAliases
    ) {
      const weeklyFiles = collectWeeklyFiles(input, corpus, accountInstances);
      const weeklySeen = new Map<UsageRecord["provider"], Map<string, Set<string>>>();
      const costBySessionKey = new Map<string, number>();
      let computedTotal = 0;
      for (const file of weeklyFiles) {
        for (const raw of file.records) {
          processedSinceYield += 1;
          if (processedSinceYield >= YIELD_EVERY_RECORDS) {
            processedSinceYield = 0;
            yield* Effect.yieldNow;
          }
          if (raw.timestampMs > input.now) continue;
          const session = file.sidechain?.sessionId ?? raw.sessionId;
          const instance = instanceFor(file.source, session, raw.timestampMs);
          if (!accountInstances.has(instance)) continue;
          const inWeekly =
            raw.timestampMs >= input.weeklyStartMs && raw.timestampMs < input.weeklyEndMs;
          if (raw.dedupeKey !== null) {
            if (
              !inWeekly &&
              raw.provider !== "claude" &&
              (corpus.filesBySession.get(session)?.length ?? 0) <= 1
            )
              continue;
            let sessions = weeklySeen.get(raw.provider);
            if (!sessions) weeklySeen.set(raw.provider, (sessions = new Map()));
            const identity = key(null, raw.provider === "claude" ? "" : session);
            let events = sessions.get(identity);
            if (!events) sessions.set(identity, (events = new Set()));
            if (events.has(raw.dedupeKey)) continue;
            events.add(raw.dedupeKey);
          }
          if (!inWeekly) continue;
          const record = aliasRecord(raw, input.modelAliases);
          const priced = priceUsage(input.rates, record, input.priceOverrides);
          if (priced.costUsd <= 0) continue;
          computedTotal += priced.costUsd;
          const sessionKey = key(instance, session);
          costBySessionKey.set(
            sessionKey,
            (costBySessionKey.get(sessionKey) ?? 0) + priced.costUsd,
          );
        }
      }
      cachedWeekly = {
        rates: input.rates,
        priceOverrides: input.priceOverrides,
        modelAliases: input.modelAliases,
        weeklyTotal: computedTotal,
        costBySessionKey,
      };
      if (canCacheWeekly) {
        if (corpus.weeklyCache.size >= 16) corpus.weeklyCache.clear();
        corpus.weeklyCache.set(weeklyCacheKey, cachedWeekly);
      }
    }
    weeklyTotal = cachedWeekly.weeklyTotal;
    for (const [sessionKey, cost] of cachedWeekly.costBySessionKey) {
      const owned = ownerOf(sessionKey);
      const chain = owned ? ancestors(owned.owner) : noAncestors;
      const belongsToChat = chain.has(input.threadId);
      if (belongsToChat) ownWeekly += cost;
      if (owned) {
        const root = belongsToChat ? input.threadId : [...chain].at(-1)!;
        weekly.set(root, (weekly.get(root) ?? 0) + cost);
      }
    }
  }

  return finalizeThreadUsage(input, corpus, ctx, {
    allTime,
    today,
    subagentRuns,
    models,
    perSubagent,
    appRunThreads,
    recordedSessions,
    weekly,
    weeklyTotal,
    ownWeekly,
  });
});
