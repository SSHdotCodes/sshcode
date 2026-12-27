import { assert, it } from "@effect/vitest";
import {
  NeedsYouSnapshot,
  NodeId,
  OrchestrationV2RuntimeRequestJson,
  OrchestrationV2TurnItemJson,
  ProviderSessionId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as NeedsYou from "./NeedsYou.ts";
import { makeNeedsYouTracker, NeedsYouTracker } from "./NeedsYouTracker.ts";

const at = DateTime.makeUnsafe("2026-11-28T12:00:00.000Z");
const threadId = ThreadId.make("thread-a");
const nodeId = NodeId.make("node-a");
const encodeRequest = Schema.encodeSync(Schema.fromJsonString(OrchestrationV2RuntimeRequestJson));
const encodeItem = Schema.encodeSync(Schema.fromJsonString(OrchestrationV2TurnItemJson));
const decodeNeedsYouSnapshot = Schema.decodeUnknownSync(NeedsYouSnapshot);
const encodeNeedsYouSnapshot = Schema.encodeSync(NeedsYouSnapshot);

const request = (
  id: string,
  kind: OrchestrationV2RuntimeRequest["kind"],
  status: OrchestrationV2RuntimeRequest["status"] = "pending",
): OrchestrationV2RuntimeRequest => ({
  id: RuntimeRequestId.make(id),
  nodeId,
  providerTurnId: null,
  nativeRequestRef: null,
  kind,
  status,
  responseCapability: { type: "live", providerSessionId: ProviderSessionId.make("session-a") },
  createdAt: at,
  resolvedAt: null,
});

const itemBase = (id: string) => ({
  id: TurnItemId.make(id),
  threadId,
  runId: RunId.make("run-a"),
  nodeId,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "waiting" as const,
  title: null,
  startedAt: at,
  completedAt: null,
  updatedAt: at,
});

const approvalItem = (requestId: string): OrchestrationV2TurnItem => ({
  ...itemBase(`item-${requestId}`),
  type: "approval_request",
  requestId: RuntimeRequestId.make(requestId),
  requestKind: "command",
  prompt: "rm -rf build",
  options: [
    { decision: "accept", label: "Allow" },
    { decision: "decline", label: "Deny" },
  ],
});

const questionItem = (requestId: string): OrchestrationV2TurnItem => ({
  ...itemBase(`item-${requestId}`),
  type: "user_input_request",
  requestId: RuntimeRequestId.make(requestId),
  questions: [
    {
      id: "q1",
      header: "Database",
      question: "Which database?",
      options: [
        { label: "Postgres", description: "Relational" },
        { label: "SQLite (Recommended)", description: "Local file" },
      ],
    },
  ],
});

const secretItem = (id: string, secretStatus: "pending" | "saved"): OrchestrationV2TurnItem => ({
  ...itemBase(id),
  type: "secret_request",
  label: "Stripe key",
  reason: "Deploy",
  secretStatus,
});

const insertThread = (
  sql: SqlClient.SqlClient,
  id: string,
  payload: object = {},
  archivedAt: string | null = null,
) =>
  sql`INSERT INTO orchestration_v2_projection_threads
    (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, archived_at, payload_json)
    VALUES (${id}, 'project-a', 'Chat', 'codex', 'full-access', 'default', '2026-11-28T00:00:00.000Z', '2026-11-28T00:00:00.000Z', ${archivedAt}, ${JSON.stringify(payload)})`;

const insertRequest = (
  sql: SqlClient.SqlClient,
  value: OrchestrationV2RuntimeRequest,
  thread: string = threadId,
) =>
  sql`INSERT INTO orchestration_v2_projection_runtime_requests
    (runtime_request_id, thread_id, node_id, provider_turn_id, kind, status, created_at, payload_json)
    VALUES (${value.id}, ${thread}, ${value.nodeId}, NULL, ${value.kind}, ${value.status}, ${DateTime.formatIso(value.createdAt)}, ${encodeRequest(value)})`;

const insertItem = (sql: SqlClient.SqlClient, item: OrchestrationV2TurnItem) =>
  sql`INSERT INTO orchestration_v2_projection_turn_items
    (turn_item_id, thread_id, run_id, node_id, ordinal, type, status, updated_at, payload_json)
    VALUES (${item.id}, ${item.threadId}, ${item.runId}, ${item.nodeId}, ${item.ordinal}, ${item.type}, ${item.status}, ${DateTime.formatIso(item.updatedAt)}, ${encodeItem(item)})`;

const insertRun = (sql: SqlClient.SqlClient, runId: string, thread: string, ordinal: number) =>
  sql`INSERT INTO orchestration_v2_projection_runs
    (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
    VALUES (${runId}, ${thread}, ${ordinal}, 'codex', 'interrupted', '2026-11-28T00:00:00.000Z', '{}')`;

it.layer(SqlitePersistence.layerMemory)("NeedsYou", (it) => {
  it.effect("reads every source through an index, never a table scan", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const params: Record<keyof typeof NeedsYou.NEEDS_YOU_SQL, ReadonlyArray<unknown>> = {
        restartLimits: [],
        pendingRequests: [],
        pendingSecrets: [],
        activePlans: [JSON.stringify(["thread-a"])],
        trackedThreads: [JSON.stringify(["thread-a"])],
      };
      for (const [name, statement] of Object.entries(NeedsYou.NEEDS_YOU_SQL)) {
        const plan = yield* sql.unsafe<{ readonly detail: string }>(
          `EXPLAIN QUERY PLAN ${statement}`,
          params[name as keyof typeof params],
        );
        const steps = plan.map((row) => row.detail);
        // The pending-only partial index holds just the waiting requests.
        const scans = steps.filter(
          (step) =>
            step.startsWith("SCAN ") &&
            !step.startsWith("SCAN json_each") &&
            !step.includes("USING INDEX orchestration_v2_projection_requests_recovery_idx"),
        );
        assert.deepStrictEqual(scans, [], `${name}: ${steps.join(" | ")}`);
      }
    }),
  );

  it.effect("lists pending approvals, questions and secrets with what acting on them needs", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* insertThread(sql, threadId);
      yield* insertRequest(sql, request("req-approval", "command"));
      yield* insertItem(sql, approvalItem("req-approval"));
      yield* insertRequest(sql, request("req-question", "user_input"));
      yield* insertItem(sql, questionItem("req-question"));
      yield* insertRequest(sql, request("req-done", "command", "resolved"));
      yield* insertRequest(sql, request("req-auth", "auth_refresh"));
      yield* insertItem(sql, secretItem("turn-item:secret-request:one", "pending"));
      yield* insertItem(sql, secretItem("turn-item:secret-request:two", "saved"));
      yield* insertRun(sql, "run-plan", threadId, 1);
      yield* sql`INSERT INTO orchestration_v2_projection_plans
        (plan_id, thread_id, run_id, node_id, kind, status, payload_json)
        VALUES ('plan-a', ${threadId}, 'run-plan', ${nodeId}, 'proposed_plan', 'active', ${JSON.stringify(
          {
            id: "plan-a",
            threadId,
            runId: "run-plan",
            nodeId,
            status: "active",
            kind: "proposed_plan",
            markdown: "# Move to SQLite\n\nSteps",
          },
        )})`;

      const service = yield* NeedsYou.make;
      const { items } = yield* service
        .list({ planThreadIds: [threadId] })
        .pipe(Effect.provideService(NeedsYouTracker, makeNeedsYouTracker()));
      const byKind = Object.fromEntries(items.map((item) => [item.kind, item]));
      assert.deepStrictEqual(
        items.map((item) => item.id).toSorted(),
        [
          "request:req-approval",
          "request:req-question",
          "secret:turn-item:secret-request:one",
          "plan:plan-a",
        ].toSorted(),
      );
      assert.strictEqual(byKind.approval?.text, "rm -rf build");
      assert.strictEqual(byKind.approval?.responseCapability, "live");
      assert.deepStrictEqual(
        byKind.approval?.approvalOptions?.map((option) => option.decision),
        ["accept", "decline"],
      );
      assert.strictEqual(
        byKind.question?.questions?.[0]?.options[1]?.label,
        "SQLite (Recommended)",
      );
      assert.strictEqual(byKind.secret?.text, "Stripe key");
      assert.strictEqual(byKind.plan?.text, "Move to SQLite");
    }),
  );

  it.effect("lists a new question however many old ones were never answered", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const ask = (id: string, thread: string, createdAt: DateTime.Utc) =>
        insertRequest(sql, { ...request(id, "command"), createdAt }, thread);
      yield* insertThread(sql, "chat-0-old");
      for (let day = 0; day < 210; day += 1)
        yield* ask(`old-${day}`, "chat-0-old", DateTime.subtract(at, { days: day + 1 }));
      yield* insertThread(sql, "chat-1-put-away", {}, "2026-11-28T00:00:00.000Z");
      yield* ask("put-away", "chat-1-put-away", at);
      yield* insertThread(sql, "chat-2-new");
      yield* ask("new", "chat-2-new", at);

      const { items } = yield* (yield* NeedsYou.make)
        .list({})
        .pipe(Effect.provideService(NeedsYouTracker, makeNeedsYouTracker()));
      const listed = items.map((item) => item.id);
      assert.include(listed, "request:new");
      assert.include(listed, "request:old-0");
      assert.notInclude(listed, "request:put-away");
    }),
  );

  it.effect("drops tracked entries once the chat ran again, was opened or archived", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const tracker = makeNeedsYouTracker();
      // Waiting: its latest run is the cut one and nobody opened it since.
      yield* insertThread(sql, "thread-wait");
      yield* insertRun(sql, "run-cut", "thread-wait", 1);
      tracker.recordStoppedRun({
        threadId: ThreadId.make("thread-wait"),
        runId: RunId.make("run-cut"),
        reason: "limit",
        at,
      });
      // Ran again.
      yield* insertThread(sql, "thread-ran");
      yield* insertRun(sql, "run-old", "thread-ran", 1);
      yield* insertRun(sql, "run-new", "thread-ran", 2);
      tracker.recordStoppedRun({
        threadId: ThreadId.make("thread-ran"),
        runId: RunId.make("run-old"),
        reason: "setting",
        at,
      });
      // Opened after the monitor died.
      yield* insertThread(sql, "thread-seen", { lastVisitedAt: "2026-11-28T12:05:00.000Z" });
      tracker.recordDiedMonitor({
        threadId: ThreadId.make("thread-seen"),
        monitorId: "monitor-seen",
        description: "CI",
        at,
      });
      tracker.recordDiedMonitor({
        threadId: ThreadId.make("thread-wait"),
        monitorId: "monitor-wait",
        description: "Deploy",
        at,
      });
      // Deleted from the database entirely.
      tracker.recordDiedMonitor({
        threadId: ThreadId.make("thread-missing"),
        monitorId: "monitor-missing",
        description: "Gone",
        at,
      });

      const service = yield* NeedsYou.make;
      const { items } = yield* service
        .list({})
        .pipe(Effect.provideService(NeedsYouTracker, tracker));
      const tracked = items.filter(
        (item) => item.kind === "restart-stopped" || item.kind === "monitor-died",
      );
      assert.deepStrictEqual(
        tracked.map((item) => item.id),
        ["restart:thread-wait:run-cut", "monitor:monitor-wait"],
      );
      // Cleared entries are forgotten, not just hidden.
      assert.strictEqual(tracker.stoppedRuns().length, 1);
      assert.strictEqual(tracker.diedMonitors().length, 1);
    }),
  );
});

it("titles a plan by its first heading", () => {
  assert.strictEqual(NeedsYou.planTitle("Intro\n## Ship the list ##\nmore"), "Ship the list");
  assert.strictEqual(NeedsYou.planTitle("no heading"), undefined);
});

it("skips questions without their card and kinds that are not the person's to answer", () => {
  assert.strictEqual(NeedsYou.requestRow(threadId, request("q", "user_input"), undefined), null);
  assert.strictEqual(
    NeedsYou.requestRow(threadId, request("d", "dynamic_tool_call"), undefined),
    null,
  );
  assert.strictEqual(
    NeedsYou.requestRow(ThreadId.make("overview-1"), request("c", "command"), undefined),
    null,
  );
  assert.strictEqual(
    NeedsYou.requestRow(threadId, request("c", "command"), undefined)?.kind,
    "approval",
  );
});

it("keeps a question card's pictures, so Overview never offers blind answers", () => {
  const picture = (name: string) => ({
    attachmentId: `thread-a-${name}`,
    name: `${name}.png`,
    mimeType: "image/png",
    width: 1200,
    height: 800,
  });
  const card = questionItem("pics");
  if (card.type !== "user_input_request") throw new Error("expected a question card");
  const [question] = card.questions;
  const item: OrchestrationV2TurnItem = {
    ...card,
    questions: [
      {
        ...question!,
        image: picture("context"),
        options: [
          { label: "A", description: "Left", image: picture("a") },
          { label: "B", description: "Right", image: picture("b") },
          { label: "Neither", description: "Neither" },
        ],
      },
    ],
  };
  const row = NeedsYou.requestRow(threadId, request("pics", "user_input"), item);
  // The row crosses the wire as a snapshot; pictures must survive its schema.
  const wire = decodeNeedsYouSnapshot(encodeNeedsYouSnapshot({ items: row === null ? [] : [row] }));
  const [listed] = wire.items[0]?.questions ?? [];
  assert.strictEqual(listed?.image?.name, "context.png");
  assert.deepStrictEqual(
    listed?.options.map((option) => option.image?.attachmentId ?? null),
    ["thread-a-a", "thread-a-b", null],
  );
});
