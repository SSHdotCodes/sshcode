/**
 * Stores the rows agents stream: messages, execution nodes and turn items.
 *
 * Nearly every write of a busy server is one of these, a few thousand a second with many agents
 * at work. So they are plain code and plain statements (`NodeSqliteClient.direct`): as an Effect
 * each, the steps between the statements cost as much as SQLite. `ProjectionStore.apply` and the
 * shared writes of `EventSink` both store them here.
 */
import {
  type OrchestrationV2ConversationMessage,
  OrchestrationV2ConversationMessageJson,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  OrchestrationV2ExecutionNodeJson,
  type OrchestrationV2TurnItem,
  OrchestrationV2TurnItemJson,
  preservesThreadActivityTime,
  type ThreadId,
} from "@t3tools/contracts";
import type * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import { takeEncodedPayload } from "../persistence/encodedEventPayload.ts";
import { shortNodePayload, STORES_SHORT_NODES } from "./nodePayload.ts";

type StreamedType = "message.updated" | "node.updated" | "turn-item.updated";
export type StreamedRowEvent = Extract<OrchestrationV2DomainEvent, { readonly type: StreamedType }>;

export const isStreamedRowEvent = (event: OrchestrationV2DomainEvent): event is StreamedRowEvent =>
  event.type === "turn-item.updated" ||
  event.type === "node.updated" ||
  event.type === "message.updated";

export const encodeNode = Schema.encodeSync(
  Schema.fromJsonString(OrchestrationV2ExecutionNodeJson),
);
const encodeMessage = Schema.encodeSync(
  Schema.fromJsonString(OrchestrationV2ConversationMessageJson),
);
const encodeTurnItem = Schema.encodeSync(Schema.fromJsonString(OrchestrationV2TurnItemJson));

// SQLite deletes and inserts an index entry again for every column an update names, changed or
// not, and the upserts name them all. An item, message or node already stored first gets an update
// that names only what changes while it runs, and that finds the row only while everything else is
// still the same. Otherwise the upsert runs.
const UPDATE_NODE = `
  UPDATE orchestration_v2_projection_nodes
  SET root_node_id = ?, kind = ?, status = ?, provider_thread_id = ?, runtime_request_id = ?,
    checkpoint_scope_id = ?, started_at = ?, completed_at = ?, payload_json = ?
  WHERE node_id = ? AND thread_id = ? AND run_id IS ? AND parent_node_id IS ?
    AND provider_turn_id IS ?`;
const UPSERT_NODE = `
  INSERT INTO orchestration_v2_projection_nodes (
    node_id, thread_id, run_id, parent_node_id, root_node_id, kind, status, provider_thread_id,
    provider_turn_id, runtime_request_id, checkpoint_scope_id, started_at, completed_at,
    payload_json
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(node_id) DO UPDATE SET
    thread_id = excluded.thread_id,
    run_id = excluded.run_id,
    parent_node_id = excluded.parent_node_id,
    root_node_id = excluded.root_node_id,
    kind = excluded.kind,
    status = excluded.status,
    provider_thread_id = excluded.provider_thread_id,
    provider_turn_id = excluded.provider_turn_id,
    runtime_request_id = excluded.runtime_request_id,
    checkpoint_scope_id = excluded.checkpoint_scope_id,
    started_at = excluded.started_at,
    completed_at = excluded.completed_at,
    payload_json = excluded.payload_json`;
const UPDATE_MESSAGE = `
  UPDATE orchestration_v2_projection_messages
  SET streaming = ?, updated_at = ?, payload_json = ?
  WHERE message_id = ? AND thread_id = ? AND run_id IS ? AND node_id IS ? AND role = ?
    AND created_at = ?`;
const UPSERT_MESSAGE = `
  INSERT INTO orchestration_v2_projection_messages (
    message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(message_id) DO UPDATE SET
    thread_id = excluded.thread_id,
    run_id = excluded.run_id,
    node_id = excluded.node_id,
    role = excluded.role,
    streaming = excluded.streaming,
    created_at = excluded.created_at,
    updated_at = excluded.updated_at,
    payload_json = excluded.payload_json`;
const UPDATE_TURN_ITEM = `
  UPDATE orchestration_v2_projection_turn_items
  SET provider_thread_id = ?, parent_item_id = ?, status = ?, updated_at = ?, payload_json = ?
  WHERE turn_item_id = ? AND thread_id = ? AND run_id IS ? AND node_id IS ?
    AND provider_turn_id IS ? AND ordinal = ? AND type = ?`;
const UPSERT_TURN_ITEM = `
  INSERT INTO orchestration_v2_projection_turn_items (
    turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
    parent_item_id, ordinal, type, status, updated_at, payload_json
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(turn_item_id) DO UPDATE SET
    thread_id = excluded.thread_id,
    run_id = excluded.run_id,
    node_id = excluded.node_id,
    provider_thread_id = excluded.provider_thread_id,
    provider_turn_id = excluded.provider_turn_id,
    parent_item_id = excluded.parent_item_id,
    ordinal = excluded.ordinal,
    type = excluded.type,
    status = excluded.status,
    updated_at = excluded.updated_at,
    payload_json = excluded.payload_json`;
// Several events at the start or end of a run share one time. Updating the row again would
// rebuild its JSON indexes. Check both copies in SQLite so even a replay can repair a stale one.
const TOUCH_THREAD = `
  UPDATE orchestration_v2_projection_threads
  SET updated_at = ?1, payload_json = json_set(payload_json, '$.updatedAt', ?1)
  WHERE thread_id = ?2
    AND (updated_at IS NOT ?1 OR json_extract(payload_json, '$.updatedAt') IS NOT ?1)`;

export function touchThread(
  db: NodeSqliteClient.DirectSql,
  threadId: ThreadId,
  time: DateTime.Utc,
) {
  db.run(TOUCH_THREAD, DateTime.formatIso(time), threadId);
}

/** The ids added last, at most `max` of them. */
function makeRecentIds(max: number) {
  const ids = new Set<string>();
  return {
    has: (id: string) => ids.has(id),
    add: (id: string) => {
      ids.delete(id);
      ids.add(id);
      if (ids.size <= max) return;
      const oldest = ids.values().next().value;
      if (oldest !== undefined) ids.delete(oldest);
    },
  };
}

const formatNullable = (time: DateTime.Utc | null) =>
  time === null ? null : DateTime.formatIso(time);

// SQLite can leave unchanged overflow pages alone when a record stays the same size.
// Give a growing reply room for more text with spaces after its closing brace. JSON
// readers ignore them. Only the two live projection rows get this room. The event log
// and finished reply always keep the original encoding.
const REPLY_BLOCK_BYTES = 4_096;
function growingReply(json: string) {
  if (json.length < 8_192) return json;
  const bytes = Buffer.byteLength(json);
  const room = Math.ceil(bytes / REPLY_BLOCK_BYTES) * REPLY_BLOCK_BYTES - bytes;
  return json.padEnd(json.length + room);
}

export function makeStreamedRowStore() {
  // These only say which statement to try first, so an entry left by a rollback costs one
  // statement and nothing else.
  const storedTurnItems = makeRecentIds(4_096);
  const storedMessages = makeRecentIds(1_024);
  const storedNodes = makeRecentIds(4_096);

  const storeNode = (db: NodeSqliteClient.DirectSql, node: OrchestrationV2ExecutionNode) => {
    const whole = takeEncodedPayload(node) ?? encodeNode(node);
    const payloadJson = STORES_SHORT_NODES ? shortNodePayload(whole) : whole;
    const startedAt = formatNullable(node.startedAt);
    const completedAt = formatNullable(node.completedAt);
    if (
      storedNodes.has(node.id) &&
      db.run(
        UPDATE_NODE,
        node.rootNodeId,
        node.kind,
        node.status,
        node.providerThreadId,
        node.runtimeRequestId,
        node.checkpointScopeId,
        startedAt,
        completedAt,
        payloadJson,
        node.id,
        node.threadId,
        node.runId,
        node.parentNodeId,
        node.providerTurnId,
      ).changes > 0
    )
      return;
    db.run(
      UPSERT_NODE,
      node.id,
      node.threadId,
      node.runId,
      node.parentNodeId,
      node.rootNodeId,
      node.kind,
      node.status,
      node.providerThreadId,
      node.providerTurnId,
      node.runtimeRequestId,
      node.checkpointScopeId,
      startedAt,
      completedAt,
      payloadJson,
    );
    storedNodes.add(node.id);
  };

  const storeMessage = (
    db: NodeSqliteClient.DirectSql,
    message: OrchestrationV2ConversationMessage,
  ) => {
    const encoded = takeEncodedPayload(message) ?? encodeMessage(message);
    const payloadJson =
      message.streaming && message.role === "assistant" ? growingReply(encoded) : encoded;
    const streaming = message.streaming ? 1 : 0;
    const createdAt = DateTime.formatIso(message.createdAt);
    const updatedAt = DateTime.formatIso(message.updatedAt);
    if (
      storedMessages.has(message.id) &&
      db.run(
        UPDATE_MESSAGE,
        streaming,
        updatedAt,
        payloadJson,
        message.id,
        message.threadId,
        message.runId,
        message.nodeId,
        message.role,
        createdAt,
      ).changes > 0
    )
      return;
    db.run(
      UPSERT_MESSAGE,
      message.id,
      message.threadId,
      message.runId,
      message.nodeId,
      message.role,
      streaming,
      createdAt,
      updatedAt,
      payloadJson,
    );
    storedMessages.add(message.id);
  };

  const storeTurnItem = (db: NodeSqliteClient.DirectSql, item: OrchestrationV2TurnItem) => {
    const encoded = takeEncodedPayload(item) ?? encodeTurnItem(item);
    const payloadJson =
      item.type === "assistant_message" && item.streaming ? growingReply(encoded) : encoded;
    // The pending-work index follows display activity. The JSON keeps
    // the original completion for orchestration and notification consumers.
    const status =
      item.type === "subagent" ? (item.childActivity?.status ?? item.status) : item.status;
    const updatedAt = DateTime.formatIso(item.updatedAt);
    if (
      storedTurnItems.has(item.id) &&
      db.run(
        UPDATE_TURN_ITEM,
        item.providerThreadId ?? null,
        item.parentItemId,
        status,
        updatedAt,
        payloadJson,
        item.id,
        item.threadId,
        item.runId,
        item.nodeId,
        item.providerTurnId,
        item.ordinal,
        item.type,
      ).changes > 0
    )
      return;
    db.run(
      UPSERT_TURN_ITEM,
      item.id,
      item.threadId,
      item.runId,
      item.nodeId,
      item.providerThreadId ?? null,
      item.providerTurnId,
      item.parentItemId,
      item.ordinal,
      item.type,
      status,
      updatedAt,
      payloadJson,
    );
    storedTurnItems.add(item.id);
  };

  return {
    /** Stores the row of one event. Its chat's time is `touchThreads`' part. */
    store: (db: NodeSqliteClient.DirectSql, event: StreamedRowEvent) => {
      switch (event.type) {
        case "node.updated":
          return storeNode(db, event.payload);
        case "message.updated":
          return storeMessage(db, event.payload);
        case "turn-item.updated": {
          const item = event.payload;
          storeTurnItem(db, item);
          // Steered notifications are user-role messages too. The trigger maintains
          // this lookup only for ordinary user_message rows. Keep unread notices in
          // it in the same commit so startup need not search every old turn.
          if (item.type === "notification") {
            if (item.status === "pending")
              db.run(
                "INSERT OR REPLACE INTO orchestration_v2_pending_user_messages (turn_item_id, thread_id, run_id) VALUES (?, ?, ?)",
                item.id,
                item.threadId,
                item.runId,
              );
            else
              db.run(
                "DELETE FROM orchestration_v2_pending_user_messages WHERE turn_item_id = ?",
                item.id,
              );
          }
          return;
        }
      }
    },
    /** Moves each chat to the time of its last event here, once however many it had. */
    touchThreads: (
      db: NodeSqliteClient.DirectSql,
      events: ReadonlyArray<OrchestrationV2DomainEvent>,
    ) => {
      const times = new Map<ThreadId, DateTime.Utc>();
      for (const event of events) {
        if (!preservesThreadActivityTime(event)) times.set(event.threadId, event.occurredAt);
      }
      for (const [threadId, time] of times) touchThread(db, threadId, time);
    },
  };
}
