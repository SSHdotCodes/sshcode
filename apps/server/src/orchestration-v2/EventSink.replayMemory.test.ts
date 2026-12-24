import * as NodeV8 from "node:v8";
import * as NodeVM from "node:vm";
import { assert, it } from "@effect/vitest";
import {
  EventId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2StoredEvent,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const layerStores = Layer.merge(EventStore.layer, ProjectionStore.layer).pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);
const layerTest = Layer.merge(EventSink.layer.pipe(Layer.provide(layerStores)), layerStores);

const threadId = ThreadId.make("thread:replay-memory");
const providerInstanceId = ProviderInstanceId.make("codex");
// Several replay pages.
const eventCount = 1_000;

it.effect("a replay releases the pages it has already delivered", () =>
  Effect.gen(function* () {
    NodeV8.setFlagsFromString("--expose-gc");
    const collectGarbage = NodeVM.runInNewContext("gc") as () => void;
    const now = yield* DateTime.now;
    const events: Array<OrchestrationV2DomainEvent> = Array.from(
      { length: eventCount },
      (_, index) => ({
        id: EventId.make(`event:replay-memory:${index}`),
        type: "thread.created",
        threadId,
        providerInstanceId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project:replay-memory"),
          title: `Title ${index}`,
          providerInstanceId,
          modelSelection: { instanceId: providerInstanceId, model: "gpt" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      }),
    );
    yield* (yield* EventStore.EventStoreV2).append({ events });

    let first: WeakRef<OrchestrationV2StoredEvent> | undefined;
    let delivered = 0;
    let firstWasReleased = false;
    yield* (yield* EventSink.EventSinkV2).stream().pipe(
      Stream.take(eventCount),
      Stream.runForEach((stored) =>
        Effect.gen(function* () {
          first ??= new WeakRef(stored);
          delivered += 1;
          assert.equal(stored.event.id, `event:replay-memory:${delivered - 1}`);
          if (delivered === eventCount) {
            // A WeakRef holds its target until the current job ends.
            yield* Effect.promise(() => new Promise((resolve) => setImmediate(resolve)));
            collectGarbage();
            firstWasReleased = first.deref() === undefined;
          }
        }),
      ),
    );

    assert.equal(delivered, eventCount);
    assert.isTrue(firstWasReleased);
  }).pipe(Effect.provide(layerTest)),
);
