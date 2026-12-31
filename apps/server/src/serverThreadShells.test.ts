import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EventId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { v2Projection } from "../../../packages/client-runtime/src/state/orchestrationV2TestFixtures.ts";
import * as ServerConfig from "./config.ts";
import * as ProjectionStore from "./orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import { layerThreadShells } from "./server.ts";
import * as BoxFaces from "./sessionBoxes/boxFaces.ts";
import * as ChatControls from "./sessionBoxes/chatControls.ts";
import * as ChatTabs from "./sessionBoxes/chatTabs.ts";

it.effect("chat rows follow changes to the server's controls, tab and icon", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const controls = yield* ChatControls.ChatControls;
    const tabs = yield* ChatTabs.ChatTabs;
    const faces = yield* BoxFaces.BoxFaces;
    const thread = v2Projection.thread;
    const threadId = thread.id;
    yield* store.apply({
      id: EventId.make("create"),
      type: "thread.created",
      threadId,
      occurredAt: thread.createdAt,
      payload: thread,
    });
    yield* controls.command({ action: "long-running", threadId, placement: "include" });
    yield* controls.command({ action: "subagents", threadId, enabled: false });
    tabs.fileByModel({ threadId, tab: "Builds", title: thread.title, now: 1 });
    faces.set(threadId, "topic-app");
    expect(yield* store.getThreadShell(threadId)).toMatchObject({
      longRunningOverride: "include",
      subagentsEnabled: false,
      chatTab: { name: "Builds" },
      boxFace: "topic-app",
    });
    controls.forget([threadId]);
    tabs.forget([threadId]);
    faces.forget([threadId]);
    const reset = yield* store.getThreadShell(threadId);
    expect(reset).toMatchObject({ chatTab: null, boxFace: null });
    expect(reset?.longRunningOverride).toBeUndefined();
    expect(reset?.subagentsEnabled).toBeUndefined();
  }).pipe(
    Effect.provide(
      layerThreadShells.pipe(
        Layer.provide(SqlitePersistence.layerMemory),
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "thread-shells-" })),
        Layer.provide(NodeServices.layer),
      ),
    ),
  ),
);
