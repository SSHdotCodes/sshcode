// @effect-diagnostics nodeBuiltinImport:off - seeds real transcript files on disk.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EventId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as AntigravityUsage from "../provider/Drivers/AntigravityUsage.ts";
import * as ProviderHostLive from "../provider/ProviderHostLive.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CursorUsageAccounts from "@t3tools/provider-cursor/server/CursorUsageAccounts";
import * as ThreadUsageService from "./ThreadUsageService.ts";
import * as UsageLimitSources from "./UsageLimitSources.ts";
import * as UsageService from "./UsageService.ts";

const instanceId = ProviderInstanceId.make("claudeAgent");
const driver = ProviderDriverKind.make("claudeAgent");

function claudeRecordLine(input: {
  readonly id: number;
  readonly sessionId: string;
  readonly timestamp: string;
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
}): string {
  return `${JSON.stringify({
    type: "assistant",
    timestamp: input.timestamp,
    requestId: `req_${input.id}`,
    sessionId: input.sessionId,
    message: {
      id: `msg_${input.id}`,
      model: input.model,
      usage: { input_tokens: input.inputTokens, output_tokens: input.outputTokens },
    },
  })}\n`;
}

const makeTestLayer = (home: string, weeklyResetsAt: string, restartedAt?: string) => {
  const database = Sqlite.layerMemory;
  const config = ServerConfig.layerTest(process.cwd(), NodePath.join(home, "state"));
  const settings = ServerSettings.layerTest({
    providerInstances: {
      [instanceId]: {
        driver,
        config: { homePath: NodePath.join(home, "claude") },
      },
    },
  });
  const http = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(
            JSON.stringify({
              "claude-known-1": {
                input_cost_per_token: 0.00001,
                output_cost_per_token: 0.00002,
              },
            }),
            { status: 200 },
          ),
        ),
      ),
    ),
  );
  const host = Layer.mergeAll(
    NodeServices.layer,
    Layer.succeed(HostProcess.Platform, "linux"),
    Layer.succeed(HostProcess.HomeDirectory, home),
    Layer.succeed(HostProcess.Environment, {
      HOME: home,
      XDG_DATA_HOME: NodePath.join(home, "data"),
      XDG_CONFIG_HOME: NodePath.join(home, "config"),
    }),
    http,
  );
  const cursorAccounts = Layer.succeed(CursorUsageAccounts.CursorUsageAccounts, {
    scan: () => Effect.succeed([]),
    awaitPersisted: Effect.void,
  } as unknown as CursorUsageAccounts.CursorUsageAccounts["Service"]);
  const antigravity = Layer.succeed(AntigravityUsage.AntigravityUsage, {
    scan: () => Effect.succeed([]),
  } as unknown as AntigravityUsage.AntigravityUsage["Service"]);
  const secrets = Layer.mock(ServerSecretStore.ServerSecretStore)({});
  const backgroundPolicy = Layer.mock(BackgroundPolicy.BackgroundPolicy)({});
  const usageEnv = Layer.mergeAll(
    database,
    settings,
    secrets,
    cursorAccounts,
    antigravity,
    backgroundPolicy,
  ).pipe(Layer.provideMerge(config), Layer.provideMerge(host));
  const usageService = UsageService.layer.pipe(
    Layer.provide(ProviderHostLive.layer),
    Layer.provide(usageEnv),
  );
  const projections = ProjectionStore.layer.pipe(Layer.provide(database));
  const registry = Layer.succeed(ProviderRegistry.ProviderRegistry, {
    getProviders: Effect.succeed([
      {
        instanceId,
        driver,
        label: "Claude",
        enabled: true,
        status: "ready",
        installed: true,
        auth: { status: "authenticated", email: "owner@example.com", workspaceId: "ws-1" },
        models: [],
        capabilities: {
          sessionModelSwitch: "in-session",
          supportsStreaming: true,
          supportsWorktrees: true,
        },
        checkedAt: "2026-12-22T00:00:00.000Z",
        usageLimits: {
          fetchedAt: "2026-12-22T00:00:00.000Z",
          windows: [
            {
              // One model family's week is not the account's.
              kind: "weekly",
              usedPercent: 60,
              resetsAt: DateTime.formatIso(
                DateTime.add(DateTime.makeUnsafe(weeklyResetsAt), { days: 2 }),
              ),
              windowDurationMins: 7 * 24 * 60,
              modelIds: ["claude-family-1"],
            },
            {
              kind: "weekly",
              usedPercent: 10,
              resetsAt: weeklyResetsAt,
              windowDurationMins: 7 * 24 * 60,
              ...(restartedAt === undefined ? {} : { restartedAt }),
            },
          ],
        },
      },
    ]),
  } as unknown as ProviderRegistry.ProviderRegistry["Service"]);
  const limitSources = Layer.succeed(UsageLimitSources.UsageLimitSources, {
    current: Effect.succeed([]),
  } as unknown as UsageLimitSources.UsageLimitSources["Service"]);

  const threadUsage = ThreadUsageService.layer.pipe(
    Layer.provide(Layer.mergeAll(usageService, projections, registry, limitSources)),
  );

  return Layer.mergeAll(database, projections, usageService, threadUsage);
};

it.effect(
  "ThreadUsageService returns refreshing immediately when cold, refreshes accurate totals/subagents/cost/unpriced/compactions/weekly share, and updates when chat usage changes",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-22T23:55:30.000Z"));
      const home = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "thread-usage-service-test-")),
      );
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => NodeFSP.rm(home, { recursive: true, force: true })),
      );
      const projectDir = NodePath.join(home, "claude", "projects", "proj");
      yield* Effect.promise(() => NodeFSP.mkdir(projectDir, { recursive: true }));
      const transcriptPath = NodePath.join(projectDir, "sessions.jsonl");
      const nowMs = yield* Clock.currentTimeMillis;
      const nowIso = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
      const weeklyResetsAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs + 3 * 86_400_000));
      // A banked reset started the week's counter over yesterday.
      const restartedAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs - 86_400_000));
      yield* Effect.promise(() =>
        NodeFSP.writeFile(
          transcriptPath,
          [
            claudeRecordLine({
              id: 9,
              sessionId: "sess-other",
              timestamp: DateTime.formatIso(DateTime.makeUnsafe(nowMs - 2 * 86_400_000)),
              model: "claude-known-1",
              inputTokens: 90_000,
              outputTokens: 500,
            }),
            claudeRecordLine({
              id: 1,
              sessionId: "sess-main",
              timestamp: nowIso,
              model: "claude-known-1",
              inputTokens: 1_000,
              outputTokens: 500,
            }),
            claudeRecordLine({
              id: 2,
              sessionId: "sess-child",
              timestamp: nowIso,
              model: "claude-unknown-model",
              inputTokens: 400,
              outputTokens: 100,
            }),
            claudeRecordLine({
              id: 3,
              sessionId: "sess-other",
              timestamp: nowIso,
              model: "claude-known-1",
              inputTokens: 1_000,
              outputTokens: 500,
            }),
          ].join(""),
        ),
      );

      yield* Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const threadUsage = yield* ThreadUsageService.ThreadUsageService;
        const now = yield* DateTime.now;
        const projectId = ProjectId.make("project:usage-e2e");
        const mainId = ThreadId.make("thread:usage-main");
        const childId = ThreadId.make("thread:usage-child");
        const otherId = ThreadId.make("thread:usage-other");

        const seedThread = (
          id: ThreadId,
          title: string,
          sessionId: string,
          parentThreadId: ThreadId | null,
        ) =>
          Effect.gen(function* () {
            yield* store.apply({
              id: EventId.make(`ev:create:${id}`),
              type: "thread.created",
              threadId: id,
              occurredAt: now,
              payload: {
                id,
                projectId,
                title,
                providerInstanceId: instanceId,
                modelSelection: { instanceId, model: "claude-known-1" },
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: null,
                worktreePath: null,
                activeProviderThreadId: null,
                forkedFrom: null,
                createdAt: now,
                updatedAt: now,
                archivedAt: null,
                deletedAt: null,
                settledOverride: null,
                settledAt: null,
                lastVisitedAt: null,
                createdBy: parentThreadId ? "agent" : "user",
                creationSource: parentThreadId ? "provider" : "web",
                lineage: {
                  rootThreadId: parentThreadId ?? id,
                  parentThreadId,
                  relationshipToParent: parentThreadId ? "subagent" : null,
                },
              },
            });
            yield* store.apply({
              id: EventId.make(`ev:bind:${id}`),
              type: "provider-thread.updated",
              threadId: id,
              occurredAt: now,
              payload: {
                id: ProviderThreadId.make(`pt:${id}`),
                driver,
                providerInstanceId: instanceId,
                providerSessionId: null,
                appThreadId: id,
                ownerNodeId: null,
                nativeThreadRef: { driver, nativeId: sessionId, strength: "strong" },
                nativeConversationHeadRef: null,
                status: "active",
                firstRunOrdinal: 1,
                lastRunOrdinal: 1,
                handoffIds: [],
                forkedFrom: null,
                createdAt: now,
                updatedAt: now,
              },
            });
          });

        yield* seedThread(mainId, "Main Chat", "sess-main", null);
        yield* seedThread(childId, "Subagent", "sess-child", mainId);
        yield* seedThread(otherId, "Other Chat", "sess-other", null);

        yield* store.apply({
          id: EventId.make("ev:compaction:main"),
          type: "turn-item.updated",
          threadId: mainId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make("item:compaction:1"),
            threadId: mainId,
            runId: RunId.make("run:main:1"),
            nodeId: NodeId.make("node:main:1"),
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            type: "compaction",
            driver,
            status: "completed",
            title: null,
            beforeTokenCount: 120_000,
            afterTokenCount: 18_000,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
          },
        });

        // 1. Cold read does not block on folder scan; returns refreshing: true immediately.
        const cold = yield* threadUsage.read({ threadId: mainId, timeZone: "UTC" });
        assert.isTrue(cold.refreshing);
        assert.equal(cold.compactions.count, 1);
        assert.equal(cold.compactions.summarizedTokens, 120_000);

        // 2. Follow-up awaitRefresh returns full own + subagent + cost + unpriced (+) + weekly share.
        const fresh = yield* threadUsage.read({
          threadId: mainId,
          timeZone: "UTC",
          awaitRefresh: true,
        });
        assert.isUndefined(fresh.refreshing);
        assert.equal(fresh.allTime.tokens.uncachedInputTokens, 1_400);
        assert.equal(fresh.allTime.tokens.outputTokens, 600);
        assert.isAbove(fresh.allTime.costUsd, 0);
        assert.isAbove(fresh.allTime.unpricedTokens, 0);
        assert.deepEqual(fresh.subagents, [
          { model: "claude-unknown-model", runs: 1, tokens: 500 },
        ]);
        // The rows go only to who asks for them, from the same read.
        assert.isUndefined(fresh.perSubagent);
        const rows = yield* threadUsage.read({
          threadId: mainId,
          timeZone: "UTC",
          perSubagent: true,
        });
        assert.deepEqual(rows, {
          ...fresh,
          perSubagent: [{ threadId: childId, costUsd: 0, unpricedTokens: 500 }],
        });
        assert.isNotNull(fresh.weeklyShare);
        assert.isTrue(fresh.weeklyShare!.chats.some((entry) => entry.title === "Other Chat"));
        assert.equal(fresh.weeklyShare!.startsAt, restartedAt);
        assert.equal(fresh.weeklyShare!.endsAt, weeklyResetsAt);
        // Both chats did the same since then; the other's older work was before the restart.
        assert.closeTo(fresh.weeklyShare!.percent, 50, 1e-6);

        // 3. When chat usage changes on disk and the freshness window elapses,
        // a read returns the previous cached numbers immediately with refreshing: true,
        // and the follow-up awaitRefresh replaces them with the updated totals.
        yield* TestClock.adjust("4 minutes");
        const updatedIso = DateTime.formatIso(yield* DateTime.now);
        yield* Effect.promise(() =>
          NodeFSP.appendFile(
            transcriptPath,
            claudeRecordLine({
              id: 4,
              sessionId: "sess-main",
              timestamp: updatedIso,
              model: "claude-known-1",
              inputTokens: 2_000,
              outputTokens: 1_000,
            }),
          ),
        );
        const staleWhileRefreshing = yield* threadUsage.read({
          threadId: mainId,
          timeZone: "UTC",
        });
        assert.isTrue(staleWhileRefreshing.refreshing);
        // The provisional value is the actual earlier reading. Recomputing it
        // would charge for the whole family twice and give old figures a new date.
        assert.equal(staleWhileRefreshing.readAt, fresh.readAt);
        const team = yield* threadUsage.read({
          threadId: mainId,
          timeZone: "UTC",
          perSubagent: true,
        });
        assert.deepEqual(team, { ...rows, refreshing: true });
        assert.equal(staleWhileRefreshing.allTime.tokens.uncachedInputTokens, 1_400);

        const afterChange = yield* threadUsage.read({
          threadId: mainId,
          timeZone: "UTC",
          awaitRefresh: true,
        });
        assert.isUndefined(afterChange.refreshing);
        assert.equal(afterChange.allTime.tokens.uncachedInputTokens, 3_400);
        assert.equal(afterChange.allTime.tokens.outputTokens, 1_600);

        // 4. Subsequent non-refresh call immediately serves the updated numbers.
        const cachedUpdated = yield* threadUsage.read({ threadId: mainId, timeZone: "UTC" });
        assert.equal(cachedUpdated.allTime.tokens.uncachedInputTokens, 3_400);
        assert.isUndefined(cachedUpdated.refreshing);
        assert.strictEqual(cachedUpdated, afterChange);

        yield* TestClock.adjust("31 seconds");
        const tomorrow = yield* threadUsage.read({ threadId: mainId, timeZone: "UTC" });
        assert.equal(tomorrow.allTime.tokens.outputTokens, 1_600);
        assert.equal(tomorrow.today.tokens.outputTokens, 0);
        const sameDay = yield* threadUsage.read({ threadId: mainId, timeZone: "America/New_York" });
        assert.equal(sameDay.today.tokens.outputTokens, 1_600);
      }).pipe(Effect.provide(makeTestLayer(home, weeklyResetsAt, restartedAt)));
    }).pipe(Effect.scoped),
);

it.live(
  "ThreadUsageService shares an in-flight refresh across concurrent callers and recovers after a scan error",
  () =>
    Effect.gen(function* () {
      const database = Sqlite.layerMemory;
      const projections = ProjectionStore.layer.pipe(Layer.provide(database));
      const mainId = ThreadId.make("thread:usage-concurrent");
      const gate = yield* Deferred.make<void>();
      const started = yield* Deferred.make<void>();
      let calls = 0;
      let shouldFail = true;

      const stubUsage = Layer.succeed(UsageService.UsageService, {
        readThreadRecordsFor: (options?: { readonly awaitRefresh?: boolean }) =>
          Effect.gen(function* () {
            calls++;
            if (shouldFail) {
              shouldFail = false;
              return yield* Effect.fail("transient scan error" as never);
            }
            if (options?.awaitRefresh) {
              yield* Deferred.succeed(started, void 0);
              yield* Deferred.await(gate);
            }
            return {
              sources: [],
              rates: new Map(),
              priceOverrides: new Map(),
              partial: false,
              ...(options?.awaitRefresh ? {} : { refreshing: true as const }),
            };
          }),
        threadUsageCacheVersion: Effect.succeed(1),
      } as unknown as UsageService.UsageService["Service"]);

      const registry = Layer.succeed(ProviderRegistry.ProviderRegistry, {
        getProviders: Effect.succeed([]),
      } as unknown as ProviderRegistry.ProviderRegistry["Service"]);
      const limitSources = Layer.succeed(UsageLimitSources.UsageLimitSources, {
        current: Effect.succeed([]),
      } as unknown as UsageLimitSources.UsageLimitSources["Service"]);
      const layer = Layer.mergeAll(
        database,
        projections,
        ThreadUsageService.layer.pipe(
          Layer.provide(Layer.mergeAll(stubUsage, projections, registry, limitSources)),
        ),
      );

      yield* Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const threadUsage = yield* ThreadUsageService.ThreadUsageService;
        const now = yield* DateTime.now;
        yield* store.apply({
          id: EventId.make("ev:concurrent:create"),
          type: "thread.created",
          threadId: mainId,
          occurredAt: now,
          payload: {
            id: mainId,
            projectId: ProjectId.make("project:concurrent"),
            title: "Concurrent",
            providerInstanceId: instanceId,
            modelSelection: { instanceId, model: "claude-known-1" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            deletedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            createdBy: "user",
            creationSource: "web",
            lineage: { rootThreadId: mainId, parentThreadId: null, relationshipToParent: null },
          },
        });

        // Failed scan maps cleanly to UsageReadError and does not poison subsequent reads.
        const err = yield* threadUsage
          .read({ threadId: mainId, timeZone: "UTC" })
          .pipe(Effect.flip);
        assert.equal(err._tag, "UsageReadError");

        // Call arriving while awaitRefresh is blocked returns refreshing: true without waiting.
        const slow = yield* Effect.forkChild(
          threadUsage.read({ threadId: mainId, timeZone: "UTC", awaitRefresh: true }),
        );
        yield* Deferred.await(started);
        const anotherWindow = yield* Effect.forkChild(
          threadUsage.read({ threadId: mainId, timeZone: "UTC", awaitRefresh: true }),
          { startImmediately: true },
        );
        const fast = yield* threadUsage.read({ threadId: mainId, timeZone: "UTC" });
        assert.isTrue(fast.refreshing);
        yield* Deferred.succeed(gate, void 0);
        const done = yield* Fiber.join(slow);
        assert.isUndefined(done.refreshing);
        assert.equal(calls, 3);
        const other = yield* Fiber.join(anotherWindow);
        assert.equal(calls, 3);
        assert.deepEqual(other, done);
      }).pipe(Effect.provide(layer));
    }),
);
