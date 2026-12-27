import {
  isOverviewThreadId,
  NeedsYouError,
  OrchestrationV2PlanArtifact,
  OrchestrationV2RuntimeRequestJson,
  OrchestrationV2TurnItemJson,
  RunId,
  ThreadId,
  type NeedsYouInput,
  type NeedsYouItem,
  type NeedsYouSnapshot,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
  type TeamBoardPost,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as TeamBoard from "../teamBoard/TeamBoard.ts";
import {
  NEEDS_YOU_TRACKER_LIMIT,
  NeedsYouTracker,
  type DiedMonitor,
  type StoppedRun,
} from "./NeedsYouTracker.ts";

/**
 * Every read is bounded by an index: the pending-only request index, the
 * turn-item primary key range for secret cards, and per-thread lookups for
 * plans and tracked entries. NeedsYou.test.ts checks the plans.
 *
 * Cards stay open for months, so a limit keeps the newest, and the ones in chats the
 * person put away (no client shows those) take no place.
 */
export const NEEDS_YOU_SQL = {
  pendingRequests: `
    SELECT request.thread_id AS thread_id, request.payload_json AS request_json,
      (SELECT item.payload_json FROM orchestration_v2_projection_turn_items AS item
        INDEXED BY orchestration_v2_projection_turn_items_node_ordinal_idx
        WHERE item.node_id = request.node_id
          AND item.type IN ('approval_request', 'user_input_request')
          AND json_extract(item.payload_json, '$.requestId') = request.runtime_request_id
        ORDER BY item.ordinal DESC LIMIT 1) AS item_json
    FROM orchestration_v2_projection_runtime_requests AS request
      INDEXED BY orchestration_v2_projection_requests_recovery_idx
    CROSS JOIN orchestration_v2_projection_threads AS thread
      ON thread.thread_id = request.thread_id
    WHERE request.status = 'pending'
      AND request.kind NOT IN ('auth_refresh', 'dynamic_tool_call')
      AND thread.archived_at IS NULL AND thread.deleted_at IS NULL
    ORDER BY request.created_at DESC
    LIMIT 200`,
  pendingSecrets: `
    SELECT item.thread_id AS thread_id, item.payload_json AS payload_json
    FROM orchestration_v2_projection_turn_items AS item
    CROSS JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = item.thread_id
    WHERE item.turn_item_id >= 'turn-item:secret-request:'
      AND item.turn_item_id < 'turn-item:secret-request;'
      AND item.type = 'secret_request' AND item.status = 'waiting'
      AND thread.archived_at IS NULL AND thread.deleted_at IS NULL
    ORDER BY item.updated_at DESC
    LIMIT 100`,
  activePlans: `
    SELECT plan.payload_json AS payload_json,
      (SELECT COALESCE(run.completed_at, run.requested_at) FROM orchestration_v2_projection_runs AS run
        WHERE run.run_id = plan.run_id) AS ready_at
    FROM orchestration_v2_projection_plans AS plan
      INDEXED BY orchestration_v2_projection_plans_thread_idx
    WHERE plan.thread_id IN (SELECT value FROM json_each(?))
      AND plan.kind = 'proposed_plan' AND plan.status = 'active'`,
  restartLimits: `
    SELECT item.thread_id, item.run_id, item.updated_at
    FROM orchestration_v2_projection_turn_items AS item
    CROSS JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = item.thread_id
    WHERE item.turn_item_id >= 'turn-item:restart-limit:' AND item.turn_item_id < 'turn-item:restart-limit;'
      AND item.type = 'system_notice' AND item.run_id IS NOT NULL
      AND thread.archived_at IS NULL AND thread.deleted_at IS NULL
      AND COALESCE(json_extract(thread.payload_json, '$.lastVisitedAt'), '') < item.updated_at
      AND item.run_id = (SELECT run.run_id FROM orchestration_v2_projection_runs AS run
        WHERE run.thread_id = thread.thread_id ORDER BY run.ordinal DESC LIMIT 1)
    ORDER BY item.updated_at DESC LIMIT ${NEEDS_YOU_TRACKER_LIMIT}`,
  trackedThreads: `
    SELECT thread.thread_id AS thread_id,
      thread.archived_at IS NOT NULL OR thread.deleted_at IS NOT NULL AS gone,
      json_extract(thread.payload_json, '$.lastVisitedAt') AS last_visited_at,
      (SELECT run.run_id FROM orchestration_v2_projection_runs AS run
        INDEXED BY orchestration_v2_projection_runs_thread_ordinal_idx
        WHERE run.thread_id = thread.thread_id ORDER BY run.ordinal DESC LIMIT 1) AS latest_run_id
    FROM orchestration_v2_projection_threads AS thread
    WHERE thread.thread_id IN (SELECT value FROM json_each(?))`,
} as const;

const decodeRequest = Schema.decodeUnknownOption(
  Schema.fromJsonString(OrchestrationV2RuntimeRequestJson),
);
const decodeTurnItem = Schema.decodeUnknownOption(
  Schema.fromJsonString(OrchestrationV2TurnItemJson),
);
const decodePlan = Schema.decodeUnknownOption(Schema.fromJsonString(OrchestrationV2PlanArtifact));
const encodeIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

const APPROVAL_KINDS = new Set([
  "command",
  "file-read",
  "file-change",
  "mcp-elicitation",
  "permission",
]);

/** An approval or question as one row, with what acting on it from the list needs. */
export function requestRow(
  threadId: ThreadId,
  request: OrchestrationV2RuntimeRequest,
  item: OrchestrationV2TurnItem | undefined,
): NeedsYouItem | null {
  if (request.status !== "pending" || isOverviewThreadId(threadId)) return null;
  const base = {
    id: `request:${request.id}`,
    threadId,
    at: request.createdAt,
    requestId: request.id,
    requestKind: request.kind,
    responseCapability: request.responseCapability.type,
  };
  if (request.kind === "user_input") {
    if (item?.type !== "user_input_request") return null;
    return {
      ...base,
      kind: "question",
      text: item.questions.map((question) => question.question).join("\n"),
      questions: item.questions.map((question) => ({
        id: question.id,
        header: question.header,
        question: question.question,
        ...(question.image === undefined ? {} : { image: question.image }),
        options: question.options.map((option) => ({
          label: option.label,
          description: option.description,
          ...(option.value === undefined ? {} : { value: option.value }),
          ...(option.image === undefined ? {} : { image: option.image }),
        })),
        ...(question.multiSelect === undefined ? {} : { multiSelect: question.multiSelect }),
      })),
    };
  }
  if (!APPROVAL_KINDS.has(request.kind)) return null;
  const approval = item?.type === "approval_request" ? item : undefined;
  return {
    ...base,
    kind: "approval",
    ...(approval?.prompt ? { text: approval.prompt } : {}),
    ...(approval?.appName ? { detail: approval.appName } : {}),
    ...(approval?.options === undefined
      ? {}
      : {
          approvalOptions: approval.options.map(({ decision, label }) => ({ decision, label })),
        }),
  };
}

export function secretRow(item: OrchestrationV2TurnItem): NeedsYouItem | null {
  if (item.type !== "secret_request" || item.secretStatus !== "pending") return null;
  return {
    kind: "secret",
    id: `secret:${item.id}`,
    threadId: item.threadId,
    at: item.startedAt ?? item.updatedAt,
    text: item.label,
    turnItemId: item.id,
    ...(item.apiKey === undefined ? {} : { detail: "API key" }),
  };
}

/** The plan's first heading, which is how plan cards title it. */
export function planTitle(markdown: string): string | undefined {
  for (const line of markdown.split("\n")) {
    const heading = /^#{1,6}\s+(.+?)\s*#*\s*$/u.exec(line.trim());
    if (heading?.[1]) return heading[1];
  }
  return undefined;
}

export function planRow(
  plan: OrchestrationV2PlanArtifact,
  readyAt: DateTime.Utc,
): NeedsYouItem | null {
  if (plan.kind !== "proposed_plan" || plan.status !== "active") return null;
  const title = planTitle(plan.markdown);
  return {
    kind: "plan",
    id: `plan:${plan.id}`,
    threadId: plan.threadId,
    at: readyAt,
    ...(title === undefined ? {} : { text: title }),
  };
}

export function boardRow(leadId: ThreadId, post: TeamBoardPost): NeedsYouItem {
  return {
    kind: "board-question",
    id: `board:${leadId}:${post.id}`,
    threadId: leadId,
    at: post.at,
    text: post.text,
    detail: post.author.name,
    postId: post.id,
  };
}

export function stoppedRunRow(entry: StoppedRun): NeedsYouItem {
  return {
    kind: "restart-stopped",
    id: `restart:${entry.threadId}:${entry.runId}`,
    threadId: entry.threadId,
    at: entry.at,
    runId: entry.runId,
    reason: entry.reason,
  };
}

export function diedMonitorRow(entry: DiedMonitor): NeedsYouItem {
  return {
    kind: "monitor-died",
    id: `monitor:${entry.monitorId}`,
    threadId: entry.threadId,
    at: entry.at,
    text: entry.description,
    monitorId: entry.monitorId,
  };
}

interface TrackedThreadState {
  readonly gone: boolean;
  readonly lastVisitedAt: DateTime.Utc | null;
  readonly latestRunId: RunId | null;
}

/**
 * A tracked entry stays until the person deals with it: opening or archiving
 * the chat clears both kinds, and any newer run clears a stopped run.
 */
export function trackedEntryCleared(
  entry: { readonly at: DateTime.Utc; readonly runId?: RunId },
  state: TrackedThreadState | undefined,
): boolean {
  if (state === undefined || state.gone) return true;
  if (
    state.lastVisitedAt !== null &&
    DateTime.isGreaterThanOrEqualTo(state.lastVisitedAt, entry.at)
  )
    return true;
  return entry.runId !== undefined && state.latestRunId !== entry.runId;
}

export class NeedsYou extends Context.Service<
  NeedsYou,
  { readonly list: (input: NeedsYouInput) => Effect.Effect<NeedsYouSnapshot, NeedsYouError> }
>()("t3/overview/NeedsYou") {}

const failure = (cause: unknown) =>
  Effect.logWarning("Could not read what needs the person.", { cause }).pipe(
    Effect.andThen(Effect.fail(new NeedsYouError({ message: "Could not read what needs you." }))),
  );

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const teamBoard = yield* Effect.serviceOption(TeamBoard.TeamBoard);

  const readTracked = Effect.fn("NeedsYou.readTracked")(function* () {
    const tracker = yield* NeedsYouTracker;
    const stopped = tracker.stoppedRuns();
    const limits = yield* sql.unsafe<{ thread_id: string; run_id: string; updated_at: string }>(
      NEEDS_YOU_SQL.restartLimits,
    );
    const restored = limits.map((row) =>
      stoppedRunRow({
        threadId: ThreadId.make(row.thread_id),
        runId: RunId.make(row.run_id),
        at: DateTime.makeUnsafe(row.updated_at),
        reason: "limit",
      }),
    );
    const monitors = tracker.diedMonitors();
    if (stopped.length === 0 && monitors.length === 0) return restored;
    const threadIds = [...new Set([...stopped, ...monitors].map((entry) => entry.threadId))];
    const rows = yield* sql.unsafe<{
      readonly thread_id: string;
      readonly gone: number;
      readonly last_visited_at: string | null;
      readonly latest_run_id: string | null;
    }>(NEEDS_YOU_SQL.trackedThreads, [encodeIds(threadIds)]);
    const states = new Map<string, TrackedThreadState>(
      rows.map((row) => [
        row.thread_id,
        {
          gone: row.gone === 1,
          lastVisitedAt:
            row.last_visited_at === null
              ? null
              : Option.getOrNull(DateTime.make(row.last_visited_at)),
          latestRunId: row.latest_run_id === null ? null : RunId.make(row.latest_run_id),
        },
      ]),
    );
    const items: NeedsYouItem[] = restored;
    for (const entry of stopped) {
      if (trackedEntryCleared(entry, states.get(entry.threadId))) {
        tracker.forgetStoppedRun(entry.threadId);
      } else if (!limits.some((row) => row.run_id === entry.runId))
        items.push(stoppedRunRow(entry));
    }
    for (const entry of monitors) {
      if (trackedEntryCleared(entry, states.get(entry.threadId))) {
        tracker.forgetDiedMonitor(entry.monitorId);
      } else items.push(diedMonitorRow(entry));
    }
    return items;
  });

  const list = (input: NeedsYouInput) =>
    Effect.gen(function* () {
      const [requests, secrets, plans] = yield* Effect.all([
        sql.unsafe<{
          readonly thread_id: string;
          readonly request_json: string;
          readonly item_json: string | null;
        }>(NEEDS_YOU_SQL.pendingRequests),
        sql.unsafe<{ readonly thread_id: string; readonly payload_json: string }>(
          NEEDS_YOU_SQL.pendingSecrets,
        ),
        input.planThreadIds === undefined || input.planThreadIds.length === 0
          ? Effect.succeed([])
          : sql.unsafe<{ readonly payload_json: string; readonly ready_at: string | null }>(
              NEEDS_YOU_SQL.activePlans,
              [encodeIds(input.planThreadIds)],
            ),
      ]);
      const items: NeedsYouItem[] = [];
      for (const row of requests) {
        const request = decodeRequest(row.request_json);
        if (Option.isNone(request)) continue;
        const item = row.item_json === null ? Option.none() : decodeTurnItem(row.item_json);
        const next = requestRow(
          ThreadId.make(row.thread_id),
          request.value,
          Option.getOrUndefined(item),
        );
        if (next !== null) items.push(next);
      }
      for (const row of secrets) {
        const item = decodeTurnItem(row.payload_json);
        const next = Option.isSome(item) ? secretRow(item.value) : null;
        if (next !== null) items.push(next);
      }
      for (const row of plans) {
        const plan = decodePlan(row.payload_json);
        const readyAt = row.ready_at === null ? Option.none() : DateTime.make(row.ready_at);
        const next =
          Option.isSome(plan) && Option.isSome(readyAt) ? planRow(plan.value, readyAt.value) : null;
        if (next !== null) items.push(next);
      }
      if (Option.isSome(teamBoard)) {
        for (const { leadId, post } of teamBoard.value.ownerQuestions()) {
          items.push(boardRow(leadId, post));
        }
      }
      items.push(...(yield* readTracked()));
      return { items };
    }).pipe(Effect.catch(failure), Effect.withSpan("NeedsYou.list"));

  return NeedsYou.of({ list });
});

export const layer = Layer.effect(NeedsYou, make);
