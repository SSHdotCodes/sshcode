// @effect-diagnostics-next-line nodeBuiltinImport:off - Effect's File.Info has no ctime or sub-millisecond mtime, which the cache tests compare.
import * as NodeFSP from "node:fs/promises";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it, vi } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as Tracer from "effect/Tracer";

import type { UsageRecord } from "@t3tools/provider-core/server/usage";
import { parseRateTable, priceUsage } from "../../usage/usagePricing.ts";

import {
  loadAntigravityUsageDiskCache,
  makeAntigravityUsageCache,
  readAntigravityUsage,
  saveAntigravityUsageDiskCache,
} from "./antigravityUsageReader.ts";

/** A writable connection that stays open until the enclosing scope closes. */
const openDatabase = Effect.fn("openDatabase")(function* (filename: string) {
  const context = yield* Layer.build(NodeSqliteClient.layer({ filename }));
  const sql = Context.get(context, SqlClient.SqlClient);
  return {
    exec: (statement: string) => sql.unsafe(statement),
    run: (statement: string, params: ReadonlyArray<unknown>) => sql.unsafe(statement, params),
  };
});

/** Seeds `filename` and closes it, as a provider that has finished writing. */
const seedDatabase = <E>(
  filename: string,
  seed: (db: Effect.Success<ReturnType<typeof openDatabase>>) => Effect.Effect<void, E>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* seed(yield* openDatabase(filename));
    }),
  );

const tempDir = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({ prefix: "usage-reader-test-" });
});

function protoNumber(field: number, value: number): number[] {
  const varint = (number: number) => {
    const bytes: number[] = [];
    do {
      const byte = number % 128;
      number = Math.floor(number / 128);
      bytes.push(byte + (number > 0 ? 128 : 0));
    } while (number > 0);
    return bytes;
  };
  return [...varint(field * 8), ...varint(value)];
}

function protoBytes(field: number, bytes: readonly number[]): number[] {
  const encoded = protoNumber(field, bytes.length);
  encoded[0] = encoded[0]! + 2;
  return [...encoded, ...bytes];
}

function protoText(field: number, value: string): number[] {
  return protoBytes(field, [...Buffer.from(value)]);
}

const TABLES =
  "CREATE TABLE gen_metadata (idx INTEGER, data BLOB); CREATE TABLE steps (idx INTEGER, metadata BLOB)";

const createTables = (db: Effect.Success<ReturnType<typeof openDatabase>>) =>
  Effect.forEach(TABLES.split("; "), db.exec, { discard: true });

const records = (result: Effect.Success<ReturnType<typeof readAntigravityUsage>>) =>
  result.files.flatMap((file) => file.records);

describe("readAntigravityUsage", () => {
  it.effect("learns numeric models from offline metadata and refreshes cached resolutions", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* tempDir;
      const cache = makeAntigravityUsageCache();
      yield* seedDatabase(path.join(dir, "a-usage.db"), (db) =>
        Effect.gen(function* () {
          yield* createTables(db);
          for (const [idx, id] of [9001, 9002, 1319].entries()) {
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              idx,
              new Uint8Array(protoBytes(9, [...protoNumber(1, id), ...protoNumber(2, 10)])),
            ]);
          }
        }),
      );
      const first = yield* readAntigravityUsage(dir, 0, cache);
      assert.strictEqual(records(first)[0]?.model, "antigravity-model-9001");
      const evidence = path.join(dir, "z-names.db");
      yield* seedDatabase(evidence, (db) =>
        Effect.gen(function* () {
          yield* createTables(db);
          for (const [idx, [id, name]] of (
            [
              [9001, "Gemini 9.1 Flash (High)"],
              [9002, "Gemini default"],
              [1319, "Gemini 9.2 Flash"],
            ] as const
          ).entries()) {
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              idx,
              new Uint8Array(
                protoBytes(1, [
                  ...protoNumber(3, id),
                  ...protoText(19, "gemini-default"),
                  ...protoText(21, name),
                ]),
              ),
            ]);
          }
        }),
      );
      const next = yield* readAntigravityUsage(dir, 0, cache);
      assert.deepStrictEqual(
        records(next).map(({ model, rateModel }) => [model, rateModel]),
        [
          ["gemini-9.1-flash-high", "gemini-9.1-flash"],
          ["antigravity-model-9002", undefined],
          ["gemini-9.2-flash", undefined],
        ],
      );
      assert.deepStrictEqual(records(yield* readAntigravityUsage(dir, 0, cache)), records(next));
      yield* fs.remove(evidence);
      assert.deepStrictEqual(records(yield* readAntigravityUsage(dir, 0, cache)), records(first));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps explicit model evidence separate from retries and conflicting names", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const dir = yield* tempDir;
      yield* seedDatabase(path.join(dir, "conflicts.db"), (db) =>
        Effect.gen(function* () {
          yield* createTables(db);
          for (const [idx, name] of ["Gemini 9.1 Flash", "Gemini 9.2 Flash"].entries()) {
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              idx,
              new Uint8Array(
                protoBytes(1, [
                  ...protoNumber(3, 1319),
                  ...protoText(19, name),
                  ...protoBytes(4, [
                    ...protoNumber(1, 1319),
                    ...protoNumber(2, 10),
                    ...protoText(11, `r-${idx}`),
                  ]),
                  ...protoBytes(
                    17,
                    protoBytes(2, [...protoNumber(1, 1026), ...protoNumber(2, 12)]),
                  ),
                ]),
              ),
            ]);
          }
          for (const [idx, id] of [1319, 9003].entries()) {
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              10 + idx,
              new Uint8Array(
                protoBytes(9, [
                  ...protoNumber(1, id),
                  ...protoNumber(2, 10),
                  ...(idx === 0 ? protoText(11, "r-0") : []),
                ]),
              ),
            ]);
          }
          yield* db.run("INSERT INTO steps VALUES (?, ?)", [
            2,
            new Uint8Array(protoBytes(9, [...protoNumber(1, 1319), ...protoNumber(2, 10)])),
          ]);
          yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
            3,
            new Uint8Array(
              protoBytes(1, [
                ...protoText(19, "Gemini 9.3 Flash"),
                ...protoBytes(17, protoBytes(2, [...protoNumber(1, 9004), ...protoNumber(2, 10)])),
              ]),
            ),
          ]);
          yield* db.run("INSERT INTO steps VALUES (?, ?)", [
            4,
            new Uint8Array([
              ...protoBytes(24, protoText(12, "Claude 5.5 Opus (Thinking)")),
              ...protoBytes(9, [...protoNumber(1, 9005), ...protoNumber(2, 10)]),
            ]),
          ]);
        }),
      );
      const result = yield* readAntigravityUsage(dir, 0);
      assert.deepStrictEqual(result.errors, []);
      assert.deepStrictEqual(
        records(result)
          .map(({ model }) => model)
          .sort(),
        [
          "gemini-9.1-flash",
          "antigravity-model-9003",
          "antigravity-model-1319",
          "claude-opus-4-6",
          "gemini-9.2-flash",
          "claude-opus-4-6",
          "antigravity-model-9004",
          "claude-opus-5-5-thinking",
        ].sort(),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "deduplicates Antigravity generation and step usage while preserving retry model and token buckets",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const dir = yield* tempDir;
        const stamp = protoNumber(1, 1780000000);
        const usage = [
          ...protoNumber(2, 100),
          ...protoNumber(3, 40),
          ...protoNumber(4, 5),
          ...protoNumber(5, 20),
          ...protoNumber(9, 10),
          ...protoText(11, "response-1"),
        ];
        const retry = [
          ...protoNumber(1, 1026),
          ...protoNumber(2, 12),
          ...protoNumber(3, 3),
          ...protoText(11, "retry-1"),
        ];
        const generation = protoBytes(1, [
          ...protoBytes(4, usage),
          ...protoText(19, "Gemini 3 Pro"),
          ...protoBytes(9, protoBytes(4, stamp)),
        ]);
        const step = [
          ...protoBytes(9, usage),
          ...protoBytes(8, stamp),
          ...protoBytes(28, protoBytes(2, retry)),
        ];
        yield* seedDatabase(path.join(dir, "session-1.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              0,
              new Uint8Array(generation),
            ]);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [0, new Uint8Array(step)]);
          }),
        );
        const result = yield* readAntigravityUsage(dir, 0);
        assert.deepStrictEqual(result.errors, []);
        const read = records(result);
        assert.strictEqual(read.length, 2);
        const main = read.find((record) => record.model === "gemini-3-pro");
        assert.isDefined(main);
        assert.strictEqual(main?.timestampMs, 1780000000000);
        assert.strictEqual(main?.sessionId, "session-1");
        assert.deepStrictEqual(main?.totals, {
          uncachedInputTokens: 100,
          cachedInputTokens: 20,
          cacheCreationTokens: 5,
          outputTokens: 40,
          reasoningTokens: 10,
        });
        assert.strictEqual(
          read.find((record) => record.model === "claude-opus-4-6")?.totals.uncachedInputTokens,
          12,
        );
        assert.deepStrictEqual(records(yield* readAntigravityUsage(dir, 1780000000001)), []);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("uses the matching Antigravity generation model for each model-less step", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const dir = yield* tempDir;
      yield* seedDatabase(path.join(dir, "model-switch.db"), (db) =>
        Effect.gen(function* () {
          yield* createTables(db);
          for (const [idx, name] of ["Gemini 3 Pro", "Claude Opus 4.6"].entries()) {
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              idx,
              new Uint8Array(protoBytes(1, protoText(19, name))),
            ]);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              idx,
              new Uint8Array(protoBytes(9, protoNumber(2, 10 + idx))),
            ]);
          }
        }),
      );
      const result = yield* readAntigravityUsage(dir, 0);
      assert.deepStrictEqual(result.errors, []);
      assert.deepStrictEqual(
        records(result).map((record) => record.model),
        ["gemini-3-pro", "claude-opus-4-6"],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("learns one model for an id seen as both its bare and effort-suffixed name", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const dir = yield* tempDir;
      yield* seedDatabase(path.join(dir, "effort-names.db"), (db) =>
        Effect.gen(function* () {
          yield* createTables(db);
          // agy sometimes leaves field 19 empty and only the display name in field 21 names the model.
          for (const [idx, [id, field, name]] of (
            [
              [1532, 19, "gemini-4-neon"],
              [1532, 21, "Gemini 4 Neon (High)"],
              [1318, 19, "gemini-3.8-flash"],
              [1318, 21, "Gemini 3.8 Flash (High)"],
            ] as const
          ).entries()) {
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              idx,
              new Uint8Array(protoBytes(1, [...protoNumber(3, id), ...protoText(field, name)])),
            ]);
          }
          for (const [offset, id] of [1532, 1318].entries()) {
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              50 + offset,
              new Uint8Array(protoBytes(9, [...protoNumber(1, id), ...protoNumber(2, 10)])),
            ]);
          }
        }),
      );
      const result = yield* readAntigravityUsage(dir, 0);
      assert.deepStrictEqual(result.errors, []);
      assert.deepStrictEqual(
        records(result).map(({ model, rateModel }) => rateModel ?? model),
        ["gemini-4-neon", "gemini-3.8-flash"],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("prices Antigravity effort and routing variants at their base model", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const dir = yield* tempDir;
      yield* seedDatabase(path.join(dir, "variants.db"), (db) =>
        Effect.gen(function* () {
          yield* createTables(db);
          yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
            0,
            new Uint8Array(protoBytes(1, protoText(19, "Gemini 3.7 Flash Control"))),
          ]);
          yield* db.run("INSERT INTO steps VALUES (?, ?)", [
            0,
            new Uint8Array(protoBytes(9, protoNumber(2, 10))),
          ]);
          yield* db.run("INSERT INTO steps VALUES (?, ?)", [
            1,
            new Uint8Array(protoBytes(9, [...protoNumber(1, 1319), ...protoNumber(2, 11)])),
          ]);
          yield* db.run("INSERT INTO steps VALUES (?, ?)", [
            2,
            new Uint8Array(protoBytes(9, [...protoNumber(1, 1132), ...protoNumber(2, 12)])),
          ]);
          // A model-less step that only learns its model by merging with a named generation.
          yield* db.run("INSERT INTO steps VALUES (?, ?)", [
            5,
            new Uint8Array(protoBytes(9, [...protoNumber(2, 100), ...protoText(11, "response")])),
          ]);
          yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
            3,
            new Uint8Array(
              protoBytes(1, [
                ...protoText(19, "Gemini 3.8 Flash High"),
                ...protoBytes(4, [...protoNumber(2, 100), ...protoText(11, "response")]),
              ]),
            ),
          ]);
        }),
      );
      const result = yield* readAntigravityUsage(dir, 0);
      assert.deepStrictEqual(result.errors, []);
      assert.deepStrictEqual(
        records(result).map((record) => [record.model, record.rateModel]),
        [
          ["gemini-3.7-flash-control", "gemini-3.7-flash"],
          ["gemini-3.8-flash-medium", "gemini-3.8-flash"],
          ["gemini-3.5-flash-high", "gemini-3.5-flash"],
          ["gemini-3.8-flash-high", "gemini-3.8-flash"],
        ],
      );
      const table = parseRateTable({
        "gemini-3.7-flash": { input_cost_per_token: 0.75e-6, output_cost_per_token: 3.75e-6 },
        "gemini-3.8-flash": { input_cost_per_token: 0.75e-6, output_cost_per_token: 3.75e-6 },
        "gemini-3.5-flash": { input_cost_per_token: 0.5e-6, output_cost_per_token: 3e-6 },
      });
      const priced = records(result).map((record) => priceUsage(table, record));
      assert.deepStrictEqual(
        priced.map(({ costSource }) => costSource),
        Array(4).fill("modelPriced"),
      );
      for (const [index, expected] of [7.5e-6, 8.25e-6, 6e-6, 75e-6].entries()) {
        assert.closeTo(priced[index]!.costUsd, expected, 1e-12);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("prices ACP effort variants at the base model rate", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const dir = yield* tempDir;
      yield* seedDatabase(path.join(dir, "effort.db"), (db) =>
        Effect.gen(function* () {
          yield* createTables(db);
          for (const [idx, name] of [
            "gemini-4-argon-high",
            "gemini-4-argon",
            "gemini-3.7-flash-safety-le",
            "gemini-3-flash-agent",
            "gemini-3-flash",
            "gemini-default",
          ].entries()) {
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              idx,
              new Uint8Array(protoBytes(1, protoText(19, name))),
            ]);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              idx,
              new Uint8Array(protoBytes(9, protoNumber(2, 10 + idx))),
            ]);
          }
        }),
      );
      const result = yield* readAntigravityUsage(dir, 0);
      assert.deepStrictEqual(
        records(result).map(({ model, rateModel }) => [model, rateModel]),
        [
          ["gemini-4-argon-high", "gemini-4-argon"],
          ["gemini-4-argon", undefined],
          ["gemini-3.7-flash-safety-le", "gemini-3.7-flash"],
          ["gemini-3-flash-agent", "gemini-3.5-flash"],
          ["gemini-3-flash", "gemini-3-flash-preview"],
          ["gemini-default", undefined],
        ],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("merges Antigravity aliases that bridge previously separate step records", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const dir = yield* tempDir;
      yield* seedDatabase(path.join(dir, "bridge.db"), (db) =>
        Effect.gen(function* () {
          yield* createTables(db);
          yield* db.run("INSERT INTO steps VALUES (?, ?)", [
            0,
            new Uint8Array(protoBytes(9, [...protoNumber(2, 100), ...protoText(11, "response")])),
          ]);
          yield* db.run("INSERT INTO steps VALUES (?, ?)", [
            1,
            new Uint8Array(protoBytes(9, [...protoNumber(3, 40), ...protoText(12, "provider")])),
          ]);
          yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
            0,
            new Uint8Array(
              protoBytes(1, [
                ...protoText(19, "Gemini 3 Pro"),
                ...protoBytes(4, [
                  ...protoNumber(2, 50),
                  ...protoNumber(5, 20),
                  ...protoText(11, "response"),
                  ...protoText(12, "provider"),
                ]),
              ]),
            ),
          ]);
        }),
      );
      const result = yield* readAntigravityUsage(dir, 0);
      assert.deepStrictEqual(result.errors, []);
      const read = records(result);
      assert.strictEqual(read.length, 1);
      assert.deepStrictEqual(read[0]?.totals, {
        uncachedInputTokens: 100,
        cachedInputTokens: 20,
        cacheCreationTokens: 0,
        outputTokens: 40,
        reasoningTokens: 0,
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "merges Antigravity provider and message aliases across configured roots while keeping original ownership",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* tempDir;
        const roots = [path.join(dir, "first"), path.join(dir, "second")];
        for (const [index, root] of roots.entries()) {
          yield* fileSystem.makeDirectory(root);
          yield* seedDatabase(path.join(root, `session-${index}.db`), (db) =>
            Effect.gen(function* () {
              yield* db.exec("CREATE TABLE steps (idx INTEGER, metadata BLOB)");
              for (const identity of [7, 12]) {
                const usage = [
                  ...protoNumber(1, 246),
                  ...protoNumber(2, index === 0 ? 100 : 150),
                  ...protoText(11, `response-${index}-${identity}`),
                  ...protoText(identity, `shared-${identity}`),
                ];
                yield* db.run("INSERT INTO steps VALUES (?, ?)", [
                  identity,
                  new Uint8Array(protoBytes(9, usage)),
                ]);
              }
            }),
          );
        }
        const result = yield* readAntigravityUsage(roots, 0);
        assert.deepStrictEqual(result.errors, []);
        assert.strictEqual(result.files.length, 2);
        assert.strictEqual(result.files[0]?.root, roots[0]);
        assert.strictEqual(result.files[0]?.records.length, 2);
        assert.strictEqual(result.files[1]?.records.length, 0);
        assert.deepStrictEqual(
          result.files[0]?.records.map((record) => record.totals.uncachedInputTokens),
          [150, 150],
        );
        assert.isTrue(result.files[0]?.records.every((record) => record.sessionId === "session-0"));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("upgrades Antigravity fallback timestamps before applying the date window", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* tempDir;
      for (const fallback of ["mtime", "trajectory"]) {
        const file = path.join(dir, `${fallback}.db`);
        yield* seedDatabase(file, (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            if (fallback === "trajectory") {
              yield* db.exec("CREATE TABLE trajectory_metadata_blob (data BLOB)");
              yield* db.run("INSERT INTO trajectory_metadata_blob VALUES (?)", [
                new Uint8Array(protoBytes(2, protoNumber(1, 1780000200))),
              ]);
            }
            for (const [index, seconds] of [1780000000, 1780000200].entries()) {
              const usage = [...protoNumber(2, 10), ...protoText(11, `${fallback}-${index}`)];
              yield* db.run("INSERT INTO steps VALUES (?, ?)", [
                index,
                new Uint8Array(protoBytes(9, usage)),
              ]);
              yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
                index,
                new Uint8Array(
                  protoBytes(1, [
                    ...protoBytes(4, usage),
                    ...protoBytes(9, protoBytes(4, protoNumber(1, seconds))),
                  ]),
                ),
              ]);
            }
          }),
        );
        yield* fileSystem.utimes(file, 1780000000, 1780000000);
      }
      const result = yield* readAntigravityUsage(dir, 1780000100000);
      assert.deepStrictEqual(result.errors, []);
      const read = records(result);
      assert.strictEqual(read.length, 2);
      assert.deepStrictEqual(
        read.map((record) => record.timestampMs),
        [1780000200000, 1780000200000],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  const antigravityGeneration = (responseId: string) =>
    new Uint8Array(
      protoBytes(1, [
        ...protoBytes(4, [
          ...protoNumber(2, 100),
          ...protoNumber(3, 40),
          ...protoText(11, responseId),
        ]),
        ...protoText(19, "Gemini 3 Pro"),
        ...protoBytes(9, protoBytes(4, protoNumber(1, 1780000000))),
      ]),
    );

  it.effect("reuses an unchanged Antigravity database instead of decoding it again", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const dir = yield* tempDir;
      const db = yield* openDatabase(path.join(dir, "session-1.db"));
      yield* db.exec("CREATE TABLE gen_metadata (idx INTEGER, data BLOB)");
      yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [0, antigravityGeneration("r-1")]);
      const cache = makeAntigravityUsageCache();
      assert.deepStrictEqual((yield* readAntigravityUsage(dir, 0, cache)).errors, []);

      // An exclusive lock makes a fresh read fail without touching the file, so
      // only a cache hit can still return the earlier records.
      yield* db.exec("BEGIN EXCLUSIVE");
      assert.strictEqual((yield* readAntigravityUsage(dir, 0)).errors.length, 1);
      const cached = yield* readAntigravityUsage(dir, 0, cache);
      assert.deepStrictEqual(cached.errors, []);
      assert.deepStrictEqual(
        records(cached).map((record) => record.dedupeKey),
        ["antigravity:11:r-1"],
      );
      yield* db.exec("ROLLBACK");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rereads an Antigravity database rewritten with its size and mtime restored", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      const dir = yield* tempDir;
      const path = pathService.join(dir, "session-1.db");
      yield* seedDatabase(path, (db) =>
        Effect.gen(function* () {
          yield* db.exec("CREATE TABLE gen_metadata (idx INTEGER, data BLOB)");
          yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
            0,
            antigravityGeneration("r-1"),
          ]);
        }),
      );
      yield* fileSystem.utimes(path, 1780000000, 1780000000);
      const cache = makeAntigravityUsageCache();
      assert.deepStrictEqual((yield* readAntigravityUsage(dir, 0, cache)).errors, []);

      // ctime has the kernel's timestamp granularity, which can be a few
      // milliseconds, so repeat the forged rewrite until it lands on a later tick
      // than the cached read, as any real rewrite does.
      const stat = () => Effect.promise(() => NodeFSP.stat(path));
      const cached = yield* stat();
      do {
        yield* fileSystem.writeFile(path, new Uint8Array(cached.size));
        yield* fileSystem.utimes(path, 1780000000, 1780000000);
      } while ((yield* stat()).ctimeMs === cached.ctimeMs);
      const restored = yield* stat();
      assert.strictEqual(restored.size, cached.size);
      assert.strictEqual(restored.mtimeMs, cached.mtimeMs);
      const next = yield* readAntigravityUsage(dir, 0, cache);
      assert.deepStrictEqual(next.errors, [path]);
      assert.deepStrictEqual(records(next), []);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rereads an Antigravity database when only its WAL changed", () =>
    Effect.gen(function* () {
      const pathService = yield* Path.Path;
      const dir = yield* tempDir;
      const path = pathService.join(dir, "session-1.db");
      const db = yield* openDatabase(path);
      yield* db.exec("PRAGMA journal_mode = WAL");
      yield* db.exec("PRAGMA wal_autocheckpoint = 0");
      yield* db.exec("CREATE TABLE gen_metadata (idx INTEGER, data BLOB)");
      const insert = (idx: number, responseId: string) =>
        db.run("INSERT INTO gen_metadata VALUES (?, ?)", [idx, antigravityGeneration(responseId)]);
      yield* insert(0, "r-1");
      const cache = makeAntigravityUsageCache();
      const first = yield* readAntigravityUsage(dir, 0, cache);
      assert.strictEqual(records(first).length, 1);

      const before = yield* Effect.promise(() => NodeFSP.stat(path));
      yield* insert(1, "r-2");
      const after = yield* Effect.promise(() => NodeFSP.stat(path));
      assert.strictEqual(after.size, before.size);
      assert.strictEqual(after.mtimeMs, before.mtimeMs);

      const next = yield* readAntigravityUsage(dir, 0, cache);
      assert.deepStrictEqual(
        records(next).map((record) => record.dedupeKey),
        ["antigravity:11:r-1", "antigravity:11:r-2"],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "reads Antigravity step-only stores, skips index files and reports malformed databases",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* tempDir;
        // agy 1.5.x keeps this index beside its conversations; it is not a conversation store.
        yield* seedDatabase(path.join(dir, "conversation_summaries.db"), (db) =>
          db.exec(
            "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, step_count INTEGER)",
          ),
        );
        yield* seedDatabase(path.join(dir, "steps.db"), (db) =>
          Effect.gen(function* () {
            yield* db.exec("CREATE TABLE steps (idx INTEGER, metadata BLOB)");
            const usage = [...protoNumber(1, 246), ...protoNumber(2, 10), ...protoNumber(3, 5)];
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              0,
              new Uint8Array([
                ...protoBytes(9, usage),
                ...protoBytes(8, protoNumber(1, 1780000000)),
              ]),
            ]);
          }),
        );
        yield* fileSystem.writeFileString(path.join(dir, "broken.db"), "not a sqlite database");
        const result = yield* readAntigravityUsage(dir, 0);
        assert.deepStrictEqual(result.errors, [path.join(dir, "broken.db")]);
        assert.strictEqual(records(result)[0]?.model, "gemini-2.5-pro");
        assert.strictEqual(records(result)[0]?.totals.outputTokens, 5);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("ignores large values in unused Antigravity protobuf fields", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const dir = yield* tempDir;
      yield* seedDatabase(path.join(dir, "large-varint.db"), (db) =>
        Effect.gen(function* () {
          yield* db.exec("CREATE TABLE steps (idx INTEGER, metadata BLOB)");
          const unusedField = [...protoNumber(99, 0).slice(0, -1), ...Array(9).fill(0xff), 0x01];
          const usage = [...protoNumber(1, 246), ...protoNumber(2, 10), ...unusedField];
          yield* db.run("INSERT INTO steps VALUES (?, ?)", [
            0,
            new Uint8Array(protoBytes(9, usage)),
          ]);
        }),
      );
      const result = yield* readAntigravityUsage(dir, 0);
      assert.deepStrictEqual(result.errors, []);
      assert.strictEqual(records(result)[0]?.totals.uncachedInputTokens, 10);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  /** Counts the rows each StatementSync.all() call returns, by its SQL. */
  const recordReads = Effect.gen(function* () {
    const reads: Array<{ sql: string; rows: number }> = [];
    const all = NodeSqlite.StatementSync.prototype.all;
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        vi.spyOn(NodeSqlite.StatementSync.prototype, "all").mockImplementation(function (
          this: NodeSqlite.StatementSync,
          ...params
        ) {
          const result = all.apply(this, params);
          reads.push({ sql: this.sourceSQL, rows: result.length });
          return result;
        }),
      ),
      (spy) => Effect.sync(() => spy.mockRestore()),
    );
    return reads;
  });

  const stepUsage = (responseId: string) =>
    new Uint8Array(protoBytes(9, [...protoNumber(2, 10), ...protoText(11, responseId)]));

  it.effect("reads small Antigravity rows many at a time and large ones in small pages", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const dir = yield* tempDir;
      yield* seedDatabase(path.join(dir, "session-1.db"), (db) =>
        Effect.gen(function* () {
          // Antigravity's keys and indexes: idx is the INTEGER PRIMARY KEY, and steps has indexes.
          yield* db.exec(
            "CREATE TABLE `gen_metadata` (`idx` integer,`data` blob,`size` integer NOT NULL DEFAULT 0,PRIMARY KEY (`idx`))",
          );
          yield* db.exec(
            "CREATE TABLE `steps` (`idx` integer,`step_type` integer NOT NULL DEFAULT 0,`status` integer NOT NULL DEFAULT 0,`metadata` blob,PRIMARY KEY (`idx`))",
          );
          yield* db.exec("CREATE INDEX `idx_steps_status` ON `steps`(`status`)");
          yield* db.exec("CREATE INDEX `idx_steps_step_type` ON `steps`(`step_type`)");
          yield* db.exec("BEGIN");
          for (let idx = 0; idx < 3; idx++) {
            yield* db.run("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)", [
              idx,
              // The middle one carries a long context, so it is read on its own.
              idx === 1
                ? new Uint8Array([
                    ...antigravityGeneration(`g-${idx}`),
                    ...protoBytes(30, Array.from<number>({ length: 1_100_000 }).fill(0)),
                  ])
                : antigravityGeneration(`g-${idx}`),
            ]);
          }
          // A run of steps without metadata sits between steps with usage.
          for (let idx = 0; idx < 250; idx++) {
            yield* db.run("INSERT INTO steps (idx, metadata) VALUES (?, ?)", [
              idx,
              idx >= 75 && idx < 175 ? null : stepUsage(`s-${idx}`),
            ]);
          }
          yield* db.exec("COMMIT");
        }),
      );
      const reads = yield* recordReads;
      const spans: Tracer.NativeSpan[] = [];
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });
      const result = yield* readAntigravityUsage(dir, 0).pipe(
        Effect.provideService(Tracer.Tracer, tracer),
      );
      assert.deepStrictEqual(result.errors, []);
      assert.deepStrictEqual(
        records(result).map((record) => record.dedupeKey),
        [
          ...Array.from({ length: 75 }, (_, idx) => `antigravity:11:s-${idx}`),
          ...Array.from({ length: 75 }, (_, idx) => `antigravity:11:s-${idx + 175}`),
          ...Array.from({ length: 3 }, (_, idx) => `antigravity:11:g-${idx}`),
        ],
      );
      // Page statements are untraced, so the trace does not grow with the tables.
      assert.isTrue(spans.some((span) => span.name === "sqlite"));
      assert.deepStrictEqual(
        spans.flatMap((span) => {
          const query = span.attributes.get("db.query.text");
          return typeof query === "string" && query.includes("rowid BETWEEN") ? [query] : [];
        }),
        [],
      );
      // Every row, with metadata or not, comes back through a bounded statement.
      for (const [table, total, most] of [
        ["steps", 250, 250],
        ["gen_metadata", 3, 1],
      ] as const) {
        const rows = reads
          .filter((read) => read.sql.includes(`FROM ${table} WHERE rowid BETWEEN`))
          .map((read) => read.rows);
        assert.strictEqual(
          rows.reduce((sum, count) => sum + count, 0),
          total,
          table,
        );
        assert.isAtMost(Math.max(...rows), most, table);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("returns Antigravity records in idx order however the rows are stored", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const dir = yield* tempDir;
      yield* seedDatabase(path.join(dir, "session-1.db"), (db) =>
        Effect.gen(function* () {
          yield* createTables(db);
          yield* db.exec("BEGIN");
          // Stored in reverse idx order, so rowid order is the opposite of idx order.
          for (let idx = 99; idx >= 0; idx--) {
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [idx, stepUsage(`s-${idx}`)]);
          }
          for (const idx of [1, 0]) {
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              idx,
              antigravityGeneration(`g-${idx}`),
            ]);
          }
          yield* db.exec("COMMIT");
        }),
      );
      const result = yield* readAntigravityUsage(dir, 0);
      assert.deepStrictEqual(result.errors, []);
      assert.deepStrictEqual(
        records(result).map((record) => record.dedupeKey),
        [
          ...Array.from({ length: 100 }, (_, idx) => `antigravity:11:s-${idx}`),
          "antigravity:11:g-0",
          "antigravity:11:g-1",
        ],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "reuses cached merged records across changing sinceMs windows and invalidates on file updates",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* tempDir;
        const file = path.join(dir, "session-1.db");
        const db = yield* openDatabase(file);
        yield* db.exec("PRAGMA journal_mode = WAL");
        yield* db.exec("PRAGMA wal_autocheckpoint = 0");
        yield* createTables(db);
        const genAt = (responseId: string, seconds: number) =>
          new Uint8Array(
            protoBytes(1, [
              ...protoBytes(4, [
                ...protoNumber(2, 100),
                ...protoNumber(3, 40),
                ...protoText(11, responseId),
              ]),
              ...protoText(19, "Gemini 3 Pro"),
              ...protoBytes(9, protoBytes(4, protoNumber(1, seconds))),
            ]),
          );
        yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [0, genAt("r-old", 1780000000)]);
        yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [1, genAt("r-new", 1780000500)]);

        const cache = makeAntigravityUsageCache();
        // Prime with a narrow window first, then widen on a cache hit.
        const narrow = yield* readAntigravityUsage(dir, 1780000200000, cache);
        assert.deepStrictEqual(
          records(narrow).map((record) => record.dedupeKey),
          ["antigravity:11:r-new"],
        );
        // Mutating the returned array must not corrupt the merged cache.
        (narrow.files[0]?.records as UsageRecord[]).pop();

        const wide = yield* readAntigravityUsage(dir, 0, cache);
        assert.deepStrictEqual(
          records(wide).map((record) => record.dedupeKey),
          ["antigravity:11:r-old", "antigravity:11:r-new"],
        );

        const narrowAgain = yield* readAntigravityUsage(dir, 1780000200000, cache);
        assert.deepStrictEqual(
          records(narrowAgain).map((record) => record.dedupeKey),
          ["antigravity:11:r-new"],
        );

        // Updating the WAL invalidates the merged cache and surfaces the new record.
        yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [2, genAt("r-latest", 1780000900)]);
        const updated = yield* readAntigravityUsage(dir, 1780000200000, cache);
        assert.deepStrictEqual(
          records(updated).map((record) => record.dedupeKey),
          ["antigravity:11:r-new", "antigravity:11:r-latest"],
        );

        // Removing a newly added file invalidates the merged cache back to prior records.
        const second = path.join(dir, "session-2.db");
        yield* seedDatabase(second, (other) =>
          Effect.gen(function* () {
            yield* createTables(other);
            yield* other.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              0,
              genAt("r-other", 1780000800),
            ]);
          }),
        );
        const withSecond = yield* readAntigravityUsage(dir, 1780000200000, cache);
        assert.deepStrictEqual(
          records(withSecond).map((record) => record.dedupeKey),
          ["antigravity:11:r-new", "antigravity:11:r-latest", "antigravity:11:r-other"],
        );
        yield* fs.remove(second);
        const afterRemove = yield* readAntigravityUsage(dir, 1780000200000, cache);
        assert.deepStrictEqual(
          records(afterRemove).map((record) => record.dedupeKey),
          ["antigravity:11:r-new", "antigravity:11:r-latest"],
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "persists parsed databases on disk across restarts and avoids blocking when uncached files exceed maxUncachedReads",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped();
        const cacheDir = yield* fs.makeTempDirectoryScoped();
        const cachePath = path.join(cacheDir, "usage-antigravity-cache-v2");
        const genAt = (responseId: string, seconds: number) =>
          Uint8Array.from(
            protoBytes(1, [
              ...protoBytes(4, [
                ...protoNumber(2, 100),
                ...protoNumber(3, 40),
                ...protoText(11, responseId),
              ]),
              ...protoText(19, "Gemini 3 Pro"),
              ...protoBytes(9, protoBytes(4, protoNumber(1, seconds))),
            ]),
          );
        const firstDb = path.join(dir, "session-a.db");
        const secondDb = path.join(dir, "session-b.db");
        yield* seedDatabase(firstDb, (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [0, genAt("r-a", 1780000100)]);
          }),
        );
        yield* seedDatabase(secondDb, (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [0, genAt("r-b", 1780000200)]);
          }),
        );

        // Cold non-blocking read with maxUncachedReads: 0 does not decode uncached DBs.
        const coldCache = makeAntigravityUsageCache();
        const nonBlocking = yield* readAntigravityUsage(dir, 0, coldCache, {
          maxUncachedReads: 0,
        });
        assert.strictEqual(nonBlocking.needsRefresh, true);
        assert.deepStrictEqual(records(nonBlocking), []);

        // Full read populates cache and saves to disk.
        const full = yield* readAntigravityUsage(dir, 0, coldCache);
        assert.strictEqual(full.needsRefresh, false);
        assert.strictEqual(full.changed, true);
        assert.deepStrictEqual(
          records(full).map((r) => r.dedupeKey),
          ["antigravity:11:r-a", "antigravity:11:r-b"],
        );
        yield* saveAntigravityUsageDiskCache(cachePath, coldCache);

        // Simulate restart with a brand-new cache loaded from disk:
        // zero uncached reads needed, returns full records immediately.
        const restartedCache = makeAntigravityUsageCache();
        yield* loadAntigravityUsageDiskCache(cachePath, restartedCache);
        const warmAfterRestart = yield* readAntigravityUsage(dir, 0, restartedCache, {
          maxUncachedReads: 0,
        });
        assert.strictEqual(warmAfterRestart.needsRefresh, false);
        assert.strictEqual(warmAfterRestart.changed, false);
        assert.deepStrictEqual(
          records(warmAfterRestart).map((r) => r.dedupeKey),
          ["antigravity:11:r-a", "antigravity:11:r-b"],
        );

        // Modifying only one DB invalidates only that file (1 uncached read <= limit 1).
        yield* seedDatabase(secondDb, (db) =>
          db.run("INSERT INTO gen_metadata VALUES (?, ?)", [1, genAt("r-b2", 1780000300)]),
        );
        const incremental = yield* readAntigravityUsage(dir, 0, restartedCache, {
          maxUncachedReads: 1,
        });
        assert.strictEqual(incremental.needsRefresh, false);
        assert.strictEqual(incremental.changed, true);
        assert.deepStrictEqual(
          records(incremental).map((r) => r.dedupeKey),
          ["antigravity:11:r-a", "antigravity:11:r-b", "antigravity:11:r-b2"],
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "discards malformed disk cache entries, detects inode replacement, and merges concurrent writers without clobbering other roots",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dirA = yield* fs.makeTempDirectoryScoped();
        const dirB = yield* fs.makeTempDirectoryScoped();
        const cacheDir = yield* fs.makeTempDirectoryScoped();
        const cachePath = path.join(cacheDir, "usage-antigravity-cache-v2");
        const genAt = (responseId: string, tokens: number, seconds: number) =>
          Uint8Array.from(
            protoBytes(1, [
              ...protoBytes(4, [
                ...protoNumber(2, tokens),
                ...protoNumber(3, 40),
                ...protoText(11, responseId),
              ]),
              ...protoText(19, "Gemini 3 Pro"),
              ...protoBytes(9, protoBytes(4, protoNumber(1, seconds))),
            ]),
          );
        const dbA = path.join(dirA, "session-a.db");
        const dbB = path.join(dirB, "session-b.db");
        yield* seedDatabase(dbA, (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              0,
              genAt("r-a", 100, 1780000100),
            ]);
          }),
        );
        yield* seedDatabase(dbB, (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              0,
              genAt("r-b", 200, 1780000200),
            ]);
          }),
        );

        // Writer 1 saves root A; Writer 2 saves root B to the same cache file.
        const cacheA = makeAntigravityUsageCache();
        yield* readAntigravityUsage(dirA, 0, cacheA);
        yield* saveAntigravityUsageDiskCache(cachePath, cacheA);

        const cacheB = makeAntigravityUsageCache();
        yield* readAntigravityUsage(dirB, 0, cacheB);
        yield* saveAntigravityUsageDiskCache(cachePath, cacheB);

        // Reloading must contain BOTH root A and root B entries.
        const mergedCache = makeAntigravityUsageCache();
        const loadedCount = yield* loadAntigravityUsageDiskCache(cachePath, mergedCache);
        assert.strictEqual(loadedCount, 2);

        // Corrupt dbA's file with candidates: [null] while keeping its real fingerprint.
        const canonicalA = yield* fs.realPath(dbA);
        let corrupted = 0;
        for (const name of yield* fs.readDirectory(cachePath)) {
          const file = path.join(cachePath, name);
          const raw = yield* fs.readFileString(file);
          assert.isFalse(raw.includes('"reportedCostUsd"'));
          const [canonical, entry] = JSON.parse(raw) as [string, { fingerprint: string }];
          if (canonical !== canonicalA) continue;
          corrupted += 1;
          yield* fs.writeFileString(
            file,
            JSON.stringify([canonical, { ...entry, data: { candidates: [null], models: [] } }]),
          );
        }
        assert.strictEqual(corrupted, 1);

        // Loading must reject the corrupt dbA entry while preserving valid dbB, and reading re-reads dbA from SQLite.
        const recoveredCache = makeAntigravityUsageCache();
        const validLoaded = yield* loadAntigravityUsageDiskCache(cachePath, recoveredCache);
        assert.strictEqual(validLoaded, 1);
        const recovered = yield* readAntigravityUsage([dirA, dirB], 0, recoveredCache);
        assert.deepStrictEqual(recovered.errors, []);
        assert.deepStrictEqual(
          records(recovered).map((r) => r.totals.uncachedInputTokens),
          [100, 200],
        );

        // Atomic file replacement with a new inode and restored mtime/size must invalidate the cached entry.
        const statBefore = yield* fs.stat(dbA);
        const replacement = path.join(dirA, "session-a.replacement.db");
        yield* seedDatabase(replacement, (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              0,
              genAt("r-a", 333, 1780000100),
            ]);
          }),
        );
        if (statBefore.mtime._tag === "Some") {
          const secs = Math.floor(statBefore.mtime.value.getTime() / 1000);
          yield* fs.utimes(replacement, secs, secs);
        }
        yield* fs.rename(replacement, dbA);
        const afterReplace = yield* readAntigravityUsage(dirA, 0, recoveredCache);
        assert.deepStrictEqual(
          records(afterReplace).map((r) => r.totals.uncachedInputTokens),
          [333],
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("writes only the conversations that changed and moves the old single file over", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const state = yield* fs.makeTempDirectoryScoped();
      const directory = path.join(state, "usage-antigravity-cache-v2");
      const legacy = path.join(state, "usage-antigravity-cache-v1.json");
      const seed = (name: string, idx: number) =>
        seedDatabase(path.join(dir, name), (db) =>
          Effect.gen(function* () {
            if (idx === 0) yield* createTables(db);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              idx,
              antigravityGeneration(`${name}-${idx}`),
            ]);
          }),
        );
      yield* seed("a.db", 0);
      yield* seed("b.db", 0);
      const cache = makeAntigravityUsageCache();
      yield* readAntigravityUsage(dir, 0, cache);
      yield* saveAntigravityUsageDiskCache(directory, cache);
      const contents = Effect.gen(function* () {
        const found = new Map<string, string>();
        for (const name of yield* fs.readDirectory(directory)) {
          const raw = yield* fs.readFileString(path.join(directory, name));
          found.set(path.basename((JSON.parse(raw) as [string])[0]), raw);
        }
        return found;
      });
      const before = yield* contents;
      assert.deepStrictEqual([...before.keys()].sort(), ["a.db", "b.db"]);

      // The same databases as the old file held them: read once, then replaced by the folder.
      yield* fs.remove(directory, { recursive: true });
      yield* fs.writeFileString(
        legacy,
        `{"version":2,"entries":[${[...before.values()].join(",")}]}`,
      );
      const moved = makeAntigravityUsageCache();
      assert.strictEqual(yield* loadAntigravityUsageDiskCache(directory, moved), 2);
      assert.strictEqual((yield* readAntigravityUsage(dir, 0, moved)).changed, false);
      yield* saveAntigravityUsageDiskCache(directory, moved);
      assert.deepStrictEqual(yield* contents, before);
      assert.isFalse(yield* fs.exists(legacy));

      // One conversation grows: only its file is written again. A removed one loses its file.
      const reloaded = makeAntigravityUsageCache();
      yield* loadAntigravityUsageDiskCache(directory, reloaded);
      const writes: string[] = [];
      yield* seed("a.db", 1);
      yield* readAntigravityUsage(dir, 0, reloaded);
      for (const name of yield* fs.readDirectory(directory)) {
        const file = path.join(directory, name);
        yield* fs.utimes(file, 1, 1);
      }
      yield* saveAntigravityUsageDiskCache(directory, reloaded);
      for (const name of yield* fs.readDirectory(directory)) {
        const file = path.join(directory, name);
        const { mtime } = yield* fs.stat(file);
        if (mtime._tag === "Some" && mtime.value.getTime() > 1000)
          writes.push(path.basename((JSON.parse(yield* fs.readFileString(file)) as [string])[0]));
      }
      assert.deepStrictEqual(writes, ["a.db"]);
      yield* fs.remove(path.join(dir, "b.db"));
      yield* readAntigravityUsage(dir, 0, reloaded);
      yield* saveAntigravityUsageDiskCache(directory, reloaded);
      assert.deepStrictEqual([...(yield* contents).keys()], ["a.db"]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
