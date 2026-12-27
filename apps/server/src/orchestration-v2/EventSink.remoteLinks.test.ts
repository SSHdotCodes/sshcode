import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  type OrchestrationV2AppThread,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type ThreadLink,
  TurnItemId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Statement from "effect/sql/Statement";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const layerTest = EventSink.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      EventStore.layer,
      ProjectionStore.layer,
      EffectOutbox.layer,
      IdAllocator.layer,
    ).pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
  ),
);
const instanceId = ProviderInstanceId.make("codex");
const linkId = CommandId.make("00000000-0000-4000-8000-000000000001");

const chat = (name: string, now: DateTime.Utc): OrchestrationV2AppThread => {
  const id = ThreadId.make(`thread:${name}`);
  return {
    createdBy: "user",
    creationSource: "web",
    id,
    projectId: ProjectId.make("project:links"),
    title: name,
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model: "test-model" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
};

it.effect("finds the chats with links to other computers without reading the rest", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const linked = chat("linked", now);
    for (const thread of [linked, chat("plain", now)])
      yield* sink.write({
        events: [
          {
            id: EventId.make(`created:${thread.id}`),
            type: "thread.created",
            threadId: thread.id,
            occurredAt: now,
            payload: thread,
          },
        ],
      });

    let reads = 0;
    const links = sink.remoteLinkThreads.pipe(
      Effect.provideService(Statement.CurrentTransformer, (statement) => {
        reads += 1;
        return Effect.succeed(statement);
      }),
    );
    assert.deepEqual(yield* links, []);
    assert.equal(reads, 0);

    const link: ThreadLink = {
      id: linkId,
      anchorThreadId: linked.id,
      memberIds: [linked.id],
      workspace: { ownerThreadId: null, directory: null },
      waking: "unlimited",
      remote: {
        role: "dialer",
        audience: "own",
        peerName: "Other computer",
        peerWorking: false,
        policy: { incoming: "deliver", folder: "read", showModel: true },
        state: "active",
      },
    };
    yield* sink.changeRemoteLink({
      key: "link",
      threadId: linked.id,
      change: (thread) => Effect.succeed({ thread: { ...thread, threadLinks: [link] } }),
    });
    assert.deepEqual(yield* links, [{ threadId: linked.id, linkId }]);
    assert.equal(reads, 1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("held messages of a paused link do not keep back those of another link", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const target = chat("target", now);
    const link = (sender: OrchestrationV2AppThread, pausedAt?: string): ThreadLink => ({
      id: CommandId.make(`link:${sender.title}`),
      anchorThreadId: target.id,
      memberIds: [target.id, sender.id],
      workspace: { ownerThreadId: null, directory: null },
      waking: "unlimited",
      ...(pausedAt === undefined ? {} : { pausedAt }),
    });
    const paused = chat("paused", now);
    const open = chat("open", now);
    const links = [link(paused, DateTime.formatIso(now)), link(open)];
    for (const thread of [target, paused, open])
      yield* sink.write({
        events: [
          {
            id: EventId.make(`created:${thread.id}`),
            type: "thread.created",
            threadId: thread.id,
            occurredAt: now,
            payload: thread,
          },
        ],
      });
    for (const [thread, threadLinks] of [
      [target, links],
      [paused, links.slice(0, 1)],
      [open, links.slice(1)],
    ] as const)
      yield* sink.changeRemoteLink({
        key: "link",
        threadId: thread.id,
        change: (stored) => Effect.succeed({ thread: { ...stored, threadLinks } }),
      });
    const hold = (ordinal: number, sender: OrchestrationV2AppThread) => {
      const runId = RunId.make(`run:${ordinal}`);
      const messageId = MessageId.make(`message:${ordinal}`);
      const event = { threadId: target.id, runId, occurredAt: now };
      return sink.write({
        events: [
          {
            ...event,
            id: EventId.make(`run:${ordinal}`),
            type: "run.created",
            payload: {
              id: runId,
              threadId: target.id,
              ordinal,
              providerInstanceId: instanceId,
              modelSelection: target.modelSelection,
              providerThreadId: null,
              userMessageId: messageId,
              rootNodeId: null,
              activeAttemptId: null,
              status: "queued",
              requestedAt: now,
              startedAt: null,
              completedAt: null,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
          {
            ...event,
            id: EventId.make(`message:${ordinal}`),
            type: "message.updated",
            payload: {
              createdBy: "agent",
              creationSource: "mcp",
              id: messageId,
              threadId: target.id,
              runId,
              nodeId: null,
              role: "user",
              text: `From ${sender.title}`,
              attachments: [],
              streaming: false,
              createdAt: now,
              updatedAt: now,
              senderThreadId: sender.id,
              linkedPeer: {
                linkId: CommandId.make(`link:${sender.title}`),
                title: sender.title,
                providerInstanceId: instanceId,
                quiet: true,
              },
            },
          },
        ],
      });
    };
    for (let ordinal = 1; ordinal <= 8; ordinal++) yield* hold(ordinal, paused);
    for (let ordinal = 9; ordinal <= 18; ordinal++) yield* hold(ordinal, open);

    // As many as one turn takes, oldest first.
    assert.deepEqual(
      (yield* sink.readQuietPeerMessages(target.id)).map(({ runId }) => runId),
      [9, 10, 11, 12, 13, 14, 15, 16].map((ordinal) => RunId.make(`run:${ordinal}`)),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("what a linked chat was told is noted again when its message is sent once more", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const thread = chat("resent", now);
    yield* sink.write({
      events: [
        {
          id: EventId.make("created"),
          type: "thread.created",
          threadId: thread.id,
          occurredAt: now,
          payload: thread,
        },
      ],
    });
    const link: ThreadLink = {
      id: linkId,
      anchorThreadId: thread.id,
      memberIds: [thread.id, ThreadId.make("peer")],
      workspace: { ownerThreadId: null, directory: null },
      waking: "unlimited",
    };
    yield* sink.changeRemoteLink({
      key: "link",
      threadId: thread.id,
      change: (stored) => Effect.succeed({ thread: { ...stored, threadLinks: [link] } }),
    });
    // The other chat got a new title between the two tries.
    for (const key of ["old title", "new title"]) {
      yield* sink.acknowledgeThreadLink({
        threadId: thread.id,
        messageId: MessageId.make("resent"),
        receipts: [{ linkId, key }],
      });
      assert.equal(
        (yield* sink.readLinkThread(thread.id))?.threadLinks?.[0]?.awarenessReceipt,
        key,
      );
    }
    // Both this delivery and the next one are dropped before the agent reads them.
    const delivery = {
      threadId: thread.id,
      messageId: MessageId.make("resent"),
      receipts: [{ linkId, key: "new title" }],
    };
    yield* sink.returnThreadLink(delivery);
    yield* sink.acknowledgeThreadLink(delivery);
    yield* sink.returnThreadLink(delivery);
    assert.isUndefined((yield* sink.readLinkThread(thread.id))?.threadLinks?.[0]?.awarenessReceipt);
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "a steer only records receipts it newly acknowledged, and prunes steers already read",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const thread = chat("steer-receipts", now);
      const otherLinkId = CommandId.make("00000000-0000-4000-8000-000000000002");
      const runId = RunId.make("run:busy");
      yield* sink.write({
        events: [
          {
            id: EventId.make("created"),
            type: "thread.created",
            threadId: thread.id,
            occurredAt: now,
            payload: thread,
          },
        ],
      });
      const linkA: ThreadLink = {
        id: linkId,
        anchorThreadId: thread.id,
        memberIds: [thread.id, ThreadId.make("peer-a")],
        workspace: { ownerThreadId: null, directory: null },
        waking: "unlimited",
      };
      const linkB: ThreadLink = {
        id: otherLinkId,
        anchorThreadId: thread.id,
        memberIds: [thread.id, ThreadId.make("peer-b")],
        workspace: { ownerThreadId: null, directory: null },
        waking: "unlimited",
      };
      yield* sink.changeRemoteLink({
        key: "links",
        threadId: thread.id,
        change: (stored) => Effect.succeed({ thread: { ...stored, threadLinks: [linkA, linkB] } }),
      });

      // First steer acknowledges link A, and is read by the agent.
      const steer1 = MessageId.make("steer-1");
      yield* sink.acknowledgeThreadLink({
        threadId: thread.id,
        messageId: MessageId.make("steer:steer-1"),
        receipts: [{ linkId, key: "peer-a-v1" }],
        steer: { runId, steerId: steer1 },
      });
      yield* sink.write({
        events: [
          {
            id: EventId.make("steer-1-read"),
            type: "turn-item.updated",
            threadId: thread.id,
            runId,
            occurredAt: now,
            payload: {
              id: TurnItemId.make("item:steer-1"),
              threadId: thread.id,
              runId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "completed",
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "user_message",
              messageId: steer1,
              text: "first steer",
              inputIntent: "steer",
              attachments: [],
              createdBy: "agent",
              creationSource: "mcp",
            },
          },
        ],
      });

      // A racing second steer passes both link A (already acknowledged!) and link B (new).
      const steer2 = MessageId.make("steer-2");
      yield* sink.acknowledgeThreadLink({
        threadId: thread.id,
        messageId: MessageId.make("steer:steer-2"),
        receipts: [
          { linkId, key: "peer-a-v1" },
          { linkId: otherLinkId, key: "peer-b-v1" },
        ],
        steer: { runId, steerId: steer2 },
      });

      const saved = (yield* sink.readLinkThread(thread.id))?.linkedSteerNotes;
      // steer-1 was already completed so it is pruned; steer-2 only owns link B.
      assert.deepEqual(saved, [
        { runId, steerId: steer2, receipts: [{ linkId: otherLinkId, key: "peer-b-v1" }] },
      ]);

      // Returning unread steer-2 must not clear link A's already-read receipt.
      yield* sink.returnThreadLink({
        threadId: thread.id,
        messageId: steer2,
        settleSteer: steer2,
        receipts: saved![0]!.receipts,
      });
      const after = yield* sink.readLinkThread(thread.id);
      assert.equal(after?.threadLinks?.[0]?.awarenessReceipt, "peer-a-v1");
      assert.isUndefined(after?.threadLinks?.[1]?.awarenessReceipt);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("reading one of 33 pending steers only consumes its own linked edit", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const thread = chat("busy", now);
    const runId = RunId.make("run:busy");
    yield* sink.write({
      events: [
        {
          id: EventId.make("created"),
          type: "thread.created",
          threadId: thread.id,
          occurredAt: now,
          payload: thread,
        },
      ],
    });
    const steer = (i: number) => MessageId.make(`steer-${i}`);
    for (let i = 0; i < 33; i++) {
      const editId = `edit-${i}`;
      yield* sink.changeRemoteLink({
        key: editId,
        threadId: thread.id,
        change: (stored) =>
          Effect.succeed({
            thread: { ...stored, linkedEditNote: { editId, peer: "Peer", paths: [`${i}.txt`] } },
          }),
      });
      yield* sink.acknowledgeThreadLink({
        threadId: thread.id,
        messageId: steer(i),
        steer: { runId, steerId: steer(i) },
        linkedEditNoteId: editId,
      });
    }
    // The provider read the second steer, but missed the first.
    for (const note of (yield* sink.readLinkThread(thread.id))!.linkedSteerNotes!) {
      if (note.steerId !== steer(0) && note.steerId !== steer(1)) continue;
      yield* sink.returnThreadLink({
        threadId: thread.id,
        messageId: note.steerId,
        settleSteer: note.steerId,
        ...(note.steerId === steer(0) ? { linkedEditNote: note.linkedEditNote! } : {}),
      });
    }
    assert.deepEqual((yield* sink.readLinkThread(thread.id))?.linkedEditNote?.paths, ["0.txt"]);
  }).pipe(Effect.provide(layerTest)),
);
