import { SECRET_REQUEST_TURN_ITEM_ID_PREFIX } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import {
  pendingAccountMoveThreadSql,
  pendingProviderThreadSql,
  routableSubagentSql,
  shellLiveChildSubagentSql,
  turnDeliverySubagentSql,
} from "../startupLookupSql.ts";

const SECRET_REQUEST_TURN_ITEM_ID_PREFIX_END =
  SECRET_REQUEST_TURN_ITEM_ID_PREFIX.slice(0, -1) +
  String.fromCharCode(
    SECRET_REQUEST_TURN_ITEM_ID_PREFIX.charCodeAt(SECRET_REQUEST_TURN_ITEM_ID_PREFIX.length - 1) +
      1,
  );

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Trigger-maintained lookup tables avoid building full-table indexes over
  // orchestration_v2_projection_turn_items while making pending-secret shell
  // reads and unread-steer startup recovery O(pending) instead of scanning
  // every historical secret request or every user message.
  yield* sql`
    CREATE TABLE orchestration_v2_pending_secret_requests (
      turn_item_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_pending_secret_requests_thread_idx
      ON orchestration_v2_pending_secret_requests(thread_id, updated_at DESC, turn_item_id DESC)
  `;
  yield* sql`
    INSERT INTO orchestration_v2_pending_secret_requests (turn_item_id, thread_id, updated_at)
    SELECT turn_item_id, thread_id, updated_at
    FROM orchestration_v2_projection_turn_items
      INDEXED BY sqlite_autoindex_orchestration_v2_projection_turn_items_1
    WHERE turn_item_id >= ${SECRET_REQUEST_TURN_ITEM_ID_PREFIX}
      AND turn_item_id < ${SECRET_REQUEST_TURN_ITEM_ID_PREFIX_END}
      AND type = 'secret_request'
      AND status = 'waiting'
  `;
  yield* sql`
    CREATE TRIGGER orchestration_v2_pending_secret_requests_ai
    AFTER INSERT ON orchestration_v2_projection_turn_items
    WHEN new.type = 'secret_request' AND new.status = 'waiting'
    BEGIN
      INSERT OR REPLACE INTO orchestration_v2_pending_secret_requests (turn_item_id, thread_id, updated_at)
      VALUES (new.turn_item_id, new.thread_id, new.updated_at);
    END
  `;
  yield* sql`
    CREATE TRIGGER orchestration_v2_pending_secret_requests_au
    AFTER UPDATE ON orchestration_v2_projection_turn_items
    WHEN old.type = 'secret_request' OR new.type = 'secret_request'
    BEGIN
      DELETE FROM orchestration_v2_pending_secret_requests WHERE turn_item_id = old.turn_item_id;
      INSERT OR REPLACE INTO orchestration_v2_pending_secret_requests (turn_item_id, thread_id, updated_at)
      SELECT new.turn_item_id, new.thread_id, new.updated_at
      WHERE new.type = 'secret_request' AND new.status = 'waiting';
    END
  `;
  yield* sql`
    CREATE TRIGGER orchestration_v2_pending_secret_requests_ad
    AFTER DELETE ON orchestration_v2_projection_turn_items
    WHEN old.type = 'secret_request'
    BEGIN
      DELETE FROM orchestration_v2_pending_secret_requests WHERE turn_item_id = old.turn_item_id;
    END
  `;

  yield* sql`
    CREATE TABLE orchestration_v2_pending_user_messages (
      turn_item_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      run_id TEXT
    )
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_pending_user_messages_thread_idx
      ON orchestration_v2_pending_user_messages(thread_id)
  `;
  yield* sql`
    INSERT INTO orchestration_v2_pending_user_messages (turn_item_id, thread_id, run_id)
    SELECT turn_item_id, thread_id, run_id
    FROM orchestration_v2_projection_turn_items
      INDEXED BY orchestration_v2_projection_turn_items_user_message_idx
    WHERE type = 'user_message'
      AND status = 'pending'
  `;
  yield* sql`
    CREATE TRIGGER orchestration_v2_pending_user_messages_ai
    AFTER INSERT ON orchestration_v2_projection_turn_items
    WHEN new.type = 'user_message' AND new.status = 'pending'
    BEGIN
      INSERT OR REPLACE INTO orchestration_v2_pending_user_messages (turn_item_id, thread_id, run_id)
      VALUES (new.turn_item_id, new.thread_id, new.run_id);
    END
  `;
  yield* sql`
    CREATE TRIGGER orchestration_v2_pending_user_messages_au
    AFTER UPDATE ON orchestration_v2_projection_turn_items
    WHEN (old.type = 'user_message' AND old.status = 'pending')
      OR (new.type = 'user_message' AND new.status = 'pending')
    BEGIN
      DELETE FROM orchestration_v2_pending_user_messages WHERE turn_item_id = old.turn_item_id;
      INSERT OR REPLACE INTO orchestration_v2_pending_user_messages (turn_item_id, thread_id, run_id)
      SELECT new.turn_item_id, new.thread_id, new.run_id
      WHERE new.type = 'user_message' AND new.status = 'pending';
    END
  `;
  yield* sql`
    CREATE TRIGGER orchestration_v2_pending_user_messages_ad
    AFTER DELETE ON orchestration_v2_projection_turn_items
    WHEN old.type = 'user_message' AND old.status = 'pending'
    BEGIN
      DELETE FROM orchestration_v2_pending_user_messages WHERE turn_item_id = old.turn_item_id;
    END
  `;

  // Partial indexes on small projection tables (thousands of rows) so shell
  // reads, turn start, and startup recovery skip completed history payloads.
  yield* sql`
    CREATE INDEX orchestration_v2_projection_subagents_shell_live_idx
      ON orchestration_v2_projection_subagents(thread_id, subagent_id)
      WHERE ${sql.literal(shellLiveChildSubagentSql())}
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_subagents_routable_idx
      ON orchestration_v2_projection_subagents(thread_id, child_thread_id, provider_thread_id)
      WHERE ${sql.literal(routableSubagentSql())}
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_subagents_turn_delivery_idx
      ON orchestration_v2_projection_subagents(thread_id, subagent_id)
      WHERE ${sql.literal(turnDeliverySubagentSql())}
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_subagents_native_live_idx
      ON orchestration_v2_projection_subagents(thread_id)
      WHERE origin = 'provider_native' AND status IN ('pending', 'running', 'waiting')
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_provider_threads_recovery_idx
      ON orchestration_v2_projection_provider_threads(thread_id, provider_thread_id, owner_node_id)
      WHERE ${sql.literal(pendingProviderThreadSql())}
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_provider_sessions_live_idx
      ON orchestration_v2_projection_provider_sessions(provider_session_id, thread_id)
      WHERE status NOT IN ('stopped', 'error')
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_threads_pending_account_move_idx
      ON orchestration_v2_projection_threads(thread_id)
      WHERE ${sql.literal(pendingAccountMoveThreadSql())}
  `;
});
