/// <reference types="node" />

import * as NodeSqlite from "node:sqlite";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { presentThreadShell } from "@t3tools/client-runtime/state/models";
import { presentSessionBox } from "@t3tools/client-runtime/state/session-boxes";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import type { SQLiteDatabase } from "expo-sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { v2ThreadShell } from "../../../../../packages/client-runtime/src/state/orchestrationV2TestFixtures";
import {
  flushBootSnapshotSync,
  resetBootSnapshotMemoryCacheForTests,
  setBootSnapshotDatabaseProvider,
  updateBootSnapshot,
} from "../../persistence/boot-snapshot";
import type { ThreadListV2ListItem } from "../threads/threadListV2";
import {
  captureHomeFirstScreenSnapshot,
  homeFirstScreenFilterKey,
  homeFirstScreenSignature,
  restorePendingHomeRows,
  restorePendingHomeCapabilities,
  readHomeBootFirstScreenSync,
  resetHomeBootFirstScreenCacheForTests,
} from "./home-boot-snapshot";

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

describe("home-boot-snapshot", () => {
  let sqlite: NodeSqlite.DatabaseSync;

  beforeEach(() => {
    const memory = makeMemorySqlite();
    sqlite = memory.sqlite;
    resetBootSnapshotMemoryCacheForTests();
    resetHomeBootFirstScreenCacheForTests();
    setBootSnapshotDatabaseProvider(() => memory.db);
  });

  afterEach(() => {
    resetHomeBootFirstScreenCacheForTests();
    resetBootSnapshotMemoryCacheForTests();
    setBootSnapshotDatabaseProvider(null);
    sqlite.close();
  });

  it("captures and synchronously hydrates top Home rows and referenced projects", () => {
    const envId = "env-1" as EnvironmentId;
    const projectId = "proj-1" as ProjectId;
    const thread = {
      environmentId: envId,
      id: "thread-1" as ThreadId,
      projectId,
      title: "Fix reopen latency",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-02T00:00:00.000Z",
      modelSelection: { provider: "claudeAgent", model: "claude-opus-4-6" },
      connectionPhase: "offline",
      source: { huge: "payload" },
    } as unknown as EnvironmentThreadShell;
    const project = {
      environmentId: envId,
      id: projectId,
      title: "sshcode",
      workspaceRoot: "/repo/sshcode",
      scripts: [{ id: "dev", name: "dev", command: "vp run dev" }],
    } as unknown as EnvironmentProject;
    const items = [
      { type: "v2-thread", key: "env-1:thread-1", item: { thread, pinned: false } },
    ] as unknown as ReadonlyArray<ThreadListV2ListItem>;

    const filterKey = homeFirstScreenFilterKey(null, "");
    const captured = captureHomeFirstScreenSnapshot({
      filterKey,
      items,
      projectByKey: new Map([[`${envId}:${projectId}`, project]]),
      settlementEnvironmentIds: new Set([envId]),
      snoozeEnvironmentIds: new Set([envId]),
      pinningEnvironmentIds: new Set(),
    });
    expect(homeFirstScreenSignature(captured)).toContain("Fix reopen latency");

    updateBootSnapshot({ homeFirstScreen: captured });
    flushBootSnapshotSync();
    resetBootSnapshotMemoryCacheForTests();
    resetHomeBootFirstScreenCacheForTests();

    const hydrated = readHomeBootFirstScreenSync(filterKey);
    expect(hydrated).not.toBeNull();
    expect(hydrated?.threads).toHaveLength(1);
    expect(hydrated?.threads[0]?.title).toBe("Fix reopen latency");
    expect(hydrated?.threads[0]?.source).toEqual({});
    expect(hydrated?.projects).toHaveLength(1);
    expect(hydrated?.projects[0]?.scripts).toEqual([]);
    expect(hydrated?.settlementEnvironmentIds.has(envId)).toBe(true);
    expect(readHomeBootFirstScreenSync(homeFirstScreenFilterKey("other", ""))).toBeNull();
  });

  it("draws a chat on the first frame as the full list does a moment later", () => {
    const thread = presentThreadShell("env-1" as EnvironmentId, {
      ...v2ThreadShell,
      replyPreview: "Two of the three tests pass now.",
      replyAttention: "decision",
      latestRequest: "Now fix the third",
      boxName: "Login tests",
      boxFace: "topic-training-3",
      latestVisibleMessage: null,
    });
    const capture = (shown: EnvironmentThreadShell) =>
      captureHomeFirstScreenSnapshot({
        filterKey: homeFirstScreenFilterKey(null, ""),
        items: [
          { type: "v2-thread", key: "row", item: { thread: shown, pinned: false } },
        ] as unknown as ReadonlyArray<ThreadListV2ListItem>,
        projectByKey: new Map(),
        settlementEnvironmentIds: new Set(),
        snoozeEnvironmentIds: new Set(),
        pinningEnvironmentIds: new Set(),
      });
    updateBootSnapshot({ homeFirstScreen: capture(thread) });
    flushBootSnapshotSync();
    resetBootSnapshotMemoryCacheForTests();
    resetHomeBootFirstScreenCacheForTests();

    const saved = readHomeBootFirstScreenSync(homeFirstScreenFilterKey(null, ""))!.threads[0]!;
    const context = { now: Date.parse(thread.updatedAt), unseen: false };
    expect(presentSessionBox(saved, context)).toEqual(presentSessionBox(thread, context));
    expect(saved.source).toEqual({
      replyPreview: "Two of the three tests pass now.",
      replyAttention: "decision",
      latestRequest: "Now fix the third",
      boxName: "Login tests",
      boxFace: "topic-training-3",
    });
    // The reply line can arrive after the chat's last change, and is saved then too.
    const later = { ...thread, source: { ...thread.source, replyPreview: "All pass." } };
    expect(homeFirstScreenSignature(capture(later))).not.toBe(
      homeFirstScreenSignature(capture(thread)),
    );
  });
});

it("keeps a second computer's pins and projects until that computer is ready", () => {
  const mac = "mac" as EnvironmentId,
    workstation = "workstation" as EnvironmentId,
    removed = "disabled" as EnvironmentId;
  const row = (environmentId: EnvironmentId, id: string) => ({ id, environmentId });
  const saved = [
    row(mac, "archived"),
    row(workstation, "pinned"),
    row(workstation, "live"),
    row(removed, "private"),
  ];
  const current = [row(mac, "pinned"), row(workstation, "live")];
  const waiting = new Set([workstation]);
  const first = restorePendingHomeRows(current, saved, waiting);
  expect(first).toEqual([...current, saved[1]]);
  expect(first[1]).toBe(current[1]);
  expect(
    restorePendingHomeCapabilities(new Set([mac]), new Set([workstation, removed]), waiting),
  ).toEqual(new Set([mac, workstation]));
  expect(restorePendingHomeRows(current, saved, new Set())).toBe(current);
  expect(restorePendingHomeRows([saved[1]!], saved, new Set([mac]))).toEqual([saved[1], saved[0]]);
});
