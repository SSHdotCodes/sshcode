import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  SECRET_REQUEST_TURN_ITEM_ID_PREFIX,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ThreadStreamItem,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { subscribeOrchestrationV2Thread } from "../ws.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EventLogCompaction from "./EventLogCompaction.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

const SOURCE = ThreadId.make("thread:fork-resume:source");
const FORK = ThreadId.make("thread:fork-resume:fork");
const CARD = TurnItemId.make(`${SECRET_REQUEST_TURN_ITEM_ID_PREFIX}fork-resume`);

const database = SqlitePersistence.layerMemory;
const runtime = Layer.mergeAll(
  ProjectionStore.layer.pipe(Layer.provide(database)),
  OrchestrationEventStore.layer.pipe(Layer.provide(database)),
  EventLogCompaction.layerCursorMemory(),
  ProviderReplayHarness.layerWithRegistry(
    { name: "fork-inherited-resume" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: database, runEffectWorker: false },
  ),
);
const management = Layer.unwrap(
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    return Layer.mock(ThreadManagementService.ThreadManagementService)({
      ensureLegacyTranscript: () => Effect.void,
      getThreadRecords: orchestrator.getThreadRecords,
      getThreadShell: orchestrator.getThreadShell,
      getThreadSnapshot: orchestrator.getThreadSnapshot,
      streamStoredEventsFrom: orchestrator.streamStoredEventsFrom,
    });
  }),
);

/** What the fork's card says in the first frames a reopened client receives. */
const reopen = (afterSequence?: number) =>
  subscribeOrchestrationV2Thread({
    threadId: FORK,
    requestCompletionMarker: true,
    ...(afterSequence === undefined ? {} : { afterSequence }),
  }).pipe(
    Effect.flatMap((stream) =>
      stream.pipe(
        Stream.takeUntil((item) => item.kind === "synchronized" || item.kind === "snapshot"),
        Stream.runCollect,
      ),
    ),
    Effect.map((items) => {
      const frames = Array.from(items);
      const snapshot = frames.find((item) => item.kind === "snapshot");
      return {
        frames: frames.map((item: OrchestrationV2ThreadStreamItem) => {
          if (item.kind !== "snapshot") return item.kind;
          const card = item.projection.visibleTurnItems.find((row) => row.sourceItemId === CARD);
          return card?.item.type === "secret_request"
            ? `snapshot:${card.visibility}:${card.item.secretStatus}`
            : "snapshot:no-card";
        }),
        cursor: snapshot?.kind === "snapshot" ? snapshot.snapshotSequence : afterSequence,
      };
    }),
  );

it.effect("a fork reopened after its original card was answered shows the answer", () =>
  Effect.gen(function* () {
    const engine = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const events = yield* OrchestrationEventStore.OrchestrationEventStore;
    yield* engine.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create"),
      threadId: SOURCE,
      projectId: ProjectId.make("project:fork-resume"),
      title: "Source",
      modelSelection: { instanceId, model: "gpt-5.1-codex" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* engine.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("start"),
      threadId: SOURCE,
      messageId: MessageId.make("start"),
      text: "Work",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const run = (yield* projections.getThreadRecords(SOURCE, ["runs"])).runs[0]!;
    const record = {
      type: "secret_request.record" as const,
      threadId: SOURCE,
      runId: run.id,
      nodeId: run.rootNodeId!,
      turnItemId: CARD,
      label: "API key",
      reason: "Needed later",
    };
    yield* engine.dispatch({
      ...record,
      commandId: CommandId.make("ask"),
      secretStatus: "pending",
    });
    // The card outlives its turn: the user can still answer after it stops.
    yield* engine.dispatch({
      type: "run.interrupt",
      commandId: CommandId.make("interrupt"),
      threadId: SOURCE,
      runId: run.id,
    });
    yield* engine.dispatch({
      type: "thread.fork",
      commandId: CommandId.make("fork"),
      sourceThreadId: SOURCE,
      targetThreadId: FORK,
      sourcePoint: { type: "run", runId: run.id },
      createdBy: "user",
      creationSource: "web",
    });
    // A client that opened the fork now keeps this snapshot and its cursor.
    const opened = yield* engine.getThreadSnapshot(FORK);
    const cursor = yield* events.latestAgentSequence(FORK);
    assert.equal(opened.snapshotSequence, cursor);
    assert.deepEqual((yield* reopen()).frames, ["snapshot:inherited:pending"]);
    assert.deepEqual((yield* reopen(cursor)).frames, ["synchronized"]);

    yield* engine.dispatch({
      ...record,
      commandId: CommandId.make("answer"),
      secretStatus: "saved",
    });

    assert.deepEqual((yield* reopen()).frames, ["snapshot:inherited:saved"]);
    // A reload restores the cached fork and resumes from its cursor.
    const reloaded = yield* reopen(cursor);
    assert.deepEqual(reloaded.frames, ["snapshot:inherited:saved"]);
    // That snapshot's cursor covers the answer, so the next resume is a no-op again,
    // and the source's later turns, past the fork point, don't resend the fork.
    assert.isAbove(reloaded.cursor!, cursor);
    yield* engine.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("later"),
      threadId: SOURCE,
      messageId: MessageId.make("later"),
      text: "More work in the original",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    assert.deepEqual((yield* reopen(reloaded.cursor)).frames, ["synchronized"]);
    // Past the fork's own events, only a change it inherits is a position a client could hold.
    // Any other cursor (an older or replaced database) gets fresh data.
    const foreign = yield* events.latestAgentSequence(SOURCE);
    assert.isAbove(foreign, reloaded.cursor!);
    for (const position of [foreign, reloaded.cursor! - 1, reloaded.cursor! + 1_000]) {
      assert.deepEqual((yield* reopen(position)).frames, ["snapshot:inherited:saved"]);
    }
  }).pipe(Effect.provide(management.pipe(Layer.provideMerge(runtime)))),
);
