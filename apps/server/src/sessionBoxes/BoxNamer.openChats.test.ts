import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { readOpenChatRequests } from "./BoxNamer.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const addChat = (id: string, state: { archivedAt?: string; deletedAt?: string } = {}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads
        (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
         created_at, updated_at, archived_at, deleted_at, payload_json)
      VALUES (${id}, 'p', ${`Title ${id}`}, 'codex', 'full-access', 'default',
        '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z',
        ${state.archivedAt ?? null}, ${state.deletedAt ?? null}, '{}')
    `;
  });

const addMessage = (
  id: string,
  threadId: string,
  minute: number,
  payload: Record<string, unknown> = {},
  role = "user",
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const at = `2026-12-01T10:${String(minute).padStart(2, "0")}:00.000Z`;
    yield* sql`
      INSERT INTO orchestration_v2_projection_messages
        (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
      VALUES (${id}, ${threadId}, NULL, NULL, ${role}, 0, ${at}, ${at},
        ${encodeJson({ createdBy: "user", creationSource: "web", text: "hi", ...payload })})
    `;
  });

it.layer(SqlitePersistence.layerMemory)("open chats waiting for a name", (it) => {
  it.effect("finds the latest message a user wrote in each open chat, oldest first", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* addChat("newest");
      yield* addMessage("newest-1", "newest", 1);
      yield* addMessage("newest-2", "newest", 30);
      // Later messages the user did not write: the server's, an agent's and a reply.
      yield* addChat("skips");
      yield* addMessage("skips-user", "skips", 5);
      yield* addMessage("skips-server", "skips", 40, { creationSource: "server" });
      yield* addMessage("skips-agent", "skips", 41, { createdBy: "agent" });
      yield* addMessage("skips-reply", "skips", 42, {}, "assistant");
      // Two at the same moment: the higher id wins, as in the chat itself.
      yield* addChat("tie");
      yield* addMessage("tie-a", "tie", 10);
      yield* addMessage("tie-b", "tie", 10);
      yield* addChat("no source");
      yield* addMessage("no-source", "no source", 20, { creationSource: undefined });
      yield* addChat("archived", { archivedAt: "2026-12-02T00:00:00.000Z" });
      yield* addMessage("archived-1", "archived", 2);
      yield* addChat("deleted", { deletedAt: "2026-12-02T00:00:00.000Z" });
      yield* addMessage("deleted-1", "deleted", 3);
      yield* addChat("only an agent");
      yield* addMessage("agent-1", "only an agent", 4, { createdBy: "agent" });

      assert.deepEqual(
        (yield* readOpenChatRequests(sql)).map((row) => [row.thread_id, row.title, row.message_id]),
        [
          ["skips", "Title skips", "skips-user"],
          ["tie", "Title tie", "tie-b"],
          ["no source", "Title no source", "no-source"],
          ["newest", "Title newest", "newest-2"],
        ],
      );
    }),
  );

  it.effect("never walks the message table", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const [query, parameters] = readOpenChatRequests(sql).compile();
      const plan = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, parameters);
      const messages = plan.map((row) => row.detail).filter((detail) => / [mr] /.test(detail));
      assert.isTrue(
        messages.some((detail) => detail.includes("messages_latest_user_authored_idx")),
        plan.map((row) => row.detail).join("\n"),
      );
      assert.isFalse(messages.some((detail) => detail.startsWith("SCAN")));
    }),
  );
});
