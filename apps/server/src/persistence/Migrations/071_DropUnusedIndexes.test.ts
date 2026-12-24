import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import { UNUSED_INDEXES } from "./071_DropUnusedIndexes.ts";

it.effect("drops the indexes no query reads and nothing else", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const indexes = sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'index' ORDER BY name
    `.pipe(Effect.map((rows) => rows.map((row) => row.name)));
    yield* runMigrations({ toMigrationInclusive: 70 });
    const before = yield* indexes;
    assert.includeMembers(before, [...UNUSED_INDEXES]);
    assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 71 }), [
      [71, "DropUnusedIndexes"],
    ]);
    const dropped = new Set<string>(UNUSED_INDEXES);
    assert.deepStrictEqual(
      yield* indexes,
      before.filter((name) => !dropped.has(name)),
    );
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
