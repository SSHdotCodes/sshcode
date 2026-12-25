// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off globalRandom:off preferSchemaOverJson:off - Standalone script that adds a year's leftovers to a throwaway home.
//
// Takes a home made by seed-ui-home.ts (and grown by seed-years.ts) and adds what a server that ran
// for months carries along although it is over: queued messages held since autumn, effects that
// failed for good, ended agent sessions, questions nobody answered, tools that never reported an
// end, chats that were deleted, expired sign-ins, and the files a killed server leaves behind.
//
//   node scripts/performance/seed-leftovers.ts <home> [scale, default 1]
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { AcpProviderCapabilitiesV2 } from "../../packages/provider-acp/src/server/adapter.ts";

const [home, scaleText = "1"] = process.argv.slice(2);
if (!home || !(Number(scaleText) > 0)) {
  throw new Error("Usage: seed-leftovers.ts <home made by seed-ui-home.ts> [scale]");
}
const userdata = NodePath.join(NodePath.resolve(home), "base/userdata");
const file = NodePath.join(userdata, "statev2.sqlite");
if (!NodeFS.existsSync(file)) throw new Error(`${file} does not exist.`);
const count = (value: number) => Math.max(1, Math.round(value * Number(scaleText)));
const db = new NodeSqlite.DatabaseSync(file);
db.exec("PRAGMA synchronous = OFF; PRAGMA cache_size = -500000;");

let state = 0x51ed270b;
/** Repeatable, so two homes made alike hold the same leftovers. */
const random = () => {
  state = (state + 0x6d2b79f5) | 0;
  let t = Math.imul(state ^ (state >>> 15), 1 | state);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
};
const hex = (length: number) =>
  Array.from({ length }, () => Math.floor(random() * 16).toString(16)).join("");
const uuid = () => `${hex(8)}-${hex(4)}-4${hex(3)}-a${hex(3)}-${hex(12)}`;
const pick = <T>(values: ReadonlyArray<T>): T => values[Math.floor(random() * values.length)]!;

const P = "orchestration_v2_projection_";
const NOW = Date.now();
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();
const enc = encodeURIComponent;

type Value = string | number | null;
const statements = new Map<string, NodeSqlite.StatementSync>();
const insert = (table: string, row: Record<string, Value>) => {
  const columns = Object.keys(row);
  const key = `${table}:${columns.join(",")}`;
  let statement = statements.get(key);
  if (statement === undefined) {
    statement = db.prepare(
      `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
    );
    statements.set(key, statement);
  }
  statement.run(...columns.map((column) => row[column]!));
};

interface Chat {
  readonly id: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly driver: string;
  readonly instance: string;
  readonly providerThreadId: string | null;
  readonly parent: string | null;
  readonly last: number;
}
const chats = (
  db
    .prepare(
      `SELECT t.thread_id AS id, t.created_at AS createdAt, t.updated_at AS updatedAt,
        t.default_provider AS driver, t.provider_instance_id AS instance,
        t.active_provider_thread_id AS providerThreadId,
        json_extract(t.payload_json, '$.lineage.parentThreadId') AS parent,
        COALESCE((SELECT MAX(ordinal) FROM ${P}runs r WHERE r.thread_id = t.thread_id), 0) AS last
      FROM ${P}threads t WHERE t.deleted_at IS NULL ORDER BY t.created_at, t.thread_id`,
    )
    .all() as unknown as Array<Chat>
).filter((chat) => chat.last > 0 && chat.providerThreadId !== null);
const old = chats.filter((chat) => Date.parse(chat.updatedAt) < NOW - 5 * DAY);
if (old.length === 0) throw new Error("The home has no chats older than five days.");
const nextOrdinal = new Map<string, number>();

db.exec("BEGIN");

// ---- Messages that wait in a queue nobody will release -------------------------------------------
const HOLDS = [
  () => undefined,
  () => ({ kind: "manual" }),
  (chat: Chat) => ({ kind: "failure", sourceRunId: `run:thread:${enc(chat.id)}:ordinal:1` }),
];
const heldChats = Array.from({ length: count(300) }, () => pick(old));
for (let index = 0; index < count(450); index += 1) {
  const chat = pick(heldChats);
  const ordinal = (nextOrdinal.get(chat.id) ?? chat.last) + 1;
  nextOrdinal.set(chat.id, ordinal);
  const at = iso(Math.min(Date.parse(chat.updatedAt) + 60_000, NOW - 4 * DAY));
  const runId = `run:thread:${enc(chat.id)}:ordinal:${ordinal}`;
  const nodeId = `node:run:${enc(runId)}:root`;
  const attemptId = `run-attempt:run:${enc(runId)}:attempt:1`;
  const messageId = `message:${uuid()}`;
  const hold = pick(HOLDS)(chat);
  const model = { instanceId: chat.instance, model: "claude-opus-5-6" };
  insert(`${P}runs`, {
    run_id: runId,
    thread_id: chat.id,
    ordinal,
    provider: chat.driver,
    provider_thread_id: chat.providerThreadId,
    status: "queued",
    requested_at: at,
    completed_at: null,
    provider_instance_id: chat.instance,
    payload_json: JSON.stringify({
      id: runId,
      threadId: chat.id,
      ordinal,
      providerInstanceId: chat.instance,
      modelSelection: model,
      providerThreadId: chat.providerThreadId,
      userMessageId: messageId,
      rootNodeId: nodeId,
      activeAttemptId: attemptId,
      status: "queued",
      queuePosition: 1,
      queueHeld: true,
      ...(hold === undefined ? {} : { queueHoldReason: hold }),
      requestedAt: at,
      startedAt: null,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
    }),
  });
  insert(`${P}run_attempts`, {
    attempt_id: attemptId,
    thread_id: chat.id,
    run_id: runId,
    attempt_ordinal: 1,
    root_node_id: nodeId,
    provider: chat.driver,
    provider_thread_id: chat.providerThreadId,
    provider_turn_id: null,
    status: "pending",
    provider_instance_id: chat.instance,
    payload_json: JSON.stringify({
      id: attemptId,
      runId,
      attemptOrdinal: 1,
      rootNodeId: nodeId,
      providerInstanceId: chat.instance,
      providerThreadId: chat.providerThreadId,
      providerTurnId: null,
      reason: "initial",
      status: "pending",
      startedAt: null,
      completedAt: null,
    }),
  });
  insert(`${P}nodes`, {
    node_id: nodeId,
    thread_id: chat.id,
    run_id: runId,
    parent_node_id: null,
    root_node_id: nodeId,
    kind: "root_turn",
    status: "pending",
    provider_thread_id: chat.providerThreadId,
    provider_turn_id: null,
    runtime_request_id: null,
    checkpoint_scope_id: null,
    started_at: null,
    completed_at: null,
    payload_json: JSON.stringify({ countsForRun: true, nativeItemRef: null }),
  });
  insert(`${P}messages`, {
    message_id: messageId,
    thread_id: chat.id,
    run_id: runId,
    node_id: nodeId,
    role: "user",
    streaming: 0,
    created_at: at,
    updated_at: at,
    payload_json: JSON.stringify({
      createdBy: chat.parent === null ? "user" : "agent",
      creationSource: chat.parent === null ? "web" : "mcp",
      id: messageId,
      threadId: chat.id,
      runId,
      nodeId,
      role: "user",
      text: `And then look at the ${pick(["router", "sidebar", "export", "login"])} again, please.`,
      attachments: [],
      streaming: false,
      createdAt: at,
      updatedAt: at,
    }),
  });
}

// ---- Work that ended without a word --------------------------------------------------------------
for (let index = 0; index < count(2_000); index += 1) {
  const chat = pick(old);
  insert("orchestration_v2_effect_outbox", {
    effect_id: `effect:leftover:${uuid()}`,
    command_id: `command:${uuid()}`,
    thread_id: chat.id,
    effect_type: pick(["checkpoint.capture", "provider-turn.start", "thread-title.generate"]),
    payload_json: JSON.stringify({ type: "terminal.cleanup" }),
    status: "failed",
    attempt_count: 5,
    available_at: chat.updatedAt,
    lease_owner: null,
    lease_expires_at: null,
    created_at: chat.updatedAt,
    updated_at: chat.updatedAt,
    completed_at: chat.updatedAt,
    last_error: "Provider process exited.",
  });
}
for (const chat of chats) {
  const id = `provider-session:${chat.driver}:thread:${enc(chat.id)}:${uuid()}`;
  insert(`${P}provider_sessions`, {
    provider_session_id: id,
    thread_id: chat.id,
    provider: chat.driver,
    status: "stopped",
    model: null,
    updated_at: chat.updatedAt,
    driver: chat.driver,
    provider_instance_id: chat.instance,
    payload_json: JSON.stringify({
      id,
      driver: chat.driver,
      providerInstanceId: chat.instance,
      status: "stopped",
      cwd: "/srv/gone",
      model: null,
      capabilities: AcpProviderCapabilitiesV2,
      createdAt: chat.createdAt,
      updatedAt: chat.updatedAt,
      lastError: null,
    }),
  });
  insert(`${P}provider_session_bindings`, { provider_session_id: id, thread_id: chat.id });
}
for (let index = 0; index < count(120); index += 1) {
  const chat = pick(old);
  const id = `runtime-request:${uuid()}`;
  insert(`${P}runtime_requests`, {
    runtime_request_id: id,
    thread_id: chat.id,
    node_id: `node:run:${enc(`run:thread:${enc(chat.id)}:ordinal:1`)}:root`,
    provider_turn_id: null,
    kind: "user_input",
    status: "pending",
    created_at: chat.updatedAt,
    resolved_at: null,
    payload_json: JSON.stringify({
      id,
      nodeId: `node:run:${enc(`run:thread:${enc(chat.id)}:ordinal:1`)}:root`,
      providerTurnId: null,
      nativeRequestRef: null,
      kind: "user_input",
      status: "pending",
      responseCapability: { type: "message" },
      createdAt: chat.updatedAt,
      resolvedAt: null,
    }),
  });
}

// ---- Turns that were stopped, and chats that were deleted ----------------------------------------
for (const chat of old) {
  const chance = random();
  if (chance < 0.1) {
    db.prepare(
      `UPDATE ${P}runs SET status = 'cancelled',
        payload_json = json_set(payload_json, '$.status', 'cancelled')
      WHERE thread_id = ? AND ordinal = ? AND status = 'completed'`,
    ).run(chat.id, chat.last);
  } else if (chance < 0.2) {
    db.prepare(
      `UPDATE ${P}threads SET deleted_at = updated_at,
        payload_json = json_set(payload_json, '$.deletedAt', updated_at) WHERE thread_id = ?`,
    ).run(chat.id);
  }
}

// ---- Rows no chat owns ---------------------------------------------------------------------------
for (let index = 0; index < count(3_000); index += 1) {
  const at = NOW - (3 + random() * 360) * DAY;
  insert("auth_sessions", {
    session_id: uuid(),
    subject: "owner",
    scopes: "[]",
    method: "browser-session-cookie",
    issued_at: iso(at),
    expires_at: iso(at + 30 * DAY),
    revoked_at: random() < 0.4 ? iso(at + DAY) : null,
  });
}
for (const chat of chats.filter((entry) => entry.parent === null)) {
  insert("orchestration_v2_thread_launch_workflows", {
    command_id: `command:${uuid()}`,
    thread_id: chat.id,
    project_id: "project",
    status: "completed",
    title: "A chat",
    worktree_path: null,
    branch: null,
    setup_committed: 1,
    thread_committed: 1,
    message_committed: 1,
    last_error: null,
    created_at: chat.createdAt,
    updated_at: chat.createdAt,
  });
}
db.exec("COMMIT; ANALYZE; PRAGMA wal_checkpoint(TRUNCATE);");

// ---- Files ---------------------------------------------------------------------------------------
/** `bytes` of nothing in particular, last touched `days` ago. */
const leftover = (relative: string, bytes: number, days: number) => {
  const target = NodePath.join(userdata, relative);
  NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
  NodeFS.writeFileSync(target, Buffer.alloc(bytes, 65));
  const at = new Date(NOW - days * DAY);
  NodeFS.utimesSync(target, at, at);
};
for (let index = 0; index < count(400); index += 1) {
  const chat = pick(old);
  const days = 5 + random() * 300;
  leftover(`viewed-images/${hex(32)}/${hex(32)}/shot-${index}.png`, 20_000, days);
  leftover(`browser-artifacts/recording-${hex(8)}.png`, 40_000, days);
  leftover(`logs/terminals/${enc(chat.id)}_${hex(8)}.log`, 5_000, days);
  leftover(`logs/provider/${hex(32)}.log`, 8_000, days);
  leftover(`attachments/pending-${uuid()}.png`, 10_000, days);
}

const total = (table: string, where = "1") =>
  Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get()!.n);
console.log(
  `${total(`${P}runs`, "status = 'queued'")} held messages, ${total("orchestration_v2_effect_outbox", "status = 'failed'")} failed effects, ${total(`${P}provider_sessions`)} ended sessions, ${total(`${P}threads`, "deleted_at IS NOT NULL")} deleted of ${total(`${P}threads`)} chats`,
);
