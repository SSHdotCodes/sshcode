import { UsageReadError, type ThreadUsageInput, type ThreadUsage } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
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
import { aggregateThreadUsage, collectWeeklyAccountSessions } from "./threadUsageAggregation.ts";

export class ThreadUsageService extends Context.Service<
  ThreadUsageService,
  {
    readonly read: (input: ThreadUsageInput) => Effect.Effect<ThreadUsage, UsageReadError>;
  }
>()("t3/usage/ThreadUsageService") {}

const isUsageReadError = Schema.is(UsageReadError);

const make = Effect.gen(function* () {
  const usage = yield* UsageService.UsageService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const limitSources = yield* UsageLimitSources.UsageLimitSources;
  const cacheKey = (input: ThreadUsageInput) => JSON.stringify([input.threadId, input.timeZone]);
  const THREAD_USAGE_CACHE_TTL_MS = 60_000;
  const THREAD_USAGE_CACHE_MAX = 128;
  const cache = new Map<string, { readonly at: number; readonly value: ThreadUsage }>();
  const remember = (key: string, at: number, value: ThreadUsage) => {
    cache.delete(key);
    cache.set(key, { at, value });
    while (cache.size > THREAD_USAGE_CACHE_MAX) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  };
  const compute = (input: ThreadUsageInput) =>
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
      const [{ familyMapping, appRuns, descendantSet }, observed] = yield* Effect.all(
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
              return projections.getUsageSubagentRuns(descendants).pipe(
                Effect.map((appRuns) => ({
                  familyMapping,
                  appRuns,
                  descendantSet: new Set(descendants),
                })),
              );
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
      const result = yield* aggregateThreadUsage({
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
      return {
        ...result,
        compactions,
        notes: [
          "Observed transcripts on this environment, including subagents. Deleted history may be incomplete.",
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
  let seenUsageVersion = -1;
  return ThreadUsageService.of({
    read: (input) =>
      Effect.gen(function* () {
        const version =
          Object.hasOwn(usage, "threadUsageCacheVersion") &&
          usage.threadUsageCacheVersion !== undefined
            ? yield* usage.threadUsageCacheVersion
            : 0;
        if (seenUsageVersion !== -1 && version !== seenUsageVersion) {
          cache.clear();
        }
        seenUsageVersion = version;
        const key = cacheKey(input);
        const now = yield* Clock.currentTimeMillis;
        if (input.awaitRefresh !== true) {
          const cached = cache.get(key);
          if (cached !== undefined && now - cached.at < THREAD_USAGE_CACHE_TTL_MS) {
            return cached.value;
          }
        }
        const value = yield* compute(input);
        if (value.refreshing !== true) {
          remember(key, yield* Clock.currentTimeMillis, value);
        }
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
      ),
  });
});
export const layer = Layer.effect(ThreadUsageService, make);
