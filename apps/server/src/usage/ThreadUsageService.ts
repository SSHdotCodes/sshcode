import { UsageReadError, type ThreadUsageInput, type ThreadUsage } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as UsageLimitSources from "./UsageLimitSources.ts";
import {
  collectProviderUsageLimits,
  currentAccountWeek,
  weeklyWindowStart,
} from "@t3tools/shared/usageLimits";
import * as UsageService from "./UsageService.ts";
import { makeDayFormatter } from "./usageAggregation.ts";
import { aggregateThreadUsage, collectWeeklyAccountSessions } from "./threadUsageAggregation.ts";

export class ThreadUsageService extends Context.Service<
  ThreadUsageService,
  {
    readonly read: (input: ThreadUsageInput) => Effect.Effect<ThreadUsage, UsageReadError>;
  }
>()("t3/usage/ThreadUsageService") {}

const isUsageReadError = Schema.is(UsageReadError);

/** One read answers both kinds of request; the rows go only to who asked for them. */
interface ReadUsage {
  readonly chat: ThreadUsage;
  readonly perSubagent: ThreadUsage["perSubagent"];
}

const make = Effect.gen(function* () {
  const usage = yield* UsageService.UsageService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const limitSources = yield* UsageLimitSources.UsageLimitSources;
  const cacheKey = (input: ThreadUsageInput) => JSON.stringify([input.threadId, input.timeZone]);
  const THREAD_USAGE_CACHE_TTL_MS = 60_000;
  const THREAD_USAGE_CACHE_MAX = 128;
  const scope = yield* Effect.scope;
  const version = Object.hasOwn(usage, "threadUsageCacheVersion")
    ? (usage.threadUsageCacheVersion ?? Effect.succeed(0))
    : Effect.succeed(0);
  const inFlight = new Map<string, Fiber.Fiber<ReadUsage, UsageReadError>>();
  const cache = new Map<string, { readonly version: number; readonly value: ReadUsage }>();
  const remember = (key: string, version: number, value: ReadUsage) => {
    cache.delete(key);
    cache.set(key, { version, value });
    while (cache.size > THREAD_USAGE_CACHE_MAX) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  };
  const compute = (input: ThreadUsageInput, key: string) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const { thread } = yield* projections
        .getThreadRecords(input.threadId, [])
        .pipe(NodeSqliteClient.readOnly);
      const providers = yield* registry.getProviders;
      const provider = providers.find((p) => p.instanceId === thread.providerInstanceId);
      const sameAccount = providers
        .filter(
          (p) =>
            p.instanceId === thread.providerInstanceId ||
            (provider &&
              p.driver === provider.driver &&
              p.auth.workspaceId === provider.auth.workspaceId &&
              ((provider.auth.email &&
                p.auth.email?.trim().toLowerCase() === provider.auth.email.trim().toLowerCase()) ||
                (provider.usageLimits?.credentialFingerprint &&
                  p.usageLimits?.credentialFingerprint ===
                    provider.usageLimits.credentialFingerprint))),
        )
        .map((p) => p.instanceId);
      const sources = yield* limitSources.current;
      const report = collectProviderUsageLimits(thread.providerInstanceId, providers, sources, now);
      const limits =
        report?.accounts.find((account) => account.instanceId === thread.providerInstanceId)
          ?.limits ?? provider?.usageLimits;
      // The week the Limits page counts, so a counter that restarted early leaves out earlier
      // work here too. A plan that only has a week per model family shares out the first.
      const week = currentAccountWeek(limits?.windows ?? [], now);
      const family = limits?.windows.find(
        (w) => w.kind === "weekly" && w.resetsAt && Date.parse(w.resetsAt) > now,
      );
      const weeklyEndMs = week?.end ?? (family?.resetsAt ? Date.parse(family.resetsAt) : null);
      const weeklyStartMs = week?.start ?? (family ? (weeklyWindowStart(family) ?? null) : null);
      // Resolve only this chat's lineage family first; weekly account bindings
      // are looked up by exact active session id after reading the corpus.
      const [{ familyMapping, appRuns, elsewhere, descendantSet }, observed] = yield* Effect.all(
        [
          projections.getUsageBindings(input.threadId, []).pipe(
            Effect.flatMap((familyMapping) => {
              const parents = new Map(
                familyMapping.bindings.map((binding) => [binding.threadId, binding.parentThreadId]),
              );
              const descendants = [
                ...new Set(
                  familyMapping.bindings
                    .filter((binding) => {
                      const seen = new Set<ThreadUsageInput["threadId"]>();
                      let parent = binding.parentThreadId;
                      while (parent && !seen.has(parent)) {
                        if (parent === input.threadId) return true;
                        seen.add(parent);
                        parent = parents.get(parent) ?? null;
                      }
                      return false;
                    })
                    .map((binding) => binding.threadId),
                ),
              ];
              return Effect.all({
                familyMapping: Effect.succeed(familyMapping),
                appRuns: projections.getUsageSubagentRuns(descendants),
                elsewhere: projections.countSubagentsElsewhere([input.threadId, ...descendants]),
                descendantSet: Effect.succeed(new Set(descendants)),
              });
            }),
          ),
          projections.getUsageCompactions(input.threadId),
        ],
        { concurrency: "unbounded" },
      );
      // Scan only the provider instances this chat, its subagents, and its
      // weekly-share account actually used.
      const requiredInstanceIds = new Set([thread.providerInstanceId, ...sameAccount]);
      for (const binding of familyMapping.bindings) {
        if (binding.threadId === input.threadId || descendantSet.has(binding.threadId)) {
          requiredInstanceIds.add(binding.instanceId);
        }
      }
      const records =
        Object.hasOwn(usage, "readThreadRecordsFor") && usage.readThreadRecordsFor !== undefined
          ? yield* usage.readThreadRecordsFor({
              instanceIds: requiredInstanceIds,
              preferCached: true,
              awaitRefresh: input.awaitRefresh === true,
            })
          : yield* usage.readThreadRecords;
      // The scan itself may have advanced the version. Tag the result with the
      // corpus we just read, before doing more asynchronous work.
      const recordsVersion = records.cacheVersion ?? (records.refreshing ? -1 : yield* version);
      let bindings = familyMapping.bindings;
      let mappingTruncated = familyMapping.truncated;
      if (weeklyStartMs !== null && weeklyEndMs !== null && sameAccount.length > 0) {
        const weeklySessions = collectWeeklyAccountSessions({
          sources: records.sources,
          accountInstanceIds: sameAccount,
          weeklyStartMs,
          weeklyEndMs,
          now,
        });
        if (weeklySessions.length > 0) {
          const accountMapping = yield* projections.getUsageBindings(input.threadId, sameAccount, {
            sessionIds: weeklySessions,
            skipFamily: true,
          });
          bindings = [...familyMapping.bindings, ...accountMapping.bindings];
          mappingTruncated = mappingTruncated || accountMapping.truncated;
        }
      }
      const { perSubagent, ...result } = yield* aggregateThreadUsage({
        ...input,
        now,
        weeklyStartMs,
        weeklyEndMs,
        accountInstanceIds: sameAccount,
        bindings,
        appSubagentRuns: appRuns.runs,
        ...records,
      });
      // Persisted app items know sizes that native rollouts sometimes omit. A full
      // bounded history is authoritative when it covers at least the transcript count.
      const items = observed.items.filter((item) => item.status === "completed");
      const latest = [...items].sort(
        (a, b) =>
          DateTime.toEpochMillis(b.completedAt ?? b.updatedAt) -
          DateTime.toEpochMillis(a.completedAt ?? a.updatedAt),
      )[0];
      const compactions =
        !observed.truncated && items.length >= result.compactions.count && items.length > 0
          ? {
              count: items.length,
              summarizedTokens: items.reduce((sum, item) => sum + (item.beforeTokenCount ?? 0), 0),
              unknownSizes: items.filter((item) => item.beforeTokenCount === undefined).length,
              last: latest
                ? {
                    beforeTokens: latest.beforeTokenCount ?? null,
                    afterTokens: latest.afterTokenCount ?? null,
                    at: DateTime.formatIso(latest.completedAt ?? latest.updatedAt),
                  }
                : null,
            }
          : latest &&
              result.compactions.last &&
              Math.abs(
                DateTime.toEpochMillis(latest.completedAt ?? latest.updatedAt) -
                  Date.parse(result.compactions.last.at),
              ) < 60_000
            ? {
                ...result.compactions,
                last: {
                  ...result.compactions.last,
                  beforeTokens: latest.beforeTokenCount ?? result.compactions.last.beforeTokens,
                  afterTokens: latest.afterTokenCount ?? result.compactions.last.afterTokens,
                },
              }
            : result.compactions;
      const chat = {
        ...result,
        compactions,
        ...(elsewhere > 0 ? { subagentsElsewhere: elsewhere } : {}),
        notes: [
          "Observed transcripts on this computer, including subagents. Deleted history may be incomplete.",
          "Account attribution follows configured transcript homes; historical account switches cannot be distinguished.",
          ...(records.partial ? ["Some usage sources could not finish reporting."] : []),
          ...(mappingTruncated
            ? ["Chat mapping is bounded; unmapped weekly usage is included in Others."]
            : []),
          ...(appRuns.truncated
            ? ["Subagent run counts are bounded; older runs may be missing."]
            : []),
          ...(observed.truncated ? ["Older compactions rely on retained transcripts."] : []),
          ...(!provider?.auth.email && !provider?.usageLimits?.credentialFingerprint
            ? ["Account attribution is limited to this configured provider instance."]
            : []),
        ],
        ...(records.refreshing === true ? { refreshing: true as const } : {}),
      } satisfies ThreadUsage;
      const value: ReadUsage = { chat, perSubagent };
      if (records.refreshing !== true) remember(key, recordsVersion, value);
      return value;
    }).pipe(
      Effect.mapError((cause) =>
        isUsageReadError(cause)
          ? cause
          : new UsageReadError({
              reason: "scanFailed",
              detail: "Could not read chat usage.",
              cause,
            }),
      ),
    );
  return ThreadUsageService.of({
    read: (input) =>
      Effect.gen(function* () {
        const key = cacheKey(input);
        const currentVersion = yield* version;
        const now = yield* Clock.currentTimeMillis;
        const cached = cache.get(key);
        if (
          input.awaitRefresh !== true &&
          cached !== undefined &&
          cached.version === currentVersion
        ) {
          const at = Date.parse(cached.value.chat.readAt);
          const week = cached.value.chat.weeklyShare;
          if (
            at <= now &&
            now - at < UsageService.THREAD_RECORDS_MAX_STALE_MS &&
            (!week || now < Date.parse(week.endsAt))
          ) {
            const day = makeDayFormatter(input.timeZone);
            if (day(at) === day(now)) {
              if (now - at < THREAD_USAGE_CACHE_TTL_MS) return cached.value;
              // The client follows a provisional answer with one awaited refresh.
              // Don't walk thousands of descendants to total the old corpus again.
              return { ...cached.value, chat: { ...cached.value.chat, refreshing: true as const } };
            }
          }
        }
        // A caller willing to show cached figures must not queue behind an
        // awaited refresh. Peers with the same requirement share even the SQL
        // and aggregation, and closing one window cannot cancel another's read.
        const flightKey = `${currentVersion}:${input.awaitRefresh === true}:${key}`;
        const pending = inFlight.get(flightKey);
        if (pending !== undefined) return yield* Fiber.join(pending);
        const fiber = yield* compute(input, key).pipe(Effect.forkIn(scope));
        inFlight.set(flightKey, fiber);
        fiber.addObserver(() => inFlight.delete(flightKey));
        return yield* Fiber.join(fiber);
      }).pipe(
        Effect.map(({ chat, perSubagent }) =>
          input.perSubagent === true && perSubagent !== undefined ? { ...chat, perSubagent } : chat,
        ),
      ),
  });
});
export const layer = Layer.effect(ThreadUsageService, make);
