import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  ProjectId,
  ProviderInstanceId,
  type ThreadLink,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { threadLinkEvent, withGuard, withThreadLinks } from "./ThreadLinks.ts";

// §13 L1: a rename, a visit or a model change built from a copy older than the links keeps
// threadLinks[0..3] and the chat's guard, on the in-memory projection and on the SQL one.

const layerSql = ProjectionStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory));
const at = DateTime.makeUnsafe("2026-11-29T12:00:00Z");
const instanceId = ProviderInstanceId.make("codex");
const ownerId = ThreadId.make("thread:projection:owner");

const thread: OrchestrationV2AppThread = {
  createdBy: "user",
  creationSource: "web",
  id: ownerId,
  projectId: ProjectId.make("project:projection"),
  title: "Owner",
  providerInstanceId: instanceId,
  modelSelection: { instanceId, model: "test-model" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: ownerId },
  forkedFrom: null,
  createdAt: at,
  updatedAt: at,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
};

const links: ReadonlyArray<ThreadLink> = ["b", "c", "d", "e"].map((peer, index) => ({
  id: CommandId.make(`00000000-0000-4000-8000-00000000000${index}`),
  anchorThreadId: ownerId,
  memberIds: [ownerId, ThreadId.make(`thread:projection:${peer}`)],
  workspace: { ownerThreadId: null, directory: null },
  waking: "unlimited",
  ...(index === 3 ? { chatOnlyWakes: 3, pausedAt: "2026-11-29T12:00:00.000Z" } : {}),
}));

const routine = (
  type: "thread.metadata-updated" | "thread.visited" | "thread.model-selection-updated",
  key: string,
  payload: OrchestrationV2AppThread,
): OrchestrationV2DomainEvent => ({
  id: EventId.make(`routine:${key}`),
  type,
  threadId: ownerId,
  occurredAt: at,
  payload,
});

it.effect.each([
  ["sql", layerSql],
  ["memory", ProjectionStore.layerMemory],
] as const)("%s: a stale routine update keeps all four links and the guard", ([, layer]) =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    yield* store.apply({
      id: EventId.make("created"),
      type: "thread.created",
      threadId: ownerId,
      occurredAt: at,
      payload: thread,
    });
    const linked = withGuard(withThreadLinks(thread, links), {
      chatOnlyWakes: 7,
      chatOnlySince: "2026-11-29T11:00:00.000Z",
    });
    yield* store.apply(threadLinkEvent("seed", linked, at));
    // Each built from the copy read before any link existed.
    yield* store.apply(
      routine("thread.metadata-updated", "rename", { ...thread, title: "Renamed" }),
    );
    yield* store.apply(routine("thread.visited", "visit", { ...thread, lastVisitedAt: at }));
    yield* store.apply(
      routine("thread.model-selection-updated", "model", {
        ...thread,
        modelSelection: { instanceId, model: "other-model" },
      }),
    );
    const stored = yield* store.getThread(ownerId);
    assert.equal(stored.modelSelection.model, "other-model");
    assert.deepEqual(stored.threadLinks, links);
    assert.deepEqual(stored.threadLink, links[0]);
    assert.deepEqual(stored.threadLinkGuard, {
      chatOnlyWakes: 7,
      chatOnlySince: "2026-11-29T11:00:00.000Z",
    });
    const shell = yield* store.getThreadShell(ownerId);
    assert.deepEqual(
      shell?.threadLinks?.map((entry) => entry.id),
      links.map((entry) => entry.id),
    );
    assert.equal(shell?.threadLinks?.[3]?.pausedAt, "2026-11-29T12:00:00.000Z");
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "SQL keeps a linked edit note through stale routine updates and does not revive a cleared one",
  () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      yield* store.apply({
        id: EventId.make("note-created"),
        type: "thread.created",
        threadId: ownerId,
        occurredAt: at,
        payload: thread,
      });
      const linkedEditNote = { editId: "edit", peer: "Peer", paths: ["fixture.txt"] };
      yield* store.apply(threadLinkEvent("set-edit-note", { ...thread, linkedEditNote }, at));
      yield* store.apply(routine("thread.visited", "before-note", thread));
      assert.deepEqual((yield* store.getThread(ownerId)).linkedEditNote, linkedEditNote);
      yield* store.apply(threadLinkEvent("clear-edit-note", thread, at));
      yield* store.apply(
        routine("thread.metadata-updated", "before-clear", { ...thread, linkedEditNote }),
      );
      assert.isUndefined((yield* store.getThread(ownerId)).linkedEditNote);
    }).pipe(Effect.provide(layerSql)),
);
