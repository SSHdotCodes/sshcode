/**
 * Compare the shell selections used by background readers on the same in-memory
 * SQLite data. Run with node scripts/performance/shell-reads.ts.
 * Add --startup to compare the first reads with fresh caches and tool history.
 */
import * as NodeAssert from "node:assert/strict";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as References from "effect/References";
import * as SqlClient from "effect/sql/SqlClient";
import {
  idleThreadProjection,
  liveThreadShell,
} from "../../apps/server/src/mcp/McpToolAccess.testkit.ts";
import * as ProjectionStore from "../../apps/server/src/orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../../apps/server/src/persistence/Sqlite.ts";
import { EventId, MessageId, NodeId, RunId, ThreadId } from "../../packages/contracts/src/index.ts";

const database = SqlitePersistence.layerMemory;
const storeLayer = ProjectionStore.layer.pipe(Layer.provideMerge(database));

const seed = Effect.gen(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const rootThreadId = ThreadId.make("root");
  for (let i = 0; i < 4400; i++) {
    const threadId = i === 0 ? rootThreadId : ThreadId.make(`chat-${i}`);
    const { thread } = idleThreadProjection(liveThreadShell(threadId));
    const now = thread.updatedAt;
    yield* store.apply({
      id: EventId.make(`created-${i}`),
      type: "thread.created",
      threadId,
      occurredAt: now,
      payload: {
        ...thread,
        archivedAt: i >= 3800 ? now : null,
        lineage:
          i > 0 && i < 1936
            ? { rootThreadId, parentThreadId: rootThreadId, relationshipToParent: "subagent" }
            : thread.lineage,
      },
    });
    const runId = RunId.make(`run-${i}`);
    const status = i % 200 === 0 ? "running" : i % 133 === 0 ? "waiting" : "completed";
    yield* store.apply({
      id: EventId.make(`started-${i}`),
      type: "run.created",
      threadId,
      runId,
      occurredAt: now,
      payload: {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId: thread.providerInstanceId,
        modelSelection: thread.modelSelection,
        providerThreadId: null,
        userMessageId: MessageId.make(`message-${i}`),
        rootNodeId: NodeId.make(`root-${i}`),
        activeAttemptId: null,
        status,
        requestedAt: now,
        startedAt: now,
        completedAt: status === "completed" ? now : null,
        checkpointId: null,
        contextHandoffId: null,
      },
    });
  }
});

function report(name: string, count: number, samples: number[]) {
  const size = process.argv.includes("--startup") ? { rows: count } : { active: count };
  samples.sort((a, b) => a - b);
  const ms = (p: number) => Number(samples[Math.ceil(samples.length * p) - 1]!.toFixed(2));
  process.stdout.write(
    JSON.stringify({ name, ...size, n: samples.length, p50Ms: ms(0.5), p90Ms: ms(0.9) }) + "\n",
  );
}

const startup = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO orchestration_v2_projection_messages
      (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
    SELECT 'question-' || run_id, thread_id, run_id, 'user', 0, requested_at, requested_at,
      '{"text":"Check the results","createdBy":"user","creationSource":"web"}'
    FROM orchestration_v2_projection_runs
  `;
  yield* sql`
    INSERT INTO orchestration_v2_projection_turn_items
      (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
    WITH RECURSIVE seq(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM seq WHERE x < 14)
    SELECT run_id || '-' || x, thread_id, run_id, x,
      CASE WHEN x = 14 THEN 'assistant_message' ELSE 'command_execution' END,
      'completed', requested_at,
      CASE WHEN x = 14 THEN '{"text":"The checks passed."}' ELSE '{"input":"echo ok"}' END
    FROM orchestration_v2_projection_runs CROSS JOIN seq
  `;

  const timings = new Map<string, { rows: number; samples: number[] }>();
  // Independent projection stores prevent one reader's completed replies warming another's.
  const trial = (narrow: boolean, warmup: boolean) =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const start = performance.now();
      let last = start;
      const record = (step: string, rows: number, since = last) => {
        const now = performance.now();
        last = now;
        if (warmup) return;
        const name = narrow ? step : step + " via shell";
        const result = timings.get(name) ?? { rows, samples: [] };
        result.samples.push(now - since);
        timings.set(name, result);
      };
      const workspaces = narrow
        ? yield* store.getThreadWorkspaces()
        : yield* store.getShellSnapshot().pipe(
            Effect.map((s) =>
              [...s.threads, ...s.archivedThreads].map(({ id, projectId, worktreePath }) => ({
                id,
                projectId,
                worktreePath,
              })),
            ),
          );
      record("workspace", workspaces.length);
      const alerts = yield* store.getShellSnapshot({
        location: "active",
        excludeSubagents: narrow,
        skipSessionBoxReads: narrow,
      });
      record("alert baseline", alerts.threads.length);
      const { readMarks } = yield* store.getChatVisitSnapshot(
        narrow ? { readMarksOnly: true } : undefined,
      );
      record("visit baseline", readMarks.length);
      // Include the next client read so delaying a cache fill counts against the gain.
      const client = yield* store.getShellSnapshot({
        location: "active",
        omitIdleSubagents: "all",
      });
      record("client", client.threads.length);
      record("total", client.threads.length, start);
      return {
        workspaces: workspaces.toSorted((a, b) => a.id.localeCompare(b.id)),
        readMarks,
        alerts: alerts.threads
          .filter((thread) => narrow || thread.lineage.relationshipToParent !== "subagent")
          .map((thread) => ({
            id: thread.id,
            latestRunId: thread.latestRunId,
            status: thread.status,
            activityRunStatus: thread.activityRunStatus,
            pendingRuntimeRequest: thread.pendingRuntimeRequest,
            pendingBackgroundTasks: thread.pendingBackgroundTasks,
          })),
        client,
      };
    }).pipe(Effect.provide(Layer.fresh(ProjectionStore.layer)));
  for (let i = -1; i < 12; i++) {
    const first = yield* trial(i % 2 === 0, i < 0);
    const second = yield* trial(i % 2 !== 0, i < 0);
    NodeAssert.equal(first.workspaces.length, 4400);
    NodeAssert.deepStrictEqual(first, second);
  }
  for (const [name, { rows, samples }] of timings) report(name, rows, samples);
});

const run = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.withTransaction(seed);
  if (process.argv.includes("--startup")) return yield* startup;
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const all = yield* store.getShellSnapshot();
  const cases = [
    { name: "all", options: {}, expected: all.threads },
    { name: "overview", options: { location: "active" }, expected: all.threads },
    {
      name: "relay",
      options: { location: "active", excludeSubagents: true },
      expected: all.threads.filter((t) => t.lineage.relationshipToParent !== "subagent"),
    },
    {
      name: "team-board",
      options: { location: "active", interruptibleRunsOnly: true },
      expected: all.threads.filter((t) => t.activeRunId !== null),
    },
  ] as const;
  const timings = cases.map(() => [] as number[]);
  for (let trial = -1; trial < 12; trial++) {
    for (let index = 0; index < cases.length; index++) {
      const arm = (index + trial + cases.length) % cases.length;
      const { name, options, expected } = cases[arm]!;
      const start = performance.now();
      const snapshot = yield* store.getShellSnapshot(options);
      const elapsed = performance.now() - start;
      if (trial < 0) {
        NodeAssert.deepStrictEqual(snapshot.threads, expected);
        NodeAssert.equal(snapshot.archivedThreads.length, name === "all" ? 600 : 0);
      } else {
        timings[arm]!.push(elapsed);
      }
    }
  }
  cases.forEach(({ name, expected }, index) => {
    report(name, expected.length, timings[index]!);
  });
});
await Effect.runPromise(
  run.pipe(
    Effect.provide(storeLayer),
    Effect.provideService(References.MinimumLogLevel, "Warning"),
  ),
);
