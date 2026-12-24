import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { deleteEvents } from "./EventLogDelete.ts";

it.effect("deletes exactly the events asked for, in small batches", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      WITH RECURSIVE number(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM number WHERE n < 300)
      INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
        actor_kind, payload_json, metadata_json, application_event_version
      )
      SELECT 'event-' || n, 'thread', 'thread', n, 'turn-item.updated', '2026-01-01', 'server',
        '{}', '{}', 2
      FROM number
    `;
    // 120 small events, then four that are each larger than a batch may be together.
    const small = Array.from({ length: 120 }, (_, index) => ({
      sequence: index * 2 + 1,
      bytes: 2,
    }));
    const large = [242, 244, 246, 248].map((sequence) => ({ sequence, bytes: 400 * 1024 }));
    const batches: Array<number> = [];
    const deleted = yield* Effect.provideService(
      deleteEvents([...small, ...large]),
      Statement.CurrentTransformer,
      (statement) => {
        batches.push(statement.compile()[1].length);
        return Effect.succeed(statement);
      },
    );
    assert.equal(deleted, 124);
    assert.deepEqual(batches, [50, 50, 21, 1, 1, 1]);

    const left = yield* sql<{ readonly sequence: number }>`
      SELECT sequence FROM orchestration_events ORDER BY sequence
    `;
    const gone = new Set([...small, ...large].map(({ sequence }) => sequence));
    assert.deepEqual(
      left.map(({ sequence }) => sequence),
      Array.from({ length: 300 }, (_, index) => index + 1).filter((n) => !gone.has(n)),
    );
    assert.equal(yield* deleteEvents([]), 0);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
