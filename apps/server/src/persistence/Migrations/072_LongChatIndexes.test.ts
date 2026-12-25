import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import { LONG_CHAT_INDEXES } from "./072_LongChatIndexes.ts";

it.effect("widens the indexes of a chat's turns and keeps what older versions rely on", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const indexes = Effect.gen(function* () {
      const rows = yield* sql<{ readonly index_name: string; readonly column_name: string }>`
        SELECT index_list.name AS index_name, index_info.name AS column_name
        FROM sqlite_master AS indexed
        CROSS JOIN pragma_index_list(indexed.name) AS index_list
        CROSS JOIN pragma_index_info(index_list.name) AS index_info
        WHERE indexed.type = 'table'
        ORDER BY index_list.name, index_info.seqno
      `;
      const columns = new Map<string, Array<string>>();
      for (const row of rows)
        columns.set(row.index_name, [...(columns.get(row.index_name) ?? []), row.column_name]);
      return columns;
    });
    yield* runMigrations({ toMigrationInclusive: 71 });
    const before = yield* indexes;
    assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 72 }), [
      [72, "LongChatIndexes"],
    ]);
    const after = yield* indexes;
    assert.deepStrictEqual([...after.keys()], [...before.keys()]);
    for (const [name, columns] of before) {
      const now = after.get(name)!;
      if (name in LONG_CHAT_INDEXES) {
        assert.isAbove(now.length, columns.length, name);
        // An older version names these indexes and seeks by their first column.
        assert.equal(now[0], columns[0], name);
      } else assert.deepStrictEqual(now, columns, name);
    }
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
