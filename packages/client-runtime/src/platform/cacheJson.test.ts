import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { makeCheckpoint, makeRowsToJson, stringifyWith } from "./cacheJson.ts";

const encodeRows = Schema.encodeEffect(Schema.Array(Schema.Struct({ text: Schema.String })));

it.effect("writes changed rows only, and lets the host work when a slice is used up", () =>
  Effect.gen(function* () {
    let yields = 0;
    let encodedRows = 0;
    const rowsToJson = makeRowsToJson();
    const checkpoint = () => makeCheckpoint(Effect.sync(() => void yields++));
    const encode = (rows: ReadonlyArray<{ text: string }>) => {
      encodedRows += rows.length;
      return encodeRows(rows);
    };
    const rows = Array.from({ length: 70 }, (_, index) => ({ text: `row "${index}"` }));
    expect(yield* rowsToJson(rows, encode, checkpoint())).toBe(JSON.stringify(rows));
    expect([encodedRows, yields]).toEqual([70, 0]);

    const changed = rows.with(40, { text: "changed" });
    expect(yield* rowsToJson(changed, encode, checkpoint())).toBe(JSON.stringify(changed));
    expect([encodedRows, yields]).toEqual([71, 0]);

    const slow = (chunk: ReadonlyArray<{ text: string }>) =>
      TestClock.adjust("2 millis").pipe(Effect.andThen(encode(chunk)));
    const fresh = rows.map((row) => ({ ...row }));
    expect(yield* rowsToJson(fresh, slow, checkpoint())).toBe(JSON.stringify(fresh));
    // Five chunks of 16 rows, with a turn for the host between them.
    expect(yields).toBe(4);
    expect(yield* rowsToJson([], encode, checkpoint())).toBe("[]");
  }),
);

it.effect("does not guess which row a codec dropped", () =>
  Effect.gen(function* () {
    const rows = [{ text: "a" }, { text: "b" }];
    const drop = () => Effect.succeed([{ text: "b" }]);
    expect(yield* makeRowsToJson()(rows, drop, Effect.void)).toBeUndefined();
  }),
);

it("puts ready JSON where its field was", () => {
  const value = { a: 1, list: [], skipped: undefined, z: '"quoted"' };
  expect(stringifyWith(value, { list: "[1,2]", added: "{}" })).toBe(
    '{"a":1,"list":[1,2],"z":"\\"quoted\\"","added":{}}',
  );
});
