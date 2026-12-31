import type { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { WORKSPACE_PREPARATION_INPUT } from "./workspacePreparation.ts";

/** A command some agent's program runs: one it waits for, or one it moved to the background. */
export interface RunningCommand {
  /** Its turn item, also once it runs in the background. */
  readonly id: string;
  /** The program's own name for it in the background. */
  readonly taskId?: string;
  readonly threadId: ThreadId;
  readonly chatTitle: string | null;
  readonly fullAccess: boolean;
  /** Empty when only the program knows it. */
  readonly input: string;
  readonly title: string | null;
  /** Epoch ms; undefined when nothing says when it began. */
  readonly startedAt: number | undefined;
}

const Roster = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      taskId: Schema.String,
      kind: Schema.optional(Schema.String),
      runId: Schema.optional(Schema.String),
      description: Schema.optional(Schema.String),
    }),
  ),
);
const decodeRoster = Schema.decodeUnknownOption(Roster);

interface Item {
  readonly id: string;
  readonly nativeId: string | null;
  readonly startedAt: string | null;
  readonly input: string | null;
  readonly title: string | null;
}
interface Chat {
  readonly threadId: ThreadId;
  readonly chatTitle: string | null;
  readonly runtimeMode: string | null;
}

const epoch = (iso: string | null) => {
  const at = Date.parse(iso ?? "");
  return Number.isFinite(at) ? at : undefined;
};

/** Every command of every chat that ends with this server's agents, each of them once. */
export const readRunningCommands = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // The status lists let SQLite use the partial recovery indexes.
  const items = yield* sql<Item & Chat>`
    SELECT item.turn_item_id AS "id",
      json_extract(item.payload_json, '$.nativeItemRef.nativeId') AS "nativeId",
      json_extract(item.payload_json, '$.startedAt') AS "startedAt",
      json_extract(item.payload_json, '$.input') AS "input",
      json_extract(item.payload_json, '$.title') AS "title",
      item.thread_id AS "threadId", thread.title AS "chatTitle",
      thread.runtime_mode AS "runtimeMode"
    FROM orchestration_v2_projection_turn_items AS item
      INDEXED BY orchestration_v2_projection_turn_items_recovery_idx
    LEFT JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = item.thread_id
    WHERE item.type IN ('command_execution', 'dynamic_tool', 'subagent')
      AND item.status IN ('pending', 'running', 'waiting')
      AND item.type = 'command_execution'
      AND COALESCE(json_extract(item.payload_json, '$.input'), '') <> ${WORKSPACE_PREPARATION_INPUT}
  `;
  const rosters = yield* sql<
    Chat & { readonly providerThreadId: string; readonly tasks: string | null }
  >`
    SELECT provider.provider_thread_id AS "providerThreadId",
      json_extract(provider.payload_json, '$.pendingBackgroundTasks') AS "tasks",
      provider.thread_id AS "threadId", thread.title AS "chatTitle",
      thread.runtime_mode AS "runtimeMode"
    FROM orchestration_v2_projection_provider_threads AS provider
      INDEXED BY orchestration_v2_projection_provider_threads_recovery_idx
    LEFT JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = provider.thread_id
    WHERE provider.status = 'active'
      OR CASE WHEN json_valid(provider.payload_json)
        THEN json_array_length(provider.payload_json, '$.pendingBackgroundTasks') > 0
        ELSE 0 END
  `;
  const commands: RunningCommand[] = [];
  const chat = ({ threadId, chatTitle, runtimeMode }: Chat) => ({
    threadId,
    chatTitle,
    fullAccess: runtimeMode === "full-access",
  });
  for (const item of items)
    commands.push({
      ...chat(item),
      id: item.id,
      input: item.input ?? "",
      title: item.title,
      startedAt: epoch(item.startedAt),
    });
  // Providers can reuse the same task id in two chats or in a later run.
  const shown = Map.groupBy(items, (item) => item.threadId);
  for (const roster of rosters) {
    for (const task of Option.getOrElse(decodeRoster(roster.tasks), () => [])) {
      if (
        task.kind !== "command" ||
        shown.get(roster.threadId)?.some(({ nativeId }) => nativeId === task.taskId)
      )
        continue;
      // Claude Code answers a background command at once, and only that answer names both.
      const [item] =
        task.runId === undefined
          ? []
          : yield* sql<Item>`
              SELECT turn_item_id AS "id", NULL AS "nativeId",
                json_extract(payload_json, '$.startedAt') AS "startedAt",
                json_extract(payload_json, '$.input') AS "input",
                json_extract(payload_json, '$.title') AS "title"
              FROM orchestration_v2_projection_turn_items
              WHERE run_id = ${task.runId} AND thread_id = ${roster.threadId} AND type = 'command_execution'
                AND instr(json_extract(payload_json, '$.output'), ${task.taskId}) > 0
              ORDER BY ordinal LIMIT 1
            `;
      commands.push({
        ...chat(roster),
        id:
          item?.id ??
          `${roster.providerThreadId}:${task.runId ? task.runId + ":" : ""}${task.taskId}`,
        taskId: task.taskId,
        input: item?.input ?? "",
        title: task.description ?? item?.title ?? null,
        startedAt: epoch(item?.startedAt ?? null),
      });
    }
  }
  return commands;
});
