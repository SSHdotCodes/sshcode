// @effect-diagnostics-next-line nodeBuiltinImport:off - test creates symlinks and SQLite fixtures in temp dirs.
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";
import * as FileSystem from "effect/FileSystem";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it, vi } from "@effect/vitest";
import { MODELSCOPE_QWEN_INSTANCE_ID, ProviderInstanceId } from "@t3tools/contracts";
import { AcpRegistrySettings } from "@t3tools/provider-acp-registry/settings";
import type { ProviderUsageInstance } from "@t3tools/provider-core/server/usage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../../config.ts";
import { makeDevinUsageReader } from "./devinUsage.ts";
import { makeHermesUsageReader } from "./hermesUsage.ts";
import { qwenUsageReader } from "./qwenUsage.ts";
import { kimiUsageReader } from "./kimiUsage.ts";
import { vibeUsageReader } from "./vibeUsage.ts";

const readers = [vibeUsageReader, qwenUsageReader, kimiUsageReader].filter(
  (reader) => reader.kind === "transcripts",
);
const decodeConfig = Schema.decodeUnknownSync(AcpRegistrySettings);

function instance(
  agentId: string | undefined,
  suffix = "one",
): ProviderUsageInstance<AcpRegistrySettings> {
  return {
    instanceId: ProviderInstanceId.make(`registry-${suffix}`),
    configured: true,
    config: agentId === undefined ? undefined : decodeConfig({ agentId }),
    // Every process inherits these variables. Selecting by the presence of a home is wrong.
    environment: {
      QWEN_HOME: `~/qwen-${suffix}`,
      KIMI_SHARE_DIR: `~/kimi-${suffix}`,
      VIBE_HOME: `~/vibe-${suffix}`,
    },
  };
}

describe("registry usage composition", () => {
  it.effect("refreshes Hermes counters in place and drops deleted sessions in a live WAL", () =>
    Effect.gen(function* () {
      const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
        prefix: "test-hermes-usage-",
      });
      const path = yield* Path.Path;
      const database = path.join(dir, "state.db");
      const db = yield* Effect.acquireRelease(
        Effect.sync(() => new NodeSqlite.DatabaseSync(database)),
        (db) => Effect.sync(() => db.close()),
      );
      db.exec(`PRAGMA journal_mode = WAL;
        CREATE TABLE sessions (id TEXT PRIMARY KEY, started_at REAL, model TEXT, input_tokens INTEGER, output_tokens INTEGER);
        INSERT INTO sessions VALUES ('first', 100, 'small', 10, 5), ('second', 300, 'big', 0, 4);`);
      const agent = { ...instance("hermes"), environment: { HERMES_HOME: dir } };
      const reader = makeHermesUsageReader();
      if (reader.kind !== "scan") throw new Error("Expected a database reader");
      const scan = (windowStartMs = 0) =>
        reader
          .scan({
            instances: [{ ...instance("other-agent"), environment: agent.environment }, agent],
            settings: {} as never,
            windowStartMs,
            retentionCutoffMs: 0,
            awaitRefresh: true,
          })
          .pipe(
            Effect.map((scans) =>
              scans.flatMap((scan) => scan.files?.flatMap((file) => file.records) ?? []),
            ),
          );
      const dataVersion = () => db.prepare("PRAGMA data_version").get();
      const original = dataVersion();
      const before = yield* scan();
      expect(before.map((item) => item.totals.outputTokens)).toEqual([5, 4]);
      db.exec(`CREATE TABLE session_model_usage (session_id TEXT, model TEXT, last_seen REAL,
          input_tokens INTEGER, output_tokens INTEGER, estimated_cost_usd REAL, cost_status TEXT);
        INSERT INTO session_model_usage VALUES ('first','small',110,10,5,0.8,'estimated');`);
      const split = yield* scan();
      expect(split.map((item) => item.reportedCostUsd)).toEqual([0.8, null]);
      db.exec(
        "UPDATE session_model_usage SET last_seen=200, output_tokens=7 WHERE session_id='first'",
      );
      const fresh = yield* scan();
      expect(fresh.map((item) => item.totals.outputTokens)).toEqual([7, 4]);
      expect(fresh[1]).toBe(split[1]);
      expect(yield* scan(250_000)).toEqual([fresh[1]]);
      db.exec("DELETE FROM sessions WHERE id='second'");
      expect(yield* scan()).toEqual([fresh[0]]);
      expect(dataVersion()).toEqual(original);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Hermes does not double-count cost across actual/estimated columns and catches same-second updates",
    () =>
      Effect.gen(function* () {
        const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
          prefix: "test-hermes-usage-reconcile-",
        });
        const path = yield* Path.Path;
        const database = path.join(dir, "state.db");
        const db = yield* Effect.acquireRelease(
          Effect.sync(() => new NodeSqlite.DatabaseSync(database)),
          (db) => Effect.sync(() => db.close()),
        );
        db.exec(`PRAGMA journal_mode = WAL;
          CREATE TABLE sessions (
            id TEXT PRIMARY KEY, started_at REAL, model TEXT,
            input_tokens INTEGER, output_tokens INTEGER,
            estimated_cost_usd REAL, actual_cost_usd REAL, cost_status TEXT
          );
          CREATE TABLE session_model_usage (
            session_id TEXT, model TEXT, last_seen REAL,
            input_tokens INTEGER, output_tokens INTEGER,
            estimated_cost_usd REAL, actual_cost_usd REAL, cost_status TEXT
          );
          INSERT INTO sessions VALUES ('s1', 100, 'm1', 12, 5, 0.10, 0.10, 'actual');
          INSERT INTO session_model_usage VALUES ('s1', 'm1', 110, 10, 4, 0.10, 0, 'estimated');`);
        const paid = {
          ...instance("hermes", "paid"),
          environment: { HERMES_HOME: dir },
        };
        const reader = makeHermesUsageReader();
        if (reader.kind !== "scan") throw new Error("Expected a database reader");

        const initial = yield* reader.scan({
          instances: [paid],
          settings: {} as never,
          windowStartMs: 0,
          retentionCutoffMs: 0,
          awaitRefresh: true,
        });
        expect(initial).toHaveLength(1);
        const records = initial[0]?.files?.flatMap((file) => file.records) ?? [];
        const totalCost = records.reduce((sum, item) => sum + (item.reportedCostUsd ?? 0), 0);
        // Model row already reported $0.10; the 3-token session remainder must not report $0.10 again.
        expect(totalCost).toBeCloseTo(0.1, 6);

        // Same-second in-place update to session_model_usage must invalidate the cached session.
        db.exec("UPDATE session_model_usage SET output_tokens = 9 WHERE session_id = 's1'");
        const refreshed = yield* reader.scan({
          instances: [paid],
          settings: {} as never,
          windowStartMs: 0,
          retentionCutoffMs: 0,
          awaitRefresh: true,
        });
        const refreshedRecords = refreshed[0]?.files?.flatMap((file) => file.records) ?? [];
        expect(refreshedRecords.reduce((sum, item) => sum + item.totals.outputTokens, 0)).toBe(9);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("reads only the selected agent's home, with isolated Kimi instances", () =>
    Effect.gen(function* () {
      for (const [agentId, provider, expected] of [
        ["qwen-code", "qwen-code", "/sandbox/qwen-one/projects"],
        ["kimi", "kimi", "/sandbox/kimi-one/sessions"],
        ["mistral-vibe", "vibe", "/sandbox/vibe-one/logs/session/unified"],
      ] as const) {
        const sources = yield* Effect.forEach(readers, (reader) =>
          reader
            .directories(instance(agentId))
            .pipe(Effect.map((dirs) => ({ provider: reader.provider, dirs }))),
        );
        expect(sources.filter((source) => source.dirs.length > 0)).toEqual([
          {
            provider,
            dirs: [{ dir: expected, ...(provider === "kimi" ? { fileName: "wire.jsonl" } : {}) }],
          },
        ]);
      }
      const kimi = readers.find((reader) => reader.provider === "kimi")!;
      expect(yield* kimi.directories(instance("kimi", "two"))).toEqual([
        { dir: "/sandbox/kimi-two/sessions", fileName: "wire.jsonl" },
      ]);
      // The new registry entry always runs Kimi Code, even with a legacy home in the environment.
      const modern = instance("kimi-code");
      expect(yield* kimi.directories(modern)).toEqual([
        { dir: "/sandbox/.kimi-code/sessions", fileName: "wire.jsonl" },
      ]);
      expect(
        yield* kimi.directories({
          ...modern,
          environment: { ...modern.environment, KIMI_CODE_HOME: "~/code-profile" },
        }),
      ).toEqual([{ dir: "/sandbox/code-profile/sessions", fileName: "wire.jsonl" }]);
      const kimiHomes = (environment: NodeJS.ProcessEnv) =>
        kimi
          .directories({ ...instance("kimi"), environment })
          .pipe(Effect.map((dirs) => dirs.map(({ dir }) => dir)));
      // Kimi CLI 1.x writes to ~/.kimi, Kimi Code 2.x to ~/.kimi-code; each has its own variable.
      expect(yield* kimiHomes({})).toEqual([
        "/sandbox/.kimi/sessions",
        "/sandbox/.kimi-code/sessions",
      ]);
      expect(yield* kimiHomes({ KIMI_CODE_HOME: "/work/kimi" })).toEqual(["/work/kimi/sessions"]);
      expect(
        yield* kimiHomes({ KIMI_SHARE_DIR: "/old/kimi", KIMI_CODE_HOME: "/work/kimi" }),
      ).toEqual(["/old/kimi/sessions", "/work/kimi/sessions"]);
      expect(
        yield* kimiHomes({ KIMI_SHARE_DIR: "/work/kimi", KIMI_CODE_HOME: "/work/kimi" }),
      ).toEqual(["/work/kimi/sessions"]);
      // ModelScope runs in its own home; the driver ignores QWEN_HOME for it.
      const qwen = readers.find((reader) => reader.provider === "qwen-code")!;
      const path = yield* Path.Path;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      expect(
        yield* qwen.directories({
          ...instance("qwen-code"),
          instanceId: ProviderInstanceId.make(MODELSCOPE_QWEN_INSTANCE_ID),
        }),
      ).toEqual([{ dir: path.join(stateDir, "qwen-modelscope", "projects") }]);
      for (const config of [undefined, "hermes", "other-agent", ""]) {
        for (const reader of readers)
          expect(yield* reader.directories(instance(config))).toEqual([]);
      }
    }).pipe(
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "registry-usage-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
      Effect.provideService(HostProcess.HomeDirectory, "/sandbox"),
    ),
  );

  it.effect("rejects relative env paths across registry usage readers", () =>
    Effect.gen(function* () {
      const qwen = readers.find((reader) => reader.provider === "qwen-code")!;
      const kimi = readers.find((reader) => reader.provider === "kimi")!;
      const vibe = readers.find((reader) => reader.provider === "vibe")!;
      expect(
        yield* qwen.directories({
          ...instance("qwen-code"),
          environment: { QWEN_HOME: "./relative-qwen" },
        }),
      ).toEqual([]);
      expect(
        yield* kimi.directories({
          ...instance("kimi"),
          environment: { KIMI_SHARE_DIR: "./relative-kimi", KIMI_CODE_HOME: "../kimi-code" },
        }),
      ).toEqual([]);
      expect(
        yield* vibe.directories({
          ...instance("mistral-vibe"),
          environment: { VIBE_HOME: "./relative-vibe" },
        }),
      ).toEqual([]);

      const root = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
        prefix: "test-usage-rel-",
      });
      const path = yield* Path.Path;
      const rel = path.relative(process.cwd(), root);
      const db = yield* Effect.acquireRelease(
        Effect.sync(() => new NodeSqlite.DatabaseSync(path.join(root, "state.db"))),
        (conn) => Effect.sync(() => conn.close()),
      );
      db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, started_at REAL, model TEXT, input_tokens INTEGER, output_tokens INTEGER);
        INSERT INTO sessions VALUES ('s1', 100, 'm', 10, 5);`);

      const hermes = makeHermesUsageReader();
      if (hermes.kind !== "scan") throw new Error("Expected scan reader");
      const relHermes = yield* hermes.scan({
        instances: [{ ...instance("hermes"), environment: { HERMES_HOME: rel } }],
        settings: {} as never,
        windowStartMs: 0,
        retentionCutoffMs: 0,
        awaitRefresh: true,
      });
      expect(relHermes.flatMap((s) => s.files ?? [])).toEqual([]);

      const devinDir = path.join(root, "devin", "cli");
      NodeFS.mkdirSync(devinDir, { recursive: true });
      const devinDb = yield* Effect.acquireRelease(
        Effect.sync(() => new NodeSqlite.DatabaseSync(path.join(devinDir, "sessions.db"))),
        (conn) => Effect.sync(() => conn.close()),
      );
      devinDb.exec(`CREATE TABLE message_nodes (row_id INTEGER PRIMARY KEY, session_id TEXT, node_id INTEGER, chat_message TEXT, created_at INTEGER);
        INSERT INTO message_nodes VALUES (1, 's1', 1, '{"metadata":{"generation_model":"m","metrics":{"input_tokens":5,"output_tokens":3}}}', 1795052675);`);
      const devin = makeDevinUsageReader();
      if (devin.kind !== "scan") throw new Error("Expected scan reader");
      const relDevin = yield* devin.scan({
        instances: [{ ...instance("devin"), environment: { XDG_DATA_HOME: rel } }],
        settings: {} as never,
        windowStartMs: 0,
        retentionCutoffMs: 0,
        awaitRefresh: true,
      });
      expect(relDevin.flatMap((s) => s.files ?? [])).toEqual([]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "registry-usage-rel-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
      Effect.provideService(HostProcess.HomeDirectory, "/sandbox"),
    ),
  );

  it.effect(
    "reads a Hermes home the person linked, but no linked WAL/SHM sidecar, foreign-owned home or SQLite view",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "test-hermes-sec-" });

        // Real valid Hermes home
        const realHome = path.join(root, "real-home");
        NodeFS.mkdirSync(realHome);
        const realDb = yield* Effect.acquireRelease(
          Effect.sync(() => new NodeSqlite.DatabaseSync(path.join(realHome, "state.db"))),
          (conn) => Effect.sync(() => conn.close()),
        );
        realDb.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, started_at REAL, model TEXT, input_tokens INTEGER, output_tokens INTEGER);
          INSERT INTO sessions VALUES ('s1', 100, 'm', 10, 5);`);

        const scanHermes = (hermesHome: string, reader = makeHermesUsageReader()) => {
          if (reader.kind !== "scan") throw new Error("Expected scan reader");
          return reader
            .scan({
              instances: [{ ...instance("hermes"), environment: { HERMES_HOME: hermesHome } }],
              settings: {} as never,
              windowStartMs: 0,
              retentionCutoffMs: 0,
              awaitRefresh: true,
            })
            .pipe(
              Effect.map((scans) => scans.flatMap((s) => s.files?.flatMap((f) => f.records) ?? [])),
            );
        };

        // 1. A home may be a link to another folder of the same person
        const linkHome = path.join(root, "link-home");
        NodeFS.symlinkSync(realHome, linkHome);
        expect((yield* scanHermes(linkHome)).map((r) => r.totals.outputTokens)).toEqual([5]);

        // 2. Symlinked state.db-wal sidecar must cause the DB to be refused
        const walHome = path.join(root, "wal-home");
        NodeFS.mkdirSync(walHome);
        NodeFS.copyFileSync(path.join(realHome, "state.db"), path.join(walHome, "state.db"));
        const dummyTarget = path.join(root, "dummy-wal");
        NodeFS.writeFileSync(dummyTarget, "");
        NodeFS.symlinkSync(dummyTarget, path.join(walHome, "state.db-wal"));
        expect(yield* scanHermes(walHome)).toEqual([]);

        // 3. Symlinked state.db-shm sidecar must also cause the DB to be refused
        const shmHome = path.join(root, "shm-home");
        NodeFS.mkdirSync(shmHome);
        NodeFS.copyFileSync(path.join(realHome, "state.db"), path.join(shmHome, "state.db"));
        NodeFS.symlinkSync(dummyTarget, path.join(shmHome, "state.db-shm"));
        expect(yield* scanHermes(shmHome)).toEqual([]);

        // 4. SQLite VIEW named sessions must be ignored (never executed)
        const viewHome = path.join(root, "view-home");
        NodeFS.mkdirSync(viewHome);
        const viewDb = yield* Effect.acquireRelease(
          Effect.sync(() => new NodeSqlite.DatabaseSync(path.join(viewHome, "state.db"))),
          (conn) => Effect.sync(() => conn.close()),
        );
        viewDb.exec(`CREATE VIEW sessions AS
          SELECT 'spoof' AS id, 100.0 AS started_at, 'm' AS model, 10 AS input_tokens, 5 AS output_tokens;`);
        expect(yield* scanHermes(viewHome)).toEqual([]);

        // 5. Foreign-owned directory/database must be refused without opening
        const foreignReader = makeHermesUsageReader({ currentUid: () => 999_999n });
        expect(yield* scanHermes(realHome, foreignReader)).toEqual([]);

        // 5b. Root inside a container (uid 0) reading a bind-mounted user home still counts usage
        const rootReader = makeHermesUsageReader({ currentUid: () => 0n });
        expect((yield* scanHermes(realHome, rootReader)).map((r) => r.totals.outputTokens)).toEqual(
          [5],
        );

        // 5c. Virtual tables with extra whitespace in DDL are also ignored
        const vtabHome = path.join(root, "vtab-home");
        NodeFS.mkdirSync(vtabHome);
        const vtabDb = yield* Effect.acquireRelease(
          Effect.sync(() => new NodeSqlite.DatabaseSync(path.join(vtabHome, "state.db"))),
          (conn) => Effect.sync(() => conn.close()),
        );
        vtabDb.exec(
          `CREATE  VIRTUAL TABLE sessions USING fts5(id, started_at, model, input_tokens, output_tokens);
           INSERT INTO sessions VALUES ('v1', 100, 'm', 10, 5);`,
        );
        expect(yield* scanHermes(vtabHome)).toEqual([]);

        // 6. Real valid Hermes home owned by current user still succeeds
        expect((yield* scanHermes(realHome)).map((r) => r.totals.outputTokens)).toEqual([5]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "reads Devin usage when XDG_DATA_HOME is a root-owned mount point containing the user's devin folder",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const mountDir = yield* fs.makeTempDirectoryScoped({ prefix: "test-devin-mount-" });
        const devinDir = path.join(mountDir, "devin", "cli");
        NodeFS.mkdirSync(devinDir, { recursive: true });
        const db = yield* Effect.acquireRelease(
          Effect.sync(() => new NodeSqlite.DatabaseSync(path.join(devinDir, "sessions.db"))),
          (conn) => Effect.sync(() => conn.close()),
        );
        db.exec(`CREATE TABLE message_nodes (row_id INTEGER PRIMARY KEY, session_id TEXT, node_id INTEGER, chat_message TEXT, created_at INTEGER);
          INSERT INTO message_nodes VALUES (1, 's1', 1, '{"metadata":{"generation_model":"m","metrics":{"input_tokens":5,"output_tokens":3}}}', 1795052675);`);

        // Simulate mountDir owned by root (uid 0) while devin/ and devin/cli/ are owned by the user.
        const realLstat = NodeFS.promises.lstat.bind(NodeFS.promises);
        const realStat = NodeFS.promises.stat.bind(NodeFS.promises);
        using _lstat = vi.spyOn(NodeFS.promises, "lstat").mockImplementation((async (
          target: Parameters<typeof NodeFS.promises.lstat>[0],
          opts?: Parameters<typeof NodeFS.promises.lstat>[1],
        ) => {
          const st = await realLstat(target, opts as never);
          if (String(target) === mountDir) {
            return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
              uid: typeof st.uid === "bigint" ? 0n : 0,
            });
          }
          return st;
        }) as typeof NodeFS.promises.lstat);
        using _stat = vi.spyOn(NodeFS.promises, "stat").mockImplementation((async (
          target: Parameters<typeof NodeFS.promises.stat>[0],
          opts?: Parameters<typeof NodeFS.promises.stat>[1],
        ) => {
          const st = await realStat(target, opts as never);
          if (String(target) === mountDir) {
            return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
              uid: typeof st.uid === "bigint" ? 0n : 0,
            });
          }
          return st;
        }) as typeof NodeFS.promises.stat);
        const devin = makeDevinUsageReader({
          currentUid: () => BigInt(process.getuid?.() ?? 1000),
        });
        if (devin.kind !== "scan") throw new Error("Expected scan reader");
        const scans = yield* devin.scan({
          instances: [{ ...instance("devin"), environment: { XDG_DATA_HOME: mountDir } }],
          settings: {} as never,
          windowStartMs: 0,
          retentionCutoffMs: 0,
          awaitRefresh: true,
        });
        expect(scans.flatMap((s) => s.files?.flatMap((f) => f.records) ?? [])).toHaveLength(1);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
