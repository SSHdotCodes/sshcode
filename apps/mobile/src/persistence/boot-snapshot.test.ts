/// <reference types="node" />

import * as NodeSqlite from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { SQLiteDatabase } from "expo-sqlite";

import {
  BOOT_SNAPSHOT_SCHEMA_VERSION,
  clearBootSnapshot,
  clearBootSnapshotEnvironment,
  flushBootSnapshotSync,
  installBootSnapshotAppStateFlush,
  readBootSnapshotSync,
  resetBootSnapshotMemoryCacheForTests,
  setBootSnapshotDatabaseProvider,
  updateBootSnapshot,
} from "./boot-snapshot";

function makeMemorySqlite(): {
  readonly sqlite: NodeSqlite.DatabaseSync;
  readonly db: SQLiteDatabase;
} {
  const sqlite = new NodeSqlite.DatabaseSync(":memory:");
  sqlite.exec(`
    CREATE TABLE client_boot_snapshot (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      schema_version INTEGER NOT NULL,
      payload TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
  const db = {
    getFirstSync: (sql: string, ...args: Array<string | number>) =>
      sqlite.prepare(sql).get(...args),
    runSync: (sql: string, ...args: Array<string | number>) => sqlite.prepare(sql).run(...args),
  } as unknown as SQLiteDatabase;
  return { sqlite, db };
}

describe("boot-snapshot", () => {
  let sqlite: NodeSqlite.DatabaseSync;

  beforeEach(() => {
    vi.useFakeTimers();
    const memory = makeMemorySqlite();
    sqlite = memory.sqlite;
    resetBootSnapshotMemoryCacheForTests();
    setBootSnapshotDatabaseProvider(() => memory.db);
  });

  afterEach(() => {
    resetBootSnapshotMemoryCacheForTests();
    setBootSnapshotDatabaseProvider(null);
    sqlite.close();
    vi.useRealTimers();
  });

  it("merges patches, debounces SQLite writes, and flushes synchronously on background", () => {
    const listeners = new Set<(state: string) => void>();
    const unsubscribe = installBootSnapshotAppStateFlush({
      addEventListener: (_type, listener) => {
        listeners.add(listener);
        return {
          remove: () => {
            listeners.delete(listener);
          },
        };
      },
    });

    updateBootSnapshot({
      syncCursors: { "env-1": { shellSequence: 42, serverConfigDigest: "digest-1" } },
      lastConnectedRoutes: { "env-1": "direct:https://mac.tailnet:3773" },
    });
    updateBootSnapshot({
      syncCursors: { "env-1": { knownProjectIdentities: "abc123" } },
      preferences: { themeMode: "dark", baseFontSize: 15 },
    });

    // Not flushed before debounce fires.
    expect(sqlite.prepare("SELECT payload FROM client_boot_snapshot").get()).toBeUndefined();

    // Backgrounding flushes synchronously.
    for (const listener of listeners) listener("background");
    unsubscribe();

    resetBootSnapshotMemoryCacheForTests();
    const restored = readBootSnapshotSync();
    expect(restored).toEqual({
      syncCursors: {
        "env-1": {
          shellSequence: 42,
          serverConfigDigest: "digest-1",
          knownProjectIdentities: "abc123",
        },
      },
      lastConnectedRoutes: { "env-1": "direct:https://mac.tailnet:3773" },
      preferences: { themeMode: "dark", baseFontSize: 15 },
    });
  });

  it("bounds homeFirstScreen shells/projects to 20 and strips oversized favicons", () => {
    updateBootSnapshot({
      homeFirstScreen: {
        shells: Array.from({ length: 30 }, (_, index) => ({ id: `t-${index}` })),
        projects: Array.from({ length: 25 }, (_, index) => ({ id: `p-${index}` })),
        favicons: {
          small: "data:image/png;base64,abc",
          huge: `data:image/png;base64,${"a".repeat(5_000)}`,
        },
      },
    });
    flushBootSnapshotSync();
    resetBootSnapshotMemoryCacheForTests();

    const restored = readBootSnapshotSync();
    expect(restored?.homeFirstScreen?.shells).toHaveLength(20);
    expect(restored?.homeFirstScreen?.projects).toHaveLength(20);
    expect(restored?.homeFirstScreen?.favicons).toEqual({ small: "data:image/png;base64,abc" });
  });

  it("clears individual environments and handles corrupt/stale schema safely", () => {
    updateBootSnapshot({
      syncCursors: { "env-1": { shellSequence: 1 }, "env-2": { shellSequence: 2 } },
      lastConnectedRoutes: { "env-1": "r1", "env-2": "r2" },
    });
    clearBootSnapshotEnvironment("env-1");
    flushBootSnapshotSync();
    resetBootSnapshotMemoryCacheForTests();
    expect(readBootSnapshotSync()).toEqual({
      syncCursors: { "env-2": { shellSequence: 2 } },
      lastConnectedRoutes: { "env-2": "r2" },
    });

    clearBootSnapshot();
    resetBootSnapshotMemoryCacheForTests();
    expect(readBootSnapshotSync()).toBeNull();

    sqlite
      .prepare(
        "INSERT INTO client_boot_snapshot (singleton, schema_version, payload, updated_at) VALUES (1, ?, ?, ?)",
      )
      .run(BOOT_SNAPSHOT_SCHEMA_VERSION + 1, "{}", Date.now());
    resetBootSnapshotMemoryCacheForTests();
    expect(readBootSnapshotSync()).toBeNull();
  });

  it("strips removed environment Frame-1 shells, projects, and favicons and flushes immediately", () => {
    updateBootSnapshot({
      syncCursors: { "env-1": { shellSequence: 5 }, "env-2": { shellSequence: 9 } },
      homeFirstScreen: {
        shells: [
          { environmentId: "env-1", id: "t-1", title: "Private thread" },
          { environmentId: "env-2", id: "t-2", title: "Kept thread" },
        ],
        projects: [
          { environmentId: "env-1", id: "p-1", title: "Removed project" },
          { environmentId: "env-2", id: "p-2", title: "Kept project" },
        ],
        settlementEnvironmentIds: ["env-1", "env-2"],
        snoozeEnvironmentIds: ["env-1"],
        pinningEnvironmentIds: ["env-1", "env-2"],
        favicons: {
          "p-1": "data:image/png;base64,removed",
          "env-1:p-1": "data:image/png;base64,removed2",
          "p-2": "data:image/png;base64,kept",
        },
      },
    });
    flushBootSnapshotSync();

    // Clearing must flush synchronously without waiting for the debounce timer.
    clearBootSnapshotEnvironment("env-1");
    resetBootSnapshotMemoryCacheForTests();

    expect(readBootSnapshotSync()).toEqual({
      syncCursors: { "env-2": { shellSequence: 9 } },
      homeFirstScreen: {
        shells: [{ environmentId: "env-2", id: "t-2", title: "Kept thread" }],
        projects: [{ environmentId: "env-2", id: "p-2", title: "Kept project" }],
        settlementEnvironmentIds: ["env-2"],
        snoozeEnvironmentIds: [],
        pinningEnvironmentIds: ["env-2"],
        favicons: { "p-2": "data:image/png;base64,kept" },
      },
    });
  });
});
