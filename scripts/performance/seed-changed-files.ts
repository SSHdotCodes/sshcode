// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off globalDateInEffect:off globalConsoleInEffect:off - Standalone script that adds to a throwaway home for the window benchmark.
//
// Gives the newest turns of one chat in a home made by seed-ui-home.ts a list of changed files,
// as a turn that touched a whole repository leaves it. The home's server must not be running.
//
//   node scripts/performance/seed-changed-files.ts <seeded-folder> <chat id> <files> [turns, default 1]
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as EventSink from "../../apps/server/src/orchestration-v2/EventSink.ts";
import * as EventStore from "../../apps/server/src/orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../../apps/server/src/orchestration-v2/ProjectionStore.ts";
import * as OrchestrationEventStore from "../../apps/server/src/persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../../apps/server/src/persistence/Sqlite.ts";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  EventId,
  type OrchestrationV2DomainEvent,
  ThreadId,
  TurnItemId,
} from "../../packages/contracts/src/index.ts";

const [target, chat, filesText, turnsText = "1"] = process.argv.slice(2);
if (!target || !chat || !filesText) {
  throw new Error("Usage: seed-changed-files.ts <seeded-folder> <chat id> <files> [turns]");
}
const database = NodePath.join(NodePath.resolve(target), "base/userdata/statev2.sqlite");
if (!NodeFS.existsSync(NodePath.join(NodePath.resolve(target), "projects/project-0"))) {
  throw new Error(`${target} was not made by seed-ui-home.ts.`);
}

const files = Array.from({ length: Number(filesText) }, (_, index) => ({
  path: `packages/pkg${index % 100}/src/part${Math.floor(index / 100) % 10}/file${index}.ts`,
  kind: "modified",
  additions: index % 7,
  deletions: index % 3,
}));

const program = Effect.gen(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const sink = yield* EventSink.EventSinkV2;
  const threadId = ThreadId.make(chat);
  const { runs, turnItems } = yield* store.getThreadProjection(threadId);
  const newest = runs.toSorted((left, right) => right.ordinal - left.ordinal);
  for (const run of newest.slice(0, Number(turnsText))) {
    const last = turnItems.filter((item) => item.runId === run.id).at(-1);
    if (last === undefined || last.nodeId === null) continue;
    const key = `${chat}:${run.ordinal}`;
    const occurredAt = last.updatedAt;
    const common = { threadId, runId: run.id, nodeId: last.nodeId, occurredAt };
    const scopeId = CheckpointScopeId.make(`scope:${key}`);
    const checkpointId = CheckpointId.make(`checkpoint:${key}`);
    const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
      {
        ...common,
        id: EventId.make(`event:scope:${key}`),
        type: "checkpoint-scope.created",
        payload: {
          id: scopeId,
          threadId,
          runId: run.id,
          nodeId: last.nodeId,
          parentScopeId: null,
          providerThreadId: null,
          kind: "root_run",
          ordinalWithinParent: 0,
          advancesAppRunCount: true,
          cwd: NodePath.resolve(target),
          createdAt: occurredAt,
        },
      },
      {
        ...common,
        id: EventId.make(`event:checkpoint:${key}`),
        type: "checkpoint.captured",
        payload: {
          id: checkpointId,
          threadId,
          scopeId,
          runId: run.id,
          nodeId: last.nodeId,
          parentCheckpointId: null,
          ordinalWithinScope: 1,
          appRunOrdinal: run.ordinal,
          ref: CheckpointRef.make(`refs/t3/checkpoints/${chat}/${run.ordinal}`),
          status: "ready",
          files,
          capturedAt: occurredAt,
        },
      },
      {
        ...common,
        id: EventId.make(`event:checkpoint-item:${key}`),
        type: "turn-item.updated",
        payload: {
          id: TurnItemId.make(`item:checkpoint:${key}`),
          threadId,
          runId: run.id,
          nodeId: last.nodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: last.ordinal + 1,
          status: "completed",
          title: null,
          startedAt: occurredAt,
          completedAt: occurredAt,
          updatedAt: occurredAt,
          type: "checkpoint",
          checkpointId,
          scopeId,
          files,
        },
      },
    ];
    yield* sink.write({ events });
  }
  console.log(`${files.length} changed files in ${turnsText} turns of ${chat}`);
});

const layer = EventSink.layer.pipe(
  Layer.provideMerge(EventStore.layerFromOrchestrationEventStore),
  Layer.provideMerge(ProjectionStore.layer),
  Layer.provideMerge(OrchestrationEventStore.layer),
  Layer.provideMerge(SqlitePersistence.layerFromPath(database)),
  Layer.provide(NodeServices.layer),
);
await Effect.runPromise(program.pipe(Effect.provide(layer)));
