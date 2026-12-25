import * as NodeSqlite from "node:sqlite";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { releaseSqliteFiles } from "@t3tools/shared/sqliteFileReader";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { vi } from "vite-plus/test";

import {
  makeAntigravityNativeTurnWatcher,
  makeAntigravityRetryWatcher,
} from "./AntigravityNativeTurnError.ts";

// Every database file this thread opened itself.
const openedHere = vi.hoisted((): Array<string> => []);
vi.mock("node:sqlite", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeSqlite>();
  class RecordedDatabase extends actual.DatabaseSync {
    constructor(...args: ConstructorParameters<typeof actual.DatabaseSync>) {
      super(...args);
      openedHere.push(String(args[0]));
    }
  }
  return { ...actual, DatabaseSync: RecordedDatabase };
});

const field = (number: number, content: Uint8Array | string) => {
  const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
  assert.isBelow(bytes.length, 128 * 128);
  const tag = number * 8 + 2;
  return Uint8Array.from([
    ...(tag < 128 ? [tag] : [(tag % 128) + 128, Math.floor(tag / 128)]),
    (bytes.length % 128) + 128,
    Math.floor(bytes.length / 128),
    ...bytes,
  ]);
};

it.live("follows a conversation without opening its file on the server's main thread", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-agy-log-" }),
    );
    yield* Effect.addFinalizer(() => releaseSqliteFiles);
    yield* fileSystem.makeDirectory(path.join(directory, "conversations"));
    const agy = new NodeSqlite.DatabaseSync(path.join(directory, "conversations", "chat.db"));
    yield* Effect.addFinalizer(() => Effect.sync(() => agy.close()));
    agy.exec(`PRAGMA journal_mode = WAL;
      CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)`);
    const add = (index: number, type: number, payload: Uint8Array) =>
      agy.prepare("INSERT INTO steps VALUES (?, ?, 3, ?)").run(index, type, payload);
    add(0, 14, new Uint8Array());
    openedHere.length = 0;

    const input = { dataDirectories: [directory], fileSystem, path };
    const readOutcome = yield* makeAntigravityNativeTurnWatcher(input)("chat");
    const readRetry = yield* makeAntigravityRetryWatcher(input)("chat");
    assert.isUndefined(yield* readRetry);

    add(1, 14, new Uint8Array());
    add(2, 17, field(24, field(3, field(2, "API error (attempt 2): the model is overloaded"))));
    assert.deepEqual(yield* readRetry, { attempt: 2, detail: "the model is overloaded" });
    // The same step is told once.
    assert.isUndefined(yield* readRetry);
    const outcome = yield* readOutcome(false);
    assert.isTrue(typeof outcome === "object" && outcome.message.includes("overloaded"));
    assert.deepEqual(openedHere, []);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
