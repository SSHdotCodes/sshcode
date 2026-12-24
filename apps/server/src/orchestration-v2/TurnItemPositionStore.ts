import { OrchestrationV2TurnItem, RunId, ThreadId, TurnItemId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

export class TurnItemPositionStoreError extends Schema.TaggedError<TurnItemPositionStoreError>()(
  "TurnItemPositionStoreError",
  {
    threadId: ThreadId,
    turnItemId: TurnItemId,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

/** The run's ordinal as the caller knows it, else as stored; null without either. */
const RUN_ORDINAL = `COALESCE(?, (
    SELECT ordinal FROM orchestration_v2_projection_runs WHERE thread_id = ? AND run_id = ?
  ))`;
const ADD_POSITION = `
  INSERT INTO orchestration_v2_turn_item_positions (thread_id, turn_item_id, ordinal)
  SELECT added.thread_id, added.turn_item_id, COALESCE(
    (
      SELECT MAX(ordinal)
      FROM orchestration_v2_turn_item_positions
      WHERE thread_id = added.thread_id
        AND ordinal >= added.lower_bound
        AND ordinal <= added.lower_bound + 999999
    ),
    added.lower_bound
  ) + 1
  FROM (
    SELECT ? AS thread_id, ? AS turn_item_id, COALESCE(${RUN_ORDINAL}, 0) * 1000000 AS lower_bound
  ) AS added
  WHERE NOT EXISTS (
    SELECT 1 FROM orchestration_v2_turn_item_positions
    WHERE thread_id = added.thread_id AND turn_item_id = added.turn_item_id
  )
  RETURNING ordinal`;
const READ_POSITION = `
  SELECT (
    SELECT ordinal FROM orchestration_v2_turn_item_positions
    WHERE thread_id = ? AND turn_item_id = ?
  ) AS ordinal, ${RUN_ORDINAL} AS run_ordinal`;
const MOVE_POSITION = `
  UPDATE orchestration_v2_turn_item_positions
  SET ordinal = (
    SELECT CASE WHEN MAX(ordinal) = ?1 THEN ?1 ELSE COALESCE(MAX(ordinal), ?2) + 1 END
    FROM orchestration_v2_turn_item_positions
    WHERE thread_id = ?4 AND ordinal >= ?2 AND ordinal <= ?3
  )
  WHERE thread_id = ?4 AND turn_item_id = ?5
  RETURNING ordinal`;

interface TurnItemPlacement {
  readonly threadId: ThreadId;
  readonly turnItemId: TurnItemId;
  readonly runId: RunId | null;
  readonly runOrdinal?: number;
  readonly moveToEnd?: boolean;
}

export interface TurnItemPositionStoreV2Shape {
  readonly allocate: (
    input: TurnItemPlacement,
  ) => Effect.Effect<number, TurnItemPositionStoreError>;
  readonly normalize: NodeSqliteClient.WithDirect<
    (
      item: OrchestrationV2TurnItem,
      runOrdinal?: number,
      moveToEnd?: boolean,
    ) => Effect.Effect<OrchestrationV2TurnItem, TurnItemPositionStoreError>,
    (db: NodeSqliteClient.DirectSql, item: OrchestrationV2TurnItem) => OrchestrationV2TurnItem
  >;
  /** Forgets positions read for a run that now has another ordinal. */
  readonly noteRun?: (runId: RunId, ordinal: number) => void;
  /** Clears cached positions if a surrounding transaction rolls back. */
  readonly resetCache?: () => void;
}

export class TurnItemPositionStoreV2 extends Context.Service<
  TurnItemPositionStoreV2,
  TurnItemPositionStoreV2Shape
>()("t3/orchestration-v2/TurnItemPositionStore/TurnItemPositionStoreV2") {}

/** Counts changes to the positions table made outside `allocate`, per database. */
const outsideChanges = new WeakMap<SqlClient.SqlClient, number>();
/** Call after writing the positions table directly, so no store goes on with old positions. */
export const positionsChanged = (sql: SqlClient.SqlClient) =>
  Effect.sync(() => {
    outsideChanges.set(sql, (outsideChanges.get(sql) ?? 0) + 1);
  });

export const layer: Layer.Layer<TurnItemPositionStoreV2, never, SqlClient.SqlClient> = Layer.effect(
  TurnItemPositionStoreV2,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Positions of the items updated last, so a streaming item does not repeat the lookup on
    // every chunk. An entry holds only for the run it was read for, at that run's ordinal. A
    // position just given out is not `stored` yet: a caller's own transaction can still roll it
    // back, so the item's next update reads it once.
    const MAX_KNOWN_POSITIONS = 256;
    const knownPositions = new Map<
      string,
      { readonly runId: RunId | null; readonly ordinal: number; readonly stored: boolean }
    >();
    let seenChanges = outsideChanges.get(sql);
    const positionKey = (threadId: ThreadId, turnItemId: TurnItemId) =>
      `${threadId}\u0000${turnItemId}`;
    const rememberPosition = (key: string, runId: RunId | null, ordinal: number, stored = true) => {
      knownPositions.delete(key);
      knownPositions.set(key, { runId, ordinal, stored });
      if (knownPositions.size > MAX_KNOWN_POSITIONS) {
        const oldest = knownPositions.keys().next().value;
        if (oldest !== undefined) knownPositions.delete(oldest);
      }
    };

    const place = (
      db: NodeSqliteClient.DirectSql,
      {
        threadId,
        turnItemId,
        runId,
        runOrdinal: suppliedRunOrdinal,
        moveToEnd = false,
      }: TurnItemPlacement,
    ): number => {
      const changes = outsideChanges.get(sql);
      if (changes !== seenChanges) {
        seenChanges = changes;
        knownPositions.clear();
      }
      const cacheKey = positionKey(threadId, turnItemId);
      const cached = knownPositions.get(cacheKey);
      if (
        !moveToEnd &&
        suppliedRunOrdinal === undefined &&
        cached?.stored === true &&
        cached.runId === runId
      ) {
        rememberPosition(cacheKey, runId, cached.ordinal);
        return cached.ordinal;
      }
      // Anything else may move the item, or its run.
      knownPositions.delete(cacheKey);
      const run = [suppliedRunOrdinal ?? null, threadId, runId] as const;
      // Most items not seen lately are new, so take the next free position first. The insert does
      // nothing for an item that has one, and the statement below then looks at it.
      const added =
        moveToEnd || cached !== undefined
          ? undefined
          : db.get<{ readonly ordinal: number }>(ADD_POSITION, threadId, turnItemId, ...run);
      if (added !== undefined) {
        if (suppliedRunOrdinal === undefined)
          rememberPosition(cacheKey, runId, added.ordinal, false);
        return added.ordinal;
      }
      // A streaming item checks both its saved position and its run's range.
      const existing = db.get<{
        readonly ordinal: number | null;
        readonly run_ordinal: number | null;
      }>(READ_POSITION, threadId, turnItemId, ...run);
      const current = existing?.ordinal ?? null;
      const runOrdinal = existing?.run_ordinal ?? null;
      const lowerBound = runOrdinal === null ? 0 : runOrdinal * 1_000_000;
      const upperBound = lowerBound + 999_999;
      // A steer that missed its turn starts the next run; it moves into that run's range.
      if (
        current !== null &&
        !moveToEnd &&
        (runOrdinal === null || (current >= lowerBound && current <= upperBound))
      ) {
        if (suppliedRunOrdinal === undefined) rememberPosition(cacheKey, runId, current);
        return current;
      }
      const given =
        current === null
          ? db.get<{ readonly ordinal: number }>(ADD_POSITION, threadId, turnItemId, ...run)
          : db.get<{ readonly ordinal: number }>(
              MOVE_POSITION,
              current,
              lowerBound,
              upperBound,
              threadId,
              turnItemId,
            );
      if (given === undefined) throw new Error("Position allocation returned no row.");
      return given.ordinal;
    };
    const placed = (item: OrchestrationV2TurnItem, ordinal: number): OrchestrationV2TurnItem =>
      item.ordinal === ordinal ? item : { ...item, ordinal };

    const allocate: TurnItemPositionStoreV2Shape["allocate"] = (input) =>
      NodeSqliteClient.direct(
        sql,
        (db) => place(db, input),
        (cause) =>
          new TurnItemPositionStoreError({
            threadId: input.threadId,
            turnItemId: input.turnItemId,
            cause,
          }),
      );

    return TurnItemPositionStoreV2.of({
      allocate,
      normalize: NodeSqliteClient.withDirect(
        (item: OrchestrationV2TurnItem, runOrdinal?: number, moveToEnd = false) =>
          allocate({
            threadId: item.threadId,
            moveToEnd,
            turnItemId: item.id,
            runId: item.runId,
            ...(runOrdinal === undefined ? {} : { runOrdinal }),
          }).pipe(Effect.map((ordinal) => placed(item, ordinal))),
        (db: NodeSqliteClient.DirectSql, item: OrchestrationV2TurnItem) =>
          placed(
            item,
            place(db, { threadId: item.threadId, turnItemId: item.id, runId: item.runId }),
          ),
      ),
      noteRun: (runId, ordinal) => {
        for (const [key, known] of knownPositions) {
          if (known.runId === runId && Math.floor(known.ordinal / 1_000_000) !== ordinal)
            knownPositions.delete(key);
        }
      },
      resetCache: () => {
        knownPositions.clear();
      },
    });
  }),
);
