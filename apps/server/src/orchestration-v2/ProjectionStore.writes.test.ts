// @effect-diagnostics nodeBuiltinImport:off -- Reads the statements that reach SQLite.
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2Run,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";

import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import { nodePayloadSql, shortenNodePayloads, shortNodePayloadSql } from "./nodePayload.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";

const layerTest = EventSink.layer.pipe(
  Layer.provideMerge(EventStore.layerFromOrchestrationEventStore),
  Layer.provideMerge(ProjectionStore.layer),
  Layer.provideMerge(OrchestrationEventStore.layer),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(NodeServices.layer),
);

type Item = Extract<OrchestrationV2DomainEvent, { readonly type: "turn-item.updated" }>["payload"];
type Message = Extract<OrchestrationV2DomainEvent, { readonly type: "message.updated" }>["payload"];

const at = (second: number) => DateTime.makeUnsafe(1_790_000_000_000 + second * 1000);
const threadId = ThreadId.make("thread:writes");

const item = (step: number, fields: Record<string, unknown> = {}) =>
  ({
    id: TurnItemId.make("item:streamed"),
    threadId,
    runId: RunId.make("run:one"),
    nodeId: NodeId.make("node:streamed"),
    providerThreadId: null,
    providerTurnId: ProviderTurnId.make("turn:one"),
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "running",
    title: null,
    startedAt: at(0),
    completedAt: null,
    updatedAt: at(step),
    type: "command_execution",
    input: "ls",
    output: `line ${step}`,
    ...fields,
  }) as Item;

const node = (step: number, fields: Partial<OrchestrationV2ExecutionNode> = {}) =>
  ({
    id: NodeId.make("node:streamed"),
    threadId,
    runId: RunId.make("run:one"),
    parentNodeId: NodeId.make("node:root"),
    rootNodeId: NodeId.make("node:root"),
    kind: "tool_call",
    status: step > 1 ? "completed" : "running",
    countsForRun: false,
    providerThreadId: null,
    providerTurnId: ProviderTurnId.make("turn:one"),
    nativeItemRef: null,
    runtimeRequestId: null,
    checkpointScopeId: null,
    startedAt: at(0),
    completedAt: step > 1 ? at(step) : null,
    ...fields,
  }) satisfies OrchestrationV2ExecutionNode;

const message = (step: number, fields: Partial<Message> = {}) =>
  ({
    id: MessageId.make("message:streamed"),
    threadId,
    runId: RunId.make("run:one"),
    nodeId: NodeId.make("node:streamed"),
    role: "assistant",
    text: `text ${step} "quoted" \u2028`,
    attachments: [],
    streaming: step < 2,
    createdBy: "agent",
    creationSource: "provider",
    createdAt: at(0),
    updatedAt: at(step),
    ...fields,
  }) as Message;

let eventNumber = 0;
const envelope = () => ({
  id: EventId.make(`event:writes:${(eventNumber += 1)}`),
  threadId,
  occurredAt: at(eventNumber),
});
const itemEvent = (payload: Item): OrchestrationV2DomainEvent => ({
  ...envelope(),
  type: "turn-item.updated",
  payload,
});
const nodeEvent = (payload: OrchestrationV2ExecutionNode): OrchestrationV2DomainEvent => ({
  ...envelope(),
  type: "node.updated",
  payload,
});
const messageEvent = (payload: Message): OrchestrationV2DomainEvent => ({
  ...envelope(),
  type: "message.updated",
  payload,
});

const storedRows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return {
    items: yield* sql`SELECT * FROM orchestration_v2_projection_turn_items ORDER BY turn_item_id`,
    nodes: yield* sql`SELECT * FROM orchestration_v2_projection_nodes ORDER BY node_id`,
    messages: yield* sql`SELECT * FROM orchestration_v2_projection_messages ORDER BY message_id`,
  };
});

/** Applies the events one by one to an empty database and returns the rows they leave. */
const rowsAfter = (events: ReadonlyArray<OrchestrationV2DomainEvent>) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    yield* Effect.forEach(events, projections.apply, { discard: true });
    return yield* storedRows;
  }).pipe(Effect.provide(layerTest));

it.effect("leaves the same rows after many updates as after the last one alone", () =>
  Effect.gen(function* () {
    // Every column an update can carry, also the ones that place the row in its chat.
    const last = {
      item: item(5, {
        runId: RunId.make("run:two"),
        nodeId: NodeId.make("node:moved"),
        providerTurnId: null,
        parentItemId: TurnItemId.make("item:parent"),
        ordinal: 7,
        status: "completed",
        completedAt: at(5),
      }),
      node: node(5, {
        runId: null,
        parentNodeId: null,
        rootNodeId: NodeId.make("node:other-root"),
        providerTurnId: null,
        kind: "system",
      }),
      message: message(5, { runId: null, nodeId: null, createdAt: at(1) }),
    };
    const streamed = [0, 1, 2, 3].flatMap((step) => [
      itemEvent(item(step)),
      nodeEvent(node(step)),
      messageEvent(message(step)),
    ]);
    const final = [itemEvent(last.item), nodeEvent(last.node), messageEvent(last.message)];
    const rows = yield* rowsAfter([...streamed, ...final]);
    assert.deepEqual(rows, yield* rowsAfter(final));
    assert.equal(rows.items[0]?.["run_id"], "run:two");
    assert.equal(rows.items[0]?.["ordinal"], 7);
    assert.isNull(rows.nodes[0]?.["parent_node_id"]);
    assert.isNull(rows.messages[0]?.["run_id"]);
    // Only the running text changed: the in-place update alone gives the same rows as well.
    assert.deepEqual(yield* rowsAfter(streamed), yield* rowsAfter(streamed.slice(-3)));
  }),
);

it.effect("updates a running item in place, naming no column its indexes sort by", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const events = [itemEvent, nodeEvent, messageEvent] as const;
    yield* projections.apply(events[0](item(0)));
    yield* projections.apply(events[1](node(0)));
    yield* projections.apply(events[2](message(0)));
    const written: Array<string> = [];
    const probe = new NodeSqlite.DatabaseSync(":memory:");
    const prototype = Object.getPrototypeOf(probe.prepare("SELECT 1"));
    probe.close();
    for (const method of ["run", "get", "all"] as const) {
      const original = prototype[method];
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          prototype[method] = original;
        }),
      );
      prototype[method] = function noting(
        this: NodeSqlite.StatementSync,
        ...params: ReadonlyArray<unknown>
      ) {
        if (!this.sourceSQL.includes("orchestration_v2_projection_threads"))
          written.push(this.sourceSQL);
        return original.apply(this, params);
      };
    }
    yield* projections.apply(events[0](item(1)));
    yield* projections.apply(events[1](node(1)));
    yield* projections.apply(events[2](message(1)));
    assert.lengthOf(written, 3);
    for (const text of written) {
      const [assignments = ""] = text.split("WHERE");
      assert.match(text.trim(), /^UPDATE/);
      assert.notMatch(assignments, /\b(?:thread_id|run_id|node_id|parent_node_id|ordinal) =/);
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("stores a row again after the transaction that first stored it was rolled back", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* projections.apply(itemEvent(item(0)));
          yield* projections.apply(nodeEvent(node(0)));
          yield* projections.apply(messageEvent(message(0)));
          return yield* Effect.fail("undo");
        }),
      )
      .pipe(Effect.flip);
    assert.deepEqual(yield* storedRows, { items: [], nodes: [], messages: [] });

    yield* projections.apply(itemEvent(item(1)));
    yield* projections.apply(nodeEvent(node(1)));
    yield* projections.apply(messageEvent(message(1)));
    const rows = yield* storedRows;
    assert.lengthOf(rows.items, 1);
    assert.lengthOf(rows.nodes, 1);
    assert.lengthOf(rows.messages, 1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("keeps the list of open secret requests while a request is updated in place", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const request = (step: number, status: string) =>
      itemEvent(
        item(step, {
          type: "secret_request",
          status,
          reason: "test",
          label: "Key",
          secretStatus: status === "waiting" ? "pending" : "saved",
        }),
      );
    const open = sql`SELECT turn_item_id FROM orchestration_v2_pending_secret_requests`;
    const apply = (event: OrchestrationV2DomainEvent) =>
      projections.apply(event).pipe(Effect.andThen(open));
    assert.lengthOf(yield* apply(request(0, "waiting")), 1);
    assert.lengthOf(yield* apply(request(1, "waiting")), 1);
    assert.lengthOf(yield* apply(request(2, "completed")), 0);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("stores the same payload text in the event log and in the projection", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const sink = yield* EventSink.EventSinkV2;
    const payloads = [0, 1, 2].map((step) => [item(step), node(step), message(step)] as const);
    for (const [nextItem, nextNode, nextMessage] of payloads)
      yield* sink.write({
        events: [itemEvent(nextItem), nodeEvent(nextNode), messageEvent(nextMessage)],
      });
    const rows = yield* sql<{ readonly event_type: string; readonly payload_json: string }>`
      SELECT event_type, payload_json FROM orchestration_events ORDER BY sequence DESC LIMIT 3
    `;
    const logged = Object.fromEntries(rows.map((row) => [row.event_type, row.payload_json]));
    const stored = yield* storedRows;
    assert.equal(stored.items[0]?.["payload_json"], logged["turn-item.updated"]);
    // Whole, so the release before this one still reads it (STORES_SHORT_NODES).
    assert.equal(stored.nodes[0]?.["payload_json"], logged["node.updated"]);
    const nodeText = yield* sql<{ readonly payload: string }>`
      SELECT ${sql.literal(nodePayloadSql())} AS payload FROM orchestration_v2_projection_nodes
    `;
    assert.equal(nodeText[0]?.payload, logged["node.updated"]);
    assert.equal(stored.messages[0]?.["payload_json"], logged["message.updated"]);
    // A payload applied without going through the log is encoded as it is now, not as it was.
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    yield* projections.apply(messageEvent({ ...payloads[2]![2], text: "changed" }));
    assert.include(String((yield* storedRows).messages[0]?.["payload_json"]), '"text":"changed"');
  }).pipe(Effect.provide(layerTest)),
);

it.effect("keeps a subagent's whole prompt in its chat though the log stores it once", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const sink = yield* EventSink.EventSinkV2;
    const subagent = (step: number) =>
      itemEvent(
        item(step, {
          type: "subagent",
          subagentId: NodeId.make("node:child"),
          origin: "app_owned",
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          childThreadId: ThreadId.make("thread:child"),
          prompt: "Look into it",
          result: null,
          input: undefined,
          output: undefined,
        }),
      );
    for (const step of [0, 1, 2]) yield* sink.write({ events: [subagent(step)] });
    const prompts = yield* sql<{ readonly logged: string; readonly anchor: number | null }>`
      SELECT json_extract(payload_json, '$.prompt') AS logged,
        json_extract(payload_json, '$.promptSequence') AS anchor
      FROM orchestration_events ORDER BY sequence
    `;
    assert.deepEqual(prompts, [
      { logged: "Look into it", anchor: null },
      { logged: "", anchor: 1 },
      { logged: "", anchor: 1 },
    ]);
    const [row] = (yield* storedRows).items;
    const payload = JSON.parse(String(row?.["payload_json"]));
    assert.equal(payload.prompt, "Look into it");
    assert.notProperty(payload, "promptSequence");
  }).pipe(Effect.provide(layerTest)),
);

const created = (id: string, title: string): OrchestrationV2DomainEvent => ({
  ...envelope(),
  threadId: ThreadId.make(id),
  type: "thread.created",
  payload: {
    id: ThreadId.make(id),
    projectId: ProjectId.make("project:writes"),
    title,
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: ThreadId.make(id),
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    createdAt: at(0),
    updatedAt: at(0),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: at(0),
    deletedAt: null,
  },
});

it.effect("one activity time shared by several events only writes the chat row once", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    yield* projections.apply(created(threadId, "Activity"));
    yield* sql`CREATE TEMP TABLE touches (stamp TEXT)`;
    yield* sql`
      CREATE TEMP TRIGGER count_touches AFTER UPDATE ON orchestration_v2_projection_threads
      BEGIN
        INSERT INTO touches VALUES (new.updated_at);
      END
    `;
    yield* projections.apply({ ...nodeEvent(node(2)), occurredAt: at(2) });
    yield* projections.apply({ ...itemEvent(item(2)), occurredAt: at(2) });
    // A clock moving back still wins in event order.
    yield* projections.apply({ ...messageEvent(message(1)), occurredAt: at(1) });
    const rows = yield* sql<{ stamp: string }>`SELECT stamp FROM touches ORDER BY rowid`;
    assert.deepEqual(
      rows.map((row) => row.stamp),
      [DateTime.formatIso(at(2)), DateTime.formatIso(at(1))],
    );
    assert.deepEqual((yield* projections.getThread(threadId)).updatedAt, at(1));
    yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = json_remove(payload_json, '$.updatedAt')`;
    yield* projections.apply({ ...itemEvent(item(1)), occurredAt: at(1) });
    assert.deepEqual((yield* projections.getThread(threadId)).updatedAt, at(1));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("repeating a session after attaching it leaves the row alone until it changes", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const session = {
      id: ProviderSessionId.make("session:writes"),
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      status: "ready" as const,
      cwd: "/workspace",
      model: "test-model",
      capabilities: CodexProviderCapabilitiesV2,
      createdAt: at(0),
      updatedAt: at(0),
      lastError: null,
    };
    yield* projections.apply({
      ...envelope(),
      type: "provider-session.attached",
      payload: session,
    });
    const changes = sql`SELECT total_changes() AS n`;
    const before = yield* changes;
    yield* projections.apply({ ...envelope(), type: "provider-session.updated", payload: session });
    assert.deepEqual(yield* changes, before);
    // The payload can change within the same millisecond, as can the chat using it.
    const moved = { ...session, cwd: "/next" };
    yield* projections.apply({ ...envelope(), type: "provider-session.updated", payload: moved });
    const read = sql`
      SELECT thread_id, json_extract(payload_json, '$.cwd') AS cwd
      FROM orchestration_v2_projection_provider_sessions
    `;
    assert.deepEqual(yield* read, [{ thread_id: threadId, cwd: "/next" }]);
    const other = ThreadId.make("other");
    yield* projections.apply({
      ...envelope(),
      threadId: other,
      type: "provider-session.attached",
      payload: moved,
    });
    assert.deepEqual(yield* read, [{ thread_id: other, cwd: "/next" }]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("only a new provider binding rewrites its ownership indexes", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const initial = {
      id: ProviderThreadId.make("provider:one"),
      appThreadId: threadId,
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      providerSessionId: null,
      ownerNodeId: null,
      nativeThreadRef: null,
      nativeConversationHeadRef: null,
      status: "idle" as const,
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      createdAt: at(0),
      updatedAt: at(0),
    };
    yield* projections.apply({ ...envelope(), type: "provider-thread.updated", payload: initial });
    yield* sql`CREATE TEMP TABLE bindings (session TEXT)`;
    yield* sql`
      CREATE TEMP TRIGGER note_binding AFTER UPDATE OF thread_id, owner_node_id, provider_session_id
      ON orchestration_v2_projection_provider_threads
      BEGIN
        INSERT INTO bindings VALUES (new.provider_session_id);
      END
    `;
    const active = { ...initial, status: "active" as const, lastRunOrdinal: 2, updatedAt: at(1) };
    yield* projections.apply({ ...envelope(), type: "provider-thread.updated", payload: active });
    const read = sql`
      SELECT status, last_run_ordinal, provider_session_id
      FROM orchestration_v2_projection_provider_threads
    `;
    assert.deepEqual(yield* read, [
      { status: "active", last_run_ordinal: 2, provider_session_id: null },
    ]);
    const session = ProviderSessionId.make("session:next");
    yield* projections.apply({
      ...envelope(),
      type: "provider-thread.updated",
      payload: { ...active, providerSessionId: session },
    });
    assert.deepEqual(yield* read, [
      { status: "active", last_run_ordinal: 2, provider_session_id: session },
    ]);
    assert.deepEqual(yield* sql`SELECT * FROM bindings`, [{ session }]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("lists every chat as stored now, however its row was changed", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    yield* sink.write({ events: [created("chat:a", "First"), created("chat:b", "Second")] });
    const titles = Effect.gen(function* () {
      const list = yield* projections.getShellSnapshot();
      const sweep = yield* projections.getSettlementCandidates();
      // The sweep's rows carry the whole chat; their type names only what the sweep uses.
      const sorted = (threads: ReadonlyArray<object>) =>
        threads.map((thread) => ("title" in thread ? String(thread.title) : "")).toSorted();
      assert.deepEqual(sorted(sweep), sorted(list.threads));
      return sorted(list.threads);
    });
    const rename = (title: string) => sql`
      UPDATE orchestration_v2_projection_threads
      SET title = ${title}, payload_json = json_set(payload_json, '$.title', ${title})
      WHERE thread_id = 'chat:a'
    `;
    assert.deepEqual(yield* titles, ["First", "Second"]);
    assert.deepEqual(yield* titles, ["First", "Second"]);
    // An import or a repair writes the row without telling the store.
    yield* rename("Imported");
    assert.deepEqual(yield* titles, ["Imported", "Second"]);
    // Read inside a transaction that is then undone.
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* rename("Undone");
          assert.deepEqual(yield* titles, ["Second", "Undone"]);
          return yield* Effect.fail("undo");
        }),
      )
      .pipe(Effect.flip);
    assert.deepEqual(yield* titles, ["Imported", "Second"]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("reads a node stored in its short form exactly as one stored whole", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const nodes = [
      node(1),
      node(3, {
        id: NodeId.make('node:"quoted" \\ \u2028 ünï 🙂'),
        runId: null,
        parentNodeId: null,
        providerTurnId: null,
        kind: "root_turn",
        status: "waiting",
        countsForRun: true,
        nativeItemRef: {
          driver: ProviderDriverKind.make("codex"),
          nativeId: 'native "id" \n 🙂',
          strength: "strong",
        },
        startedAt: null,
      }),
    ];
    yield* Effect.forEach(
      [created(threadId, "Nodes"), ...nodes.map(nodeEvent)],
      projections.apply,
      { discard: true },
    );
    const payloads = sql<{ readonly payload: string }>`
      SELECT ${sql.literal(nodePayloadSql())} AS payload
      FROM orchestration_v2_projection_nodes ORDER BY node_id
    `;
    const storedPayloads = sql<{ readonly payload_json: string }>`
      SELECT payload_json FROM orchestration_v2_projection_nodes
    `;
    const read = projections.getThreadRecords(threadId, ["nodes"]);
    // Stored short here, whichever form this release writes (STORES_SHORT_NODES).
    yield* sql`UPDATE orchestration_v2_projection_nodes SET payload_json = ${sql.literal(shortNodePayloadSql("payload_json"))}`;
    const short = { payloads: yield* payloads, read: yield* read };
    assert.lengthOf(short.read.nodes, 2);
    for (const row of yield* storedPayloads)
      assert.deepEqual(Object.keys(JSON.parse(row.payload_json)), [
        "countsForRun",
        "nativeItemRef",
      ]);

    // Stored whole, then shortened in the background.
    yield* sql`UPDATE orchestration_v2_projection_nodes SET payload_json = ${sql.literal(nodePayloadSql())}`;
    for (const row of yield* storedPayloads) assert.include(row.payload_json, '"threadId"');
    assert.deepEqual({ payloads: yield* payloads, read: yield* read }, short);
    for (const entry of nodes) assert.isTrue(yield* projections.isNodeStored(entry));
    const saved: number[] = [];
    const shorten = shortenNodePayloads({
      afterRowId: 0,
      saveShortenedThrough: (rowId) => Effect.sync(() => saved.push(rowId)),
    });
    const rowIds = sql<object>`
      SELECT rowid AS row_id, * FROM orchestration_v2_projection_nodes ORDER BY rowid
    `.pipe(Effect.map((rows) => rows.map((row) => ({ ...row, payload_json: null }))));
    const before = yield* rowIds;
    assert.equal(yield* shorten, 2);
    assert.deepEqual(yield* rowIds, before);
    assert.deepEqual(saved, [2]);
    assert.equal(yield* shorten, 0);
    for (const row of yield* storedPayloads) assert.notInclude(row.payload_json, '"threadId"');
    assert.deepEqual({ payloads: yield* payloads, read: yield* read }, short);
    for (const entry of nodes) assert.isTrue(yield* projections.isNodeStored(entry));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a new or ended node is told apart from the stored one without its JSON", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    yield* projections.apply(created(threadId, "Nodes"));
    yield* projections.apply(nodeEvent(node(1)));
    const encoded = yield* Effect.acquireRelease(
      Effect.sync(() => vi.spyOn(JSON, "stringify")),
      (spy) => Effect.sync(() => spy.mockRestore()),
    );
    assert.isFalse(yield* projections.isNodeStored(node(1, { id: NodeId.make("node:new") })));
    assert.isFalse(yield* projections.isNodeStored(node(2)));
    assert.equal(encoded.mock.calls.length, 0);
    assert.isTrue(yield* projections.isNodeStored(node(1)));
    // The same status is not enough.
    assert.isFalse(yield* projections.isNodeStored(node(1, { startedAt: at(5) })));
    assert.isFalse(yield* projections.isNodeStored(node(1, { countsForRun: true })));
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("a follow-up bound to a turn that ended meanwhile leaves the turn ended", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const instanceId = ProviderInstanceId.make("codex");
    const running: OrchestrationV2Run = {
      id: RunId.make("run:bound"),
      threadId,
      ordinal: 1,
      providerInstanceId: instanceId,
      modelSelection: { instanceId, model: "test-model" },
      providerThreadId: null,
      userMessageId: MessageId.make("message:bound"),
      rootNodeId: null,
      activeAttemptId: null,
      status: "running",
      requestedAt: at(0),
      startedAt: at(1),
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
    };
    const write = (payload: OrchestrationV2Run) =>
      sink.write({ events: [{ ...envelope(), type: "run.updated", payload }] });
    yield* write(running);
    yield* write({ ...running, status: "completed", completedAt: at(5) });
    // Both writers read the run while it was running.
    const delegatedTaskId = NodeId.make("node:follow-up");
    yield* write(EventSink.runFieldsWrite(running, { delegatedTaskId }));
    yield* write(EventSink.runFieldsWrite(running, { workStartedAt: at(9) }));
    const sql = yield* SqlClient.SqlClient;
    const [row] = yield* sql<{ readonly payload_json: string }>`
      SELECT payload_json FROM orchestration_v2_projection_runs WHERE run_id = ${running.id}
    `;
    const stored = yield* ProjectionStore.decodeRunPayload(row!.payload_json);
    assert.equal(stored.status, "completed");
    assert.deepEqual(stored.completedAt, at(5));
    assert.equal(stored.delegatedTaskId, delegatedTaskId);
    assert.isUndefined(stored.workStartedAt);
  }).pipe(Effect.provide(layerTest)),
);
