// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off globalRandom:off preferSchemaOverJson:off - Standalone script that grows a throwaway home to the size of months or years of work.
//
// Takes a home made by seed-ui-home.ts and writes made-up history straight into its database until
// the file has the wanted size. Forty chats and their subagents take turns, so the rows of one chat
// lie scattered over the file as they do in a real one. The event log covers the last two days, as
// the server's own clean-up leaves it. It also adds chats of 20,000 and 100,000 steps that ran all
// along (`long-20000`, `long-100000`).
//
//   node scripts/performance/seed-ui-home.ts <home> 0.2
//   node scripts/performance/seed-years.ts <home> <gigabytes> [--long 20000,100000]
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeUtil from "node:util";

const { values: cli, positionals } = NodeUtil.parseArgs({
  allowPositionals: true,
  options: { long: { type: "string", default: "20000,100000" } },
});
const [home, gigabytes] = positionals;
if (!home || !(Number(gigabytes) > 0)) {
  throw new Error("Usage: seed-years.ts <home made by seed-ui-home.ts> <gigabytes>");
}
const file = NodePath.join(NodePath.resolve(home), "base/userdata/statev2.sqlite");
if (!NodeFS.existsSync(file)) throw new Error(`${file} does not exist.`);
const targetBytes = Number(gigabytes) * 1e9;
const db = new NodeSqlite.DatabaseSync(file);
// One save at the end: saving in between writes pages all over a file of gigabytes each time.
db.exec("PRAGMA journal_mode = DELETE; PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF;");
db.exec("PRAGMA cache_size = -1000000;");

// ---- Made-up content ----------------------------------------------------------------------------

let state = 0x9e3779b9;
/** Repeatable, so two seeded homes of one size hold the same chats. */
const random = () => {
  state = (state + 0x6d2b79f5) | 0;
  let t = Math.imul(state ^ (state >>> 15), 1 | state);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
};
const int = (from: number, to: number) => from + Math.floor(random() * (to - from + 1));
const hex = (length: number) => {
  let text = "";
  while (text.length < length) text += Math.floor(random() * 0xffffffff).toString(16);
  return text.slice(0, length);
};
const uuid = () => `${hex(8)}-${hex(4)}-4${hex(3)}-a${hex(3)}-${hex(12)}`;
const WORDS =
  "sidebar composer router usage export phone sync chat model picker search cache stream limit account timeline scroll theme settings release build test login token billing import image upload voice notes branch commit worktree server client socket retry queue index query table column payload render frame layout border shadow button dialog menu shortcut keyboard focus because after before without against through already between another".split(
    " ",
  );
// Long texts are cut from one big page of words: making each up word by word takes most of the time.
const PAGE = Array.from({ length: 200_000 }, (_, index) => {
  const word = WORDS[int(0, WORDS.length - 1)]!;
  return index % 17 === 16 ? `${word}.\n` : index % 5 === 4 ? `${word}${int(1, 999)}` : word;
}).join(" ");
const words = (length: number) => {
  const from = int(0, PAGE.length - length - 1);
  return PAGE.slice(from, from + length);
};
/** Most texts are short and a few are very long, as real ones. */
const longTail = (typical: number, most: number) =>
  Math.min(most, Math.max(1, Math.round(typical * Math.exp((random() + random() - 1) * 2.2))));

// ---- Rows ---------------------------------------------------------------------------------------

const P = "orchestration_v2_projection_";
const statements = new Map<string, NodeSqlite.StatementSync>();
type Value = string | number | null;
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

const NOW = Date.now();
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();
const enc = encodeURIComponent;
/** Outputs older than a week were cut by the server's own ageing. */
const outputLimit = (at: number) => (NOW - at > 7 * DAY ? 2_000 : 60_000);

const LOOKS = [
  { instance: "claudeAgent", driver: "claudeAgent", model: "claude-opus-5-6" },
  { instance: "codex", driver: "codex", model: "gpt-5.5" },
] as const;
const RUNNABLE = { instance: "acpRegistry_qa", driver: "acpRegistry", model: "qa-balanced" };
type Look = { readonly instance: string; readonly driver: string; readonly model: string };

const projects = db
  .prepare("SELECT project_id AS id, workspace_root AS root FROM projection_projects ORDER BY 1")
  .all() as Array<{ id: string; root: string }>;
if (projects.length === 0) throw new Error("The home has no projects.");

let commands = 0;
const eventVersions = new Map<string, number>();
/** The last two days still have their events; each chat keeps its first and its newest for good. */
const event = (
  type: string,
  threadId: string,
  at: number,
  payload: unknown,
  options: { readonly keep?: boolean; readonly look?: Look } = {},
) => {
  if (!options.keep && NOW - at > 2 * DAY) return;
  const version = (eventVersions.get(threadId) ?? -1) + 1;
  eventVersions.set(threadId, version);
  insert("orchestration_events", {
    event_id: `event:${uuid()}`,
    aggregate_kind: "thread",
    stream_id: threadId,
    stream_version: version,
    event_type: type,
    occurred_at: iso(at),
    command_id: null,
    causation_event_id: null,
    correlation_id: null,
    actor_kind: "provider",
    payload_json: JSON.stringify(payload),
    metadata_json: JSON.stringify(
      options.look
        ? { driver: options.look.driver, providerInstanceId: options.look.instance }
        : {},
    ),
    application_event_version: 2,
  });
};
const receipt = (type: string, threadId: string, at: number) => {
  commands += 1;
  const id = `command:${uuid()}`;
  insert("orchestration_command_receipts", {
    command_id: id,
    aggregate_kind: "thread",
    aggregate_id: threadId,
    accepted_at: iso(at),
    result_sequence: commands,
    status: "accepted",
    error: null,
    command_type: type,
  });
  return id;
};

interface Chat {
  readonly id: string;
  readonly project: { readonly id: string; readonly root: string };
  readonly look: Look;
  readonly providerThreadId: string;
  readonly scopeId: string;
  readonly parent: { readonly chat: Chat; readonly subagentId: string } | null;
  readonly root: string;
  readonly title: string;
  readonly createdAt: number;
  runs: number;
  items: number;
}

const threadRow = (chat: Chat, updatedAt: number) => {
  const old = NOW - updatedAt > 3 * DAY;
  // Old chats were settled, and one in five put into the archive. The server settles any other
  // old chat right after its start, subagents too, which hides everything else.
  const settled = old && !chat.id.startsWith("long-");
  const archivedAt =
    settled && !chat.parent && Number.parseInt(hex(2), 16) % 5 === 0 ? iso(updatedAt) : null;
  const payload = {
    createdBy: chat.parent ? "agent" : "user",
    creationSource: chat.parent ? "mcp" : "web",
    id: chat.id,
    projectId: chat.project.id,
    title: chat.title,
    providerInstanceId: chat.look.instance,
    modelSelection: { instanceId: chat.look.instance, model: chat.look.model },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: chat.providerThreadId,
    lineage: chat.parent
      ? {
          parentThreadId: chat.parent.chat.id,
          relationshipToParent: "subagent",
          rootThreadId: chat.root,
        }
      : { parentThreadId: null, relationshipToParent: null, rootThreadId: chat.id },
    forkedFrom: chat.parent ? { type: "node", nodeId: chat.parent.subagentId } : null,
    createdAt: iso(chat.createdAt),
    updatedAt: iso(updatedAt),
    archivedAt,
    settledOverride: settled ? "settled" : null,
    settledAt: settled ? iso(updatedAt) : null,
    snoozedUntil: null,
    snoozedAt: null,
    lastVisitedAt: chat.parent ? null : iso(NOW),
    deletedAt: null,
  };
  return {
    payload,
    row: {
      thread_id: chat.id,
      project_id: chat.project.id,
      title: chat.title,
      default_provider: chat.look.driver,
      runtime_mode: "full-access",
      interaction_mode: "default",
      active_provider_thread_id: chat.providerThreadId,
      created_at: payload.createdAt,
      updated_at: payload.updatedAt,
      archived_at: archivedAt,
      deleted_at: null,
      payload_json: JSON.stringify(payload),
      provider_instance_id: chat.look.instance,
    },
  };
};

const openChat = (input: {
  readonly id: string;
  readonly look: Look;
  readonly at: number;
  readonly title: string;
  readonly parent?: { readonly chat: Chat; readonly subagentId: string };
  readonly project?: Chat["project"];
}): Chat => {
  const chat: Chat = {
    id: input.id,
    project: input.parent?.chat.project ?? input.project ?? projects[int(0, projects.length - 1)]!,
    look: input.look,
    providerThreadId: `provider-thread:provider:${input.look.driver}:native-thread:${uuid()}`,
    scopeId: `checkpoint-scope:thread:${enc(input.id)}:name:root`,
    parent: input.parent ?? null,
    root: input.parent?.chat.root ?? input.id,
    title: input.title,
    createdAt: input.at,
    runs: 0,
    items: 0,
  };
  receipt("thread.create", chat.id, input.at);
  event("thread.created", chat.id, input.at, threadRow(chat, input.at).payload, { keep: true });
  return chat;
};

/** The rows a chat has once; written when it ends, with its last date. */
const closeChat = (chat: Chat, at: number) => {
  if (chat.runs === 0) writeTurn(chat, at - 60_000, 2, 0);
  const { row, payload } = threadRow(chat, at);
  insert(`${P}threads`, row);
  event("thread.metadata-updated", chat.id, at, payload, { keep: true });
  const native = { driver: chat.look.driver, nativeId: uuid(), strength: "strong" };
  insert(`${P}provider_threads`, {
    provider_thread_id: chat.providerThreadId,
    thread_id: chat.id,
    owner_node_id: null,
    provider: chat.look.driver,
    provider_session_id: null,
    status: "idle",
    first_run_ordinal: 1,
    last_run_ordinal: chat.runs,
    updated_at: iso(at),
    payload_json: JSON.stringify({
      id: chat.providerThreadId,
      driver: chat.look.driver,
      providerInstanceId: chat.look.instance,
      providerSessionId: null,
      appThreadId: chat.id,
      ownerNodeId: null,
      nativeThreadRef: native,
      nativeConversationHeadRef: null,
      status: "idle",
      firstRunOrdinal: 1,
      lastRunOrdinal: chat.runs,
      handoffIds: [],
      forkedFrom: null,
      pendingBackgroundTasks: [],
      contextUsage: null,
      nativeMetadata: null,
      goal: null,
      createdAt: iso(chat.createdAt),
      updatedAt: iso(at),
    }),
    driver: chat.look.driver,
    provider_instance_id: chat.look.instance,
  });
  const nodeId = `node:run:${enc(`run:thread:${enc(chat.id)}:ordinal:1`)}:root`;
  insert(`${P}checkpoint_scopes`, {
    scope_id: chat.scopeId,
    thread_id: chat.id,
    run_id: null,
    node_id: nodeId,
    parent_scope_id: null,
    provider_thread_id: chat.providerThreadId,
    kind: "root_run",
    ordinal_within_parent: 0,
    advances_app_run_count: 1,
    created_at: iso(chat.createdAt),
    payload_json: JSON.stringify({
      id: chat.scopeId,
      threadId: chat.id,
      runId: null,
      nodeId,
      parentScopeId: null,
      providerThreadId: chat.providerThreadId,
      kind: "root_run",
      ordinalWithinParent: 0,
      advancesAppRunCount: true,
      cwd: chat.project.root,
      createdAt: iso(chat.createdAt),
    }),
  });
};

/** One finished turn with `steps` tool calls and the subagents it started. Returns when it ended. */
const writeTurn = (chat: Chat, at: number, steps: number, spawn: number): number => {
  const ordinal = (chat.runs += 1);
  const runId = `run:thread:${enc(chat.id)}:ordinal:${ordinal}`;
  const rootNodeId = `node:run:${enc(runId)}:root`;
  const attemptId = `run-attempt:run:${enc(runId)}:attempt:1`;
  const providerTurnId = `provider-turn:${chat.look.driver}:${uuid()}`;
  const native = { driver: chat.look.driver, nativeId: uuid(), strength: "strong" };
  const endedAt = Math.min(at + (steps + 1) * 9_000, NOW - 60_000);
  const checkpointId = `checkpoint:scope:${enc(chat.scopeId)}:name:${ordinal}`;
  const commandId = receipt("message.dispatch", chat.id, at);
  let position = ordinal * 1_000_000;
  const live = { look: chat.look };

  const node = (id: string, parent: string | null, kind: string, startedAt: number) => {
    insert(`${P}nodes`, {
      node_id: id,
      thread_id: chat.id,
      run_id: runId,
      parent_node_id: parent,
      root_node_id: rootNodeId,
      kind,
      status: "completed",
      provider_thread_id: chat.providerThreadId,
      provider_turn_id: providerTurnId,
      runtime_request_id: null,
      checkpoint_scope_id: null,
      started_at: iso(startedAt),
      completed_at: iso(startedAt + 4_000),
      payload_json: JSON.stringify({ countsForRun: kind === "root_turn", nativeItemRef: null }),
    });
    const whole = {
      id,
      threadId: chat.id,
      runId,
      parentNodeId: parent,
      rootNodeId,
      kind,
      countsForRun: kind === "root_turn",
      providerThreadId: chat.providerThreadId,
      providerTurnId,
      nativeItemRef: null,
      runtimeRequestId: null,
      checkpointScopeId: null,
      startedAt: iso(startedAt),
    };
    event(
      "node.updated",
      chat.id,
      startedAt,
      { ...whole, status: "running", completedAt: null },
      live,
    );
    event(
      "node.updated",
      chat.id,
      startedAt + 4_000,
      { ...whole, status: "completed", completedAt: iso(startedAt + 4_000) },
      live,
    );
  };
  const item = (
    id: string,
    nodeId: string,
    startedAt: number,
    title: string | null,
    body: Record<string, unknown> & { readonly type: string },
  ) => {
    position += 1;
    chat.items += 1;
    const updatedAt = iso(startedAt + 4_000);
    const payload = {
      id,
      threadId: chat.id,
      runId,
      nodeId,
      providerThreadId: chat.providerThreadId,
      providerTurnId,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: position,
      status: "completed",
      title,
      startedAt: iso(startedAt),
      completedAt: updatedAt,
      updatedAt,
      ...body,
    };
    insert(`${P}turn_items`, {
      turn_item_id: id,
      thread_id: chat.id,
      run_id: runId,
      node_id: nodeId,
      provider_thread_id: chat.providerThreadId,
      provider_turn_id: providerTurnId,
      parent_item_id: null,
      ordinal: position,
      type: body.type,
      status: "completed",
      updated_at: updatedAt,
      payload_json: JSON.stringify(payload),
    });
    insert("orchestration_v2_turn_item_positions", {
      thread_id: chat.id,
      turn_item_id: id,
      ordinal: position,
    });
    event("turn-item.updated", chat.id, startedAt, { ...payload, status: "running" }, live);
    event("turn-item.updated", chat.id, startedAt + 4_000, payload, live);
  };
  const message = (role: "user" | "assistant", text: string, sentAt: number) => {
    const id = role === "user" ? `message:${uuid()}` : `message:${native.nativeId}:${uuid()}`;
    const createdBy = role === "user" && !chat.parent ? "user" : "agent";
    const creationSource = role === "assistant" ? "provider" : chat.parent ? "mcp" : "web";
    const payload = {
      createdBy,
      creationSource,
      id,
      threadId: chat.id,
      runId,
      nodeId: rootNodeId,
      role,
      text,
      attachments: [],
      streaming: false,
      createdAt: iso(sentAt),
      updatedAt: iso(sentAt),
    };
    insert(`${P}messages`, {
      message_id: id,
      thread_id: chat.id,
      run_id: runId,
      node_id: rootNodeId,
      role,
      streaming: 0,
      created_at: iso(sentAt),
      updated_at: iso(sentAt),
      payload_json: JSON.stringify(payload),
    });
    event("message.updated", chat.id, sentAt, payload, live);
    item(
      `turn-item:message:${enc(id)}`,
      rootNodeId,
      sentAt,
      null,
      role === "user"
        ? {
            createdBy,
            creationSource,
            type: "user_message",
            messageId: id,
            inputIntent: "turn_start",
            text,
            attachments: [],
          }
        : { type: "assistant_message", messageId: id, text, streaming: false },
    );
    return id;
  };

  node(rootNodeId, null, "root_turn", at);
  const userMessageId = message("user", words(longTail(chat.parent ? 1_500 : 250, 8_000)), at);
  for (let step = 0; step < steps; step += 1) {
    const stepAt = Math.min(at + (step + 1) * 9_000, endedAt - 5_000);
    const nodeId = `node:provider-item:${native.nativeId}:${uuid()}`;
    const itemId = `turn-item:provider-item:${native.nativeId}:${uuid()}`;
    const limit = outputLimit(stepAt);
    const word = WORDS[int(0, 40)]!;
    node(nodeId, rootNodeId, "tool_call", stepAt);
    const kind = random();
    if (kind < 0.55) {
      item(itemId, nodeId, stepAt, null, {
        type: "command_execution",
        input: `rg -n "${word}" src/${word}.ts && node --test src/${word}.test.ts ${words(60)}`,
        output: words(longTail(1_800, limit)),
        exitCode: 0,
      });
    } else if (kind < 0.72) {
      const patch = words(Math.min(longTail(900, 20_000), limit));
      item(itemId, nodeId, stepAt, `Edit ${word}`, {
        type: "file_change",
        fileName: `src/${word}.ts`,
        additions: int(1, 40),
        deletions: int(0, 20),
        diffStr: `--- a/src/${word}.ts\n+++ b/src/${word}.ts\n@@ -1,2 +1,2 @@\n+${patch}\n`,
      });
    } else if (kind < 0.84) {
      item(itemId, nodeId, stepAt, "Read", {
        type: "dynamic_tool",
        toolName: "Read",
        input: { file_path: `${chat.project.root}/src/${word}.ts` },
        output: words(Math.min(longTail(1_800, 60_000), limit)),
      });
    } else if (kind < 0.94) {
      item(itemId, nodeId, stepAt, null, {
        type: "reasoning",
        text: words(longTail(400, 4_000)),
        streaming: false,
      });
    } else {
      message("assistant", words(longTail(220, 2_000)), stepAt);
    }
  }
  for (let index = 0; index < spawn; index += 1) startSubagent(chat, runId, rootNodeId, at, item);
  message("assistant", words(longTail(1_100, 12_000)), endedAt);

  const run = {
    id: runId,
    threadId: chat.id,
    ordinal,
    providerInstanceId: chat.look.instance,
    modelSelection: { instanceId: chat.look.instance, model: chat.look.model },
    providerThreadId: chat.providerThreadId,
    userMessageId,
    rootNodeId,
    activeAttemptId: attemptId,
    status: "completed",
    queuePosition: null,
    requestedAt: iso(at),
    startedAt: iso(at),
    completedAt: iso(endedAt),
    checkpointId,
    contextHandoffId: null,
  };
  insert(`${P}runs`, {
    run_id: runId,
    thread_id: chat.id,
    ordinal,
    provider: chat.look.driver,
    provider_thread_id: chat.providerThreadId,
    status: "completed",
    requested_at: iso(at),
    completed_at: iso(endedAt),
    payload_json: JSON.stringify(run),
    provider_instance_id: chat.look.instance,
  });
  event("run.created", chat.id, at, { ...run, status: "running", completedAt: null }, live);
  event("run.updated", chat.id, endedAt, run, live);
  insert(`${P}run_attempts`, {
    attempt_id: attemptId,
    thread_id: chat.id,
    run_id: runId,
    attempt_ordinal: 1,
    root_node_id: rootNodeId,
    provider: chat.look.driver,
    provider_thread_id: chat.providerThreadId,
    provider_turn_id: providerTurnId,
    status: "completed",
    payload_json: JSON.stringify({
      id: attemptId,
      nativeThreadId: native.nativeId,
      runId,
      attemptOrdinal: 1,
      rootNodeId,
      providerInstanceId: chat.look.instance,
      providerThreadId: chat.providerThreadId,
      providerTurnId,
      reason: "initial",
      status: "completed",
      startedAt: iso(at),
      completedAt: iso(endedAt),
    }),
    provider_instance_id: chat.look.instance,
  });
  insert(`${P}provider_turns`, {
    provider_turn_id: providerTurnId,
    thread_id: chat.id,
    provider_thread_id: chat.providerThreadId,
    node_id: rootNodeId,
    run_attempt_id: attemptId,
    ordinal,
    status: "completed",
    started_at: iso(at),
    completed_at: iso(endedAt),
    payload_json: JSON.stringify({
      id: providerTurnId,
      providerThreadId: chat.providerThreadId,
      nodeId: rootNodeId,
      runAttemptId: attemptId,
      nativeTurnRef: native,
      ordinal,
      status: "completed",
      startedAt: iso(at),
      completedAt: iso(endedAt),
    }),
  });
  insert(`${P}checkpoints`, {
    checkpoint_id: checkpointId,
    thread_id: chat.id,
    scope_id: chat.scopeId,
    run_id: runId,
    node_id: rootNodeId,
    parent_checkpoint_id:
      ordinal === 1 ? null : `checkpoint:scope:${enc(chat.scopeId)}:name:${ordinal - 1}`,
    ordinal_within_scope: ordinal,
    app_run_ordinal: ordinal,
    status: "ready",
    captured_at: iso(endedAt),
    payload_json: JSON.stringify({
      id: checkpointId,
      threadId: chat.id,
      scopeId: chat.scopeId,
      runId,
      nodeId: rootNodeId,
      parentCheckpointId:
        ordinal === 1 ? null : `checkpoint:scope:${enc(chat.scopeId)}:name:${ordinal - 1}`,
      ordinalWithinScope: ordinal,
      appRunOrdinal: ordinal,
      ref: `refs/t3/orchestration-v2/checkpoints/${hex(48)}/ordinal/${ordinal}`,
      status: "ready",
      files: Array.from({ length: int(0, 6) }, () => ({
        path: `src/${WORDS[int(0, 40)]}.ts`,
        kind: "modified",
        additions: int(1, 40),
        deletions: int(0, 20),
      })),
      capturedAt: iso(endedAt),
    }),
  });
  for (const type of ["provider-turn.start", "checkpoint.capture"]) {
    // Finished work stays listed for a while only.
    if (NOW - at > 7 * DAY) break;
    insert("orchestration_v2_effect_outbox", {
      effect_id: `effect:${commandId}:${type}`,
      command_id: commandId,
      thread_id: chat.id,
      effect_type: type,
      payload_json: JSON.stringify({ type, runId }),
      status: "succeeded",
      attempt_count: 1,
      available_at: iso(at),
      lease_owner: null,
      lease_expires_at: null,
      created_at: iso(at),
      updated_at: iso(at),
      completed_at: iso(at),
      last_error: null,
    });
  }
  return endedAt;
};

interface Working {
  readonly chat: Chat;
  turnsLeft: number;
  readonly steps: () => number;
  readonly spawns: () => number;
}
const working: Array<Working> = [];

function startSubagent(
  parent: Chat,
  runId: string,
  parentNodeId: string,
  at: number,
  item: (
    id: string,
    nodeId: string,
    startedAt: number,
    title: string | null,
    body: Record<string, unknown> & { readonly type: string },
  ) => void,
) {
  const key = `delegated-task:${enc(`command:mcp:${uuid()}:delegate-task:${uuid()}`)}`;
  const subagentId = `node:${key}`;
  const look = LOOKS[int(0, 1)]!;
  const title = words(38).replaceAll("\n", " ").trim();
  const chat = openChat({
    id: `thread:${key}`,
    look,
    at,
    title,
    parent: { chat: parent, subagentId },
  });
  const prompt = words(longTail(1_500, 8_000));
  const result = words(longTail(1_400, 8_000));
  const done = iso(at + 600_000);
  const shared = {
    origin: "app_owned",
    driver: look.driver,
    providerInstanceId: look.instance,
    childThreadId: chat.id,
    prompt,
    result,
  };
  const payload = {
    id: subagentId,
    threadId: parent.id,
    runId,
    parentNodeId,
    createdBy: "agent",
    providerThreadId: chat.providerThreadId,
    nativeTaskRef: null,
    ...shared,
    title,
    model: look.model,
    modelSelection: { instanceId: look.instance, model: look.model },
    completionWake: "settled_only",
    completionDelivery: { state: "delivered", observedByRunId: runId },
    status: "completed",
    startedAt: iso(at),
    completedAt: done,
    updatedAt: done,
  };
  insert(`${P}subagents`, {
    subagent_id: subagentId,
    thread_id: parent.id,
    run_id: runId,
    parent_node_id: parentNodeId,
    provider: look.driver,
    provider_thread_id: chat.providerThreadId,
    child_thread_id: chat.id,
    origin: "app_owned",
    status: "completed",
    started_at: iso(at),
    completed_at: done,
    updated_at: done,
    payload_json: JSON.stringify(payload),
    driver: look.driver,
    provider_instance_id: look.instance,
  });
  for (const type of ["subagent_spawn", "subagent_result"]) {
    const [source, target] = type === "subagent_spawn" ? [parent, chat] : [chat, parent];
    const id = `context-transfer:type:${type}:source-thread:${enc(source.id)}:target-thread:${enc(target.id)}:${uuid()}`;
    insert(`${P}context_transfers`, {
      context_transfer_id: id,
      source_thread_id: source.id,
      target_thread_id: target.id,
      target_run_id: null,
      type,
      status: "consumed",
      source_provider: source.look.driver,
      target_provider: target.look.driver,
      updated_at: done,
      payload_json: JSON.stringify({
        id,
        type,
        sourceThreadId: source.id,
        targetThreadId: target.id,
        sourcePoint: { threadId: source.id },
        basePoint: null,
        sourceProviderInstanceId: source.look.instance,
        targetProviderInstanceId: target.look.instance,
        targetRunId: null,
        status: "consumed",
        resolution: null,
        createdBy: "agent",
        error: null,
        createdAt: iso(at),
        updatedAt: done,
        consumedAt: done,
      }),
      source_provider_instance_id: source.look.instance,
      target_provider_instance_id: target.look.instance,
    });
  }
  // The full prompt stays in the event log for good: later rows point at it.
  event("subagent.updated", parent.id, at, payload, { keep: true });
  item(`turn-item:${key}`, subagentId, at, title, { type: "subagent", subagentId, ...shared });
  working.push({
    chat,
    turnsLeft: random() < 0.8 ? 1 : 2,
    steps: () => longTail(22, 200),
    spawns: () => 0,
  });
}

// ---- The months ---------------------------------------------------------------------------------

// About 30 MB a day once ageing has been over it, and the last days weigh more.
const days = Math.max(4, Math.round(targetBytes / 38e6));
const start = NOW - days * DAY;
const longChats = cli.long
  .split(",")
  .filter(Boolean)
  .map((steps) => ({
    steps: Number(steps),
    chat: openChat({
      id: `long-${steps}`,
      look: RUNNABLE,
      at: start,
      title: `A chat of ${Number(steps).toLocaleString("en-US")} steps`,
      project: projects[0]!,
    }),
  }));
const pageSize = Number(db.prepare("PRAGMA page_size").get()!.page_size);
const pageCount = db.prepare("PRAGMA page_count");
const size = () => Number(pageCount.get()!.page_count) * pageSize;
const seededBytes = size();
const CHATS_AT_WORK = 40;
let chats = 0;
let roots = 0;
let lastLine = 0;
db.exec("BEGIN");
// Many chats take turns; the dates run so that the wanted size is reached today.
while (true) {
  const share = Math.min(1, (size() - seededBytes) / (targetBytes - seededBytes));
  // The last week weighs more: whole outputs, and the events of two days. It gets a quarter.
  const lastWeek = 7 / days;
  const passed =
    share < 0.75
      ? (share / 0.75) * (1 - lastWeek)
      : 1 - lastWeek + ((share - 0.75) / 0.25) * lastWeek;
  const at = Math.min(NOW - 600_000, start + (NOW - start) * passed);
  if (share >= 1) break;
  for (const long of longChats) {
    // A little ahead of the calendar, so its last turns are certain to be written.
    while (long.chat.items < long.steps * Math.min(1, share * 1.02)) {
      writeTurn(long.chat, at, longTail(9, 60), random() < 0.05 ? 1 : 0);
    }
  }
  while (roots < CHATS_AT_WORK) {
    chats += 1;
    roots += 1;
    working.push({
      chat: openChat({
        id: uuid(),
        look: LOOKS[int(0, 1)]!,
        at,
        title: words(34).replaceAll("\n", " ").trim(),
      }),
      turnsLeft: longTail(6, 80),
      steps: () => longTail(14, 120),
      spawns: () => (random() < 0.3 ? int(1, 4) : 0),
    });
  }
  const index = int(0, working.length - 1);
  const work = working[index]!;
  const endedAt = writeTurn(work.chat, at, work.steps(), work.spawns());
  work.turnsLeft -= 1;
  if (work.turnsLeft <= 0) {
    closeChat(work.chat, endedAt);
    if (!work.chat.parent) roots -= 1;
    working.splice(index, 1);
  }
  if (performance.now() - lastLine > 15_000) {
    lastLine = performance.now();
    console.log(`${(size() / 1e9).toFixed(2)} GB, ${iso(at).slice(0, 10)}, ${chats} chats`);
  }
}
for (const { chat } of working) closeChat(chat, NOW - 900_000);
for (const { chat } of longChats) closeChat(chat, NOW - 700_000);
db.exec("COMMIT; ANALYZE; PRAGMA journal_mode = WAL;");
const total = (table: string) => Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n);
console.log(
  `${(size() / 1e9).toFixed(2)} GB over ${days} days: ${total(`${P}threads`)} chats and subagents, ${total(`${P}runs`)} turns, ${total(`${P}turn_items`)} steps, ${total("orchestration_events")} events`,
);
db.close();
