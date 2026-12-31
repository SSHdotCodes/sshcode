import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as Statement from "effect/sql/Statement";
import * as Tracer from "effect/Tracer";
import * as Sqlite from "../persistence/Sqlite.ts";
import { countPersonalWords, makePersonalWordsReader } from "./personalWords.ts";

describe("countPersonalWords", () => {
  it.effect("counts words the owner types at least twice, lowercased", () =>
    Effect.gen(function* () {
      expect(
        yield* countPersonalWords(["have agy check Kubo", "agy and kubo again", "once only"]),
      ).toEqual([
        { word: "agy", count: 2 },
        { word: "kubo", count: 2 },
      ]);
    }),
  );

  it.effect("skips code, links, paths and emails", () =>
    Effect.gen(function* () {
      const texts = [
        "run `pnpm exec vitest` then ```\nconst foo = bar\n``` see https://example.com/path",
        "run `pnpm exec vitest` in ~/repo/apps and mail someone@example.com",
      ];
      expect(yield* countPersonalWords(texts)).toEqual([{ word: "run", count: 2 }]);
    }),
  );

  it.effect("keeps apostrophes inside words but not trailing ones", () =>
    Effect.gen(function* () {
      expect(yield* countPersonalWords(["don't stop", "don't the dogs' bowls", "dogs"])).toEqual([
        { word: "dogs", count: 2 },
        { word: "don't", count: 2 },
      ]);
    }),
  );

  it.effect("lets other work go on while it counts thousands of messages", () =>
    Effect.gen(function* () {
      let turns = 0;
      const other = yield* Effect.forkChild(
        Effect.forever(
          Effect.andThen(
            Effect.sync(() => (turns += 1)),
            Effect.yieldNow,
          ),
        ),
      );
      const words = yield* countPersonalWords(Array(2_000).fill("kubo ".repeat(200)));
      yield* Fiber.interrupt(other);
      expect(words).toEqual([{ word: "kubo", count: 400_000 }]);
      // Two million characters. In one go, nothing else had more than its first turn.
      expect(turns).toBeGreaterThan(10);
    }),
  );
});

it.effect("windows that connect share one count of the owner's words", () =>
  Effect.gen(function* () {
    let reads = 0;
    const tracer = Tracer.make({
      span(options) {
        if (options.name === "sqlite") reads += 1;
        return new Tracer.NativeSpan(options);
      },
    });
    // Each connection makes its own reader. Two ask at once, one comes later.
    const ask = Effect.flatMap(makePersonalWordsReader, (reader) => reader.full);
    yield* Effect.all([ask, ask], { concurrency: "unbounded" }).pipe(
      Effect.andThen(ask),
      Effect.withTracer(tracer),
      Effect.provideService(Statement.SpanPropagationEnabled, true),
    );
    // What the owner typed, and what agents replied.
    expect(reads).toBe(2);
  }).pipe(Effect.provide(Sqlite.layerMemory)),
);

it.effect("gives a short first count, then the last complete one while a new count is due", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const insert = (id: string, role: string, text: string) => sql`
      INSERT INTO orchestration_v2_projection_messages
        (message_id,thread_id,role,streaming,created_at,updated_at,payload_json)
      VALUES (${id},'fixture',${role},0,'','',${JSON.stringify({ createdBy: "user", creationSource: "web", text })})`;
    yield* insert("old", "user", "first first");

    yield* insert("new", "assistant", "latest latest");
    yield* sql`UPDATE orchestration_v2_projection_messages SET rowid=10000 WHERE message_id='new'`;
    const { preview, full } = yield* makePersonalWordsReader;
    const latest = { word: "latest", count: 2 };
    expect(yield* preview).toEqual({ words: [latest], refreshing: true });
    const counted = yield* full;
    expect(counted).toEqual({ words: [{ word: "first", count: 2 }, latest] });
    expect(yield* preview).toBe(counted);
    yield* insert("later", "user", "later later later");
    yield* TestClock.adjust("31 minutes");
    expect(yield* preview).toEqual({ ...counted, refreshing: true });
    expect((yield* full).words[0]).toEqual({ word: "later", count: 3 });
  }).pipe(Effect.provide(Sqlite.layerMemory)),
);
