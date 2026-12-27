import {
  type NeedsYouItem,
  type OrchestrationV2ThreadShell,
  type OverviewSummaryInput,
  type OverviewSummary as Summary,
  type ThreadId,
} from "@t3tools/contracts";
import { overviewModelCandidates } from "@t3tools/client-runtime/overview";
import { compactOverviewDigest, overviewDigest } from "@t3tools/client-runtime/overview-digest";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as NeedsYou from "./NeedsYou.ts";

const THREE_HOURS_MS = 3 * 60 * 60_000;
/** A question older than this is not news: its chat has moved on or been left. */
const STALE_QUESTION_MS = 3 * 24 * 60 * 60_000;
const GENERATION_INTERVAL_MS = 2 * 60_000;
export const emptyOverviewSummary: Summary = {
  text: null,
  generatedAt: null,
  generating: false,
  failed: false,
};

export function overviewSummaryDigest(
  shells: ReadonlyArray<OrchestrationV2ThreadShell>,
  items: ReadonlyArray<NeedsYouItem>,
  now: number,
) {
  const byId = new Map(shells.map((shell) => [shell.id, shell]));
  const attention = items.flatMap((item) => {
    const shell = byId.get(item.threadId);
    if (shell === undefined || shell.archivedAt !== null || shell.deletedAt !== null) return [];
    if (now - DateTime.toEpochMillis(item.at) > STALE_QUESTION_MS) return [];
    return [
      {
        shell,
        at: DateTime.toEpochMillis(item.at),
        detail: item.text ?? item.detail ?? item.kind,
        id: item.id,
        kind: item.kind,
      },
    ];
  });
  const digest = overviewDigest(
    shells,
    now - THREE_HOURS_MS,
    now,
    new Set(attention.map(({ shell }) => shell.id)),
  );
  const state = (rows: typeof digest.finished) =>
    rows.map(({ shell }) => [shell.id, shell.latestRunId, shell.status]);
  return {
    key: JSON.stringify([
      attention.map(({ id, kind }) => [id, kind]).sort(),
      digest.stuck
        .map(({ shell, kind }) => [shell.id, shell.latestRunId, shell.status, kind])
        .sort(),
      state(digest.working).sort(),
      state(digest.finished).sort(),
    ]),
    text: compactOverviewDigest(digest, attention, now),
  };
}

/**
 * The digest of now. The chat list leaves idle subagents out: after years they are most of all
 * chats, and an Overview answer waited for each of them. Those a waiting chat or an open item
 * names are read by themselves.
 */
export const readOverviewDigest = (
  projections: Pick<
    ProjectionStore.ProjectionStoreV2["Service"],
    "getShellSnapshot" | "getThreadShell"
  >,
  needsYou: Pick<NeedsYou.NeedsYou["Service"], "list">,
  now: number,
) =>
  Effect.gen(function* () {
    const { threads } = yield* projections.getShellSnapshot({
      location: "active",
      omitIdleSubagents: "all",
      completedRepliesSince: now - THREE_HOURS_MS,
    });
    const { items } = yield* needsYou.list({
      planThreadIds: threads
        .filter((shell) => shell.hasActionableProposedPlan)
        .slice(0, 100)
        .map((shell) => shell.id),
    });
    const shells = new Map(threads.map((shell) => [shell.id, shell]));
    const families = new Set<ThreadId>();
    for (const shell of threads) {
      const waitsForFinished =
        (shell.overviewWaitTargets?.length ?? 0) > 0 ||
        shell.pendingBackgroundTasks?.some(
          (task) =>
            task.kind === "subagent" &&
            task.childThreadId !== undefined &&
            !shells.has(task.childThreadId),
        );
      if (!waitsForFinished || families.has(shell.lineage.rootThreadId)) continue;
      families.add(shell.lineage.rootThreadId);
      const family = yield* projections.getShellSnapshot({
        location: "active",
        subagentFamilyOf: shell.id,
        completedRepliesSince: now - THREE_HOURS_MS,
      });
      for (const child of family.threads) shells.set(child.id, child);
    }
    for (const { threadId } of items) {
      if (shells.has(threadId)) continue;
      const shell = yield* projections.getThreadShell(threadId);
      if (shell !== null) shells.set(threadId, shell);
    }
    return overviewSummaryDigest([...shells.values()], items, now);
  });

export class OverviewSummary extends Context.Service<
  OverviewSummary,
  { readonly get: (input: OverviewSummaryInput) => Effect.Effect<Summary> }
>()("t3/overview/OverviewSummary") {}

/** Keep the cache and in-flight writer shared across all clients of the server. */
export const makeCache = <E>(options: {
  readonly read: (now: number) => Effect.Effect<{ readonly key: string; readonly text: string }, E>;
  readonly write: (digest: string) => Effect.Effect<string | null>;
}) =>
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const lock = yield* Semaphore.make(1);
    let state = emptyOverviewSummary;
    let key: string | undefined;
    let lastStartedAt = -Infinity;
    let inFlight: Deferred.Deferred<Summary> | undefined;

    const get: OverviewSummary["Service"]["get"] = Effect.fn("OverviewSummary.get")(
      function* (input) {
        const response = yield* lock.withPermit(
          Effect.gen(function* () {
            if (inFlight !== undefined) return input.wait ? inFlight : state;
            if (input.wait) return state;
            const now = yield* Clock.currentTimeMillis;
            if (!input.force && now - lastStartedAt < GENERATION_INTERVAL_MS) return state;
            const digest = yield* options.read(now).pipe(Effect.option);
            if (digest._tag === "None") return { ...state, failed: true };
            if (!input.force && key === digest.value.key && !state.failed) return state;
            const result = yield* Deferred.make<Summary>();
            lastStartedAt = now;
            inFlight = result;
            state = { ...state, generating: true, failed: false };
            yield* options.write(digest.value.text).pipe(
              Effect.exit,
              Effect.flatMap((exit) =>
                lock.withPermit(
                  Effect.gen(function* () {
                    const text = exit._tag === "Success" ? exit.value : null;
                    if (text === null) {
                      state = { ...state, failed: true, generating: false };
                    } else {
                      key = digest.value.key;
                      state = {
                        text,
                        generatedAt: yield* Clock.currentTimeMillis,
                        generating: false,
                        failed: false,
                      };
                    }
                    inFlight = undefined;
                    yield* Deferred.succeed(result, state);
                  }),
                ),
              ),
              Effect.forkIn(scope),
            );
            return state;
          }),
        );
        return Deferred.isDeferred<Summary, never>(response)
          ? yield* Deferred.await(response)
          : response;
      },
    );
    return OverviewSummary.of({ get });
  });

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const settings = yield* ServerSettingsService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const needsYou = yield* NeedsYou.make;
  return yield* makeCache({
    read: (now) => readOverviewDigest(projections, needsYou, now),
    write: (digest) =>
      Effect.gen(function* () {
        const candidates = overviewModelCandidates(
          yield* providers.getProviders,
          yield* Clock.currentTimeMillis,
          "briefing",
          yield* settings.getSettings.pipe(
            Effect.map((value) => value.balanceAccounts),
            Effect.orElseSucceed(() => false),
          ),
        );
        for (const modelSelection of candidates) {
          const instance = yield* instances.getInstance(modelSelection.instanceId);
          const write = instance?.textGeneration.generateOverviewBriefing;
          if (write === undefined) continue;
          const result = yield* Effect.result(write({ cwd: ".", digest, modelSelection }));
          if (result._tag === "Success" && result.success.output.trim())
            return result.success.output.trim();
          yield* Effect.logWarning("Overview summary writer failed", {
            instanceId: modelSelection.instanceId,
          });
        }
        return null;
      }),
  });
});

export const layer = Layer.effect(OverviewSummary, make);
