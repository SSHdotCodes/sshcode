import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EventId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Statement from "effect/sql/Statement";
import * as Tracer from "effect/Tracer";

import { idleThreadProjection, liveThreadShell } from "./mcp/McpToolAccess.testkit.ts";
import * as ProjectionStore from "./orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "./orchestration-v2/ThreadManagementService.ts";
import * as Sqlite from "./persistence/Sqlite.ts";
import { readSubagentTask } from "./ws.ts";

it.effect("finds a subagent for the model menu without reading its lead's history", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const lead = liveThreadShell(ThreadId.make("thread:lead"), { activeRunId: null });
    const now = yield* DateTime.now;
    yield* store.apply({
      id: EventId.make("event:lead"),
      type: "thread.created",
      threadId: lead.id,
      occurredAt: now,
      payload: idleThreadProjection(lead).thread,
    });
    for (const [name, origin] of [
      ["port", "app_owned"],
      ["review", "app_owned"],
      ["native", "provider_native"],
    ] as const)
      yield* store.apply({
        id: EventId.make(`event:${name}`),
        type: "subagent.updated",
        threadId: lead.id,
        nodeId: NodeId.make(name),
        occurredAt: now,
        payload: {
          id: NodeId.make(name),
          threadId: lead.id,
          runId: null,
          parentNodeId: NodeId.make("node:lead"),
          origin,
          createdBy: "agent",
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerThreadId: null,
          childThreadId: null,
          nativeTaskRef: null,
          prompt: `Brief of ${name}`,
          title: name,
          model: "gpt-6.3-astra",
          status: "running",
          result: null,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
        },
      });

    const spans: Array<Tracer.NativeSpan> = [];
    const read = (taskId: string) =>
      Effect.flatMap(ThreadManagement.ThreadManagementService, (threads) =>
        readSubagentTask(threads, taskId),
      ).pipe(
        Effect.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getSubagentOwnerThreadId: (id) => store.getSubagentOwnerThreadId(id).pipe(Effect.orDie),
            getThreadProjection: (id) => store.getThreadProjection(id).pipe(Effect.orDie),
            getThreadRecords: (id, fields, filter) =>
              store.getThreadRecords(id, fields, filter).pipe(Effect.orDie),
          }),
        ),
        Effect.withTracer(
          Tracer.make({
            span(options) {
              const span = new Tracer.NativeSpan(options);
              spans.push(span);
              return span;
            },
          }),
        ),
        Effect.provideService(Statement.SpanPropagationEnabled, true),
      );
    assert.deepEqual(yield* read("review"), {
      brief: "Brief of review",
      title: "review",
      role: undefined,
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-6.3-astra",
    });
    const statements = spans.flatMap((span) => {
      const text = span.attributes.get("db.query.text");
      return typeof text === "string" ? [text] : [];
    });
    assert.isNotEmpty(statements);
    assert.deepEqual(
      statements.filter((text) => text.includes("orchestration_v2_projection_turn_items")),
      [],
    );
    assert.isNull(yield* read("native"));
    assert.isNull(yield* read("gone"));
  }).pipe(
    Effect.provide(
      ProjectionStore.layer.pipe(
        Layer.provideMerge(Sqlite.layerMemory),
        Layer.provide(NodeServices.layer),
      ),
    ),
  ),
);
