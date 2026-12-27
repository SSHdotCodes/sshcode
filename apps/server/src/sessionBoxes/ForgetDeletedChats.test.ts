import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { type OrchestrationV2DomainEvent, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as ComposerSync from "../drafts/ComposerSync.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as BoxFaces from "./boxFaces.ts";
import { boxTitles } from "./boxNamerCache.ts";
import * as ChatControls from "./chatControls.ts";
import * as ChatTabs from "./chatTabs.ts";
import * as ForgetDeletedChats from "./ForgetDeletedChats.ts";

const CHATS = 40;
const chat = (index: number) => ThreadId.make(`chat-${index}`);
const range = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, index) => chat(from + index));
/** Deleted while the server runs, deleted before it started, and still there. */
const deletedNow = range(0, CHATS);
const deletedBefore = range(CHATS, 2 * CHATS);
const open = range(2 * CHATS, 2 * CHATS + 3);

const stores = Layer.mergeAll(
  BoxFaces.layer,
  ChatControls.layer,
  ChatTabs.layer,
  ComposerSync.layer,
);

/** How many chats each saved file still names. */
const savedChats = Effect.fn(function* (stateDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const counts: Record<string, number> = {};
  for (const file of [
    "box-faces.json",
    "chat-controls.json",
    "chat-tabs.json",
    "private-drafts/drafts.json",
  ]) {
    const text = yield* fs.readFileString(`${stateDir}/${file}`);
    counts[file] = new Set(text.match(/chat-\d+/gu)).size;
  }
  return counts;
});

it.live("what is kept for a chat beside the database goes with the chat", () =>
  Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const sql = yield* SqlClient.SqlClient;
    for (const [threadId, deletedAt] of [
      ...[...deletedNow, ...open].map((id) => [id, null] as const),
      ...deletedBefore.map((id) => [id, "2026-12-24T00:00:00.000Z"] as const),
    ])
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          created_at, updated_at, deleted_at, payload_json
        ) VALUES (
          ${threadId}, 'project', 'Chat', 'codex', 'full-access', 'default', '', '',
          ${deletedAt}, '{}'
        )
      `;

    const storesScope = yield* Scope.make();
    const built = yield* Layer.buildWithScope(stores, storesScope);
    const faces = Context.get(built, BoxFaces.BoxFaces);
    const controls = Context.get(built, ChatControls.ChatControls);
    const tabs = Context.get(built, ChatTabs.ChatTabs);
    const drafts = Context.get(built, ComposerSync.ComposerSync);
    const keep = (threadIds: ReadonlyArray<ThreadId>, tab: string) =>
      Effect.gen(function* () {
        for (const threadId of threadIds) {
          faces.set(threadId, "topic-mobile");
          controls.observeActivity(threadId, ["2026-12-24T12:00:00.000Z"]);
          controls.consumeSubagentNotice(threadId, true);
          tabs.fileByModel({ threadId, tab, title: "Chat", now: 1 });
          boxTitles.markByHand(threadId);
          yield* drafts.write({ target: threadId, text: `draft for ${threadId}`, base: "" });
        }
      });
    yield* keep(deletedNow, "Deleted now");
    yield* keep(deletedBefore, "Deleted before");
    yield* keep(open, "Open");

    // A tab goes with its last chat, which tells when each part is done.
    const gone = { now: yield* Deferred.make<void>(), before: yield* Deferred.make<void>() };
    tabs.subscribe(() => {
      const names = new Set(tabs.list().map((tab) => tab.name));
      if (!names.has("Deleted now")) Deferred.doneUnsafe(gone.now, Exit.void);
      if (!names.has("Deleted before")) Deferred.doneUnsafe(gone.before, Exit.void);
    });
    const events = deletedNow.map((threadId) => ({
      type: "thread.deleted",
      threadId,
      payload: {},
    }));
    yield* Layer.build(
      ForgetDeletedChats.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeedContext(built),
            Layer.mock(Orchestrator.OrchestratorV2)({
              streamDomainEvents: Stream.fromIterable(
                events as unknown as ReadonlyArray<OrchestrationV2DomainEvent>,
              ),
            }),
          ),
        ),
      ),
    );
    yield* Deferred.await(gone.now);
    yield* Deferred.await(gone.before);

    expect(boxTitles.byHand().filter((id) => id.startsWith("chat-"))).toEqual(open);
    yield* Scope.close(storesScope, Exit.void);
    expect(yield* savedChats(stateDir)).toEqual({
      "box-faces.json": open.length,
      "chat-controls.json": open.length,
      "chat-tabs.json": open.length,
      "private-drafts/drafts.json": open.length,
    });
  }).pipe(
    Effect.ensuring(Effect.sync(() => open.forEach((threadId) => boxTitles.clearByHand(threadId)))),
    Effect.provide(
      Layer.mergeAll(
        ServerConfig.layerTest(process.cwd(), { prefix: "forget-deleted-chats-" }),
        SqlitePersistence.layerMemory,
      ).pipe(Layer.provideMerge(NodeServices.layer)),
    ),
  ),
);
