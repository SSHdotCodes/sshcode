import * as NodeServices from "@effect/platform-node/NodeServices";
import { CheckpointScopeId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import { checkpointRefForScopeOrdinal } from "../orchestration-v2/CheckpointService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { cleanGitLeftovers, REFS_PER_PASS } from "./gitLeftovers.ts";

const layerTest = GitVcsDriver.layer.pipe(
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "git-leftovers-" })),
  Layer.provideMerge(NodeServices.layer),
);

const encode = JSON.stringify;

const repository = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const sql = yield* SqlClient.SqlClient;
  const cwd = yield* fs
    .makeTempDirectoryScoped({ prefix: "git-leftovers-repo-" })
    .pipe(Effect.flatMap(fs.realPath));
  const run = (args: string[], stdin?: string, env?: NodeJS.ProcessEnv) =>
    git.execute({
      operation: "test",
      cwd,
      args,
      ...(stdin === undefined ? {} : { stdin }),
      ...(env === undefined ? {} : { env }),
    });
  yield* run(["init", "-b", "main"]);
  yield* run(["config", "user.email", "test@example.test"]);
  yield* run(["config", "user.name", "Test"]);
  yield* run(["commit", "--allow-empty", "-m", "initial"]);
  yield* sql`
    INSERT INTO projection_projects
      (project_id, title, workspace_root, scripts_json, created_at, updated_at)
    VALUES ('project', 'Project', ${cwd}, '[]', '2026-01-01', '2026-01-01')
  `;
  const now = yield* DateTime.now;
  /** A chat with `turns` snapshots, deleted `deletedDaysAgo` days ago or not at all. */
  const chat = (
    name: string,
    options: { deletedDaysAgo?: number; turns?: number; payload?: object } = {},
  ) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make(`thread-${name}`);
      const scopeId = CheckpointScopeId.make(`checkpoint-scope:thread:${threadId}:name:root`);
      const deletedAt =
        options.deletedDaysAgo === undefined
          ? null
          : DateTime.formatIso(DateTime.subtract(now, { days: options.deletedDaysAgo }));
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            created_at, updated_at, deleted_at, payload_json)
        VALUES (${threadId}, 'project', ${name}, 'codex', 'full-access', 'default',
          '2026-01-01', '2026-01-01', ${deletedAt}, ${encode(options.payload ?? {})})
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_checkpoint_scopes
          (scope_id, thread_id, node_id, kind, ordinal_within_parent, advances_app_run_count,
            created_at, payload_json)
        VALUES (${scopeId}, ${threadId}, 'node', 'root_run', 0, 1, '2026-01-01', '{}')
      `;
      const refs = yield* Effect.forEach(
        Array.from({ length: options.turns ?? 2 }, (_, index) => index),
        (ordinalWithinScope) => checkpointRefForScopeOrdinal({ scopeId, ordinalWithinScope }),
      );
      yield* run(["update-ref", "--stdin"], refs.map((ref) => `create ${ref} HEAD\n`).join(""));
      return refs;
    });
  const checkpoints = run(["for-each-ref", "--format=%(refname)", "refs/t3/"]).pipe(
    Effect.map(({ stdout }) => new Set(stdout.split("\n").filter(Boolean))),
  );
  return { fs, cwd, run, chat, checkpoints };
});

it.live("removes the snapshots of chats deleted a week ago and nobody else's", () =>
  Effect.gen(function* () {
    const { run, chat, checkpoints } = yield* repository;
    const copiedFrom = (name: string) => ({
      forkedFrom: { type: "run", threadId: `thread-${name}`, runId: "run" },
    });
    yield* chat("deleted", { deletedDaysAgo: 8, turns: 3 });
    const kept = (yield* Effect.all([
      chat("open"),
      chat("deleted-today", { deletedDaysAgo: 0 }),
      chat("moved", { deletedDaysAgo: 30, payload: { movedTo: { threadId: "there" } } }),
      // Its copy's copy is open and still shows this chat's turns.
      chat("copied", { deletedDaysAgo: 30 }),
      chat("copy", { deletedDaysAgo: 30, payload: copiedFrom("copied") }),
      chat("copy-of-copy", { payload: copiedFrom("copy") }),
    ])).flat();
    // Another SSHCode works in this repository too.
    const foreign = "refs/t3/orchestration-v2/checkpoints/c29tZWJvZHkgZWxzZQ/ordinal/0";
    yield* run(["update-ref", foreign, "HEAD"]);
    // Packed refs, as every repository has after Git tidied it up.
    yield* run(["pack-refs", "--all"]);

    expect(yield* cleanGitLeftovers).toBe(false);
    expect(yield* checkpoints).toEqual(new Set([...kept, foreign]));
    expect((yield* run(["rev-parse", "main"])).exitCode).toBe(0);
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.live("pruning a symbolic checkpoint never deletes another chat's snapshot", () =>
  Effect.gen(function* () {
    const { run, chat, checkpoints } = yield* repository;
    const expired = yield* chat("gone", { deletedDaysAgo: 8 });
    const live = yield* chat("live");
    yield* run(["symbolic-ref", expired[0]!, live[0]!]);
    yield* cleanGitLeftovers;
    expect(yield* checkpoints).toEqual(new Set(live));
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.live("removes old copies from before a rewind and old checked merges", () =>
  Effect.gen(function* () {
    const { run, checkpoints } = yield* repository;
    const now = yield* DateTime.now;
    const make = Effect.fnUntraced(function* (ref: string, daysAgo: number) {
      const at = DateTime.formatIso(DateTime.subtract(now, { days: daysAgo }));
      const { stdout } = yield* run(["commit-tree", "-m", ref, "HEAD^{tree}"], undefined, {
        GIT_COMMITTER_DATE: at,
        // When the work was written says nothing about how old the copy is.
        GIT_AUTHOR_DATE: DateTime.formatIso(now),
      });
      yield* run(["update-ref", ref, stdout.trim()]);
      return ref;
    });
    yield* make("refs/t3/before-rewind/app-11111111", 31);
    yield* make("refs/t3/merge-task/old", 8);
    const kept = [
      yield* make("refs/t3/before-rewind/app-22222222", 29),
      yield* make("refs/t3/merge-task/new", 6),
      // Not ours to judge, however old.
      yield* make("refs/t3/other/thing", 400),
      yield* make("refs/heads/main-copy", 400),
    ];
    expect(yield* cleanGitLeftovers).toBe(false);
    expect(yield* checkpoints).toEqual(new Set(kept.slice(0, 3)));
    expect((yield* run(["rev-parse", kept[3]!])).exitCode).toBe(0);
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.live("takes a large backlog a part at a time", () =>
  Effect.gen(function* () {
    const { chat, checkpoints } = yield* repository;
    yield* chat("long", { deletedDaysAgo: 8, turns: REFS_PER_PASS + 5 });
    expect(yield* cleanGitLeftovers).toBe(true);
    expect((yield* checkpoints).size).toBe(5);
    expect(yield* cleanGitLeftovers).toBe(false);
    expect((yield* checkpoints).size).toBe(0);
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.live("removes scratch indexes of killed snapshots, never one that may be in use", () =>
  Effect.gen(function* () {
    const { fs, cwd } = yield* repository;
    const id = "64db055a-52ec-4cb7-980f-f271ad7c0549";
    const at = (name: string) => `${cwd}/.git/${name}`;
    const names = {
      old: `t3-checkpoint-index-${id}`,
      oldLock: `t3-checkpoint-index-${id}.lock`,
      fresh: `t3-checkpoint-index-${id.replace("64", "65")}`,
      own: "t3-checkpoint-index-notes",
    };
    for (const name of Object.values(names)) yield* fs.writeFileString(at(name), "index");
    for (const name of [names.old, names.oldLock, names.own]) yield* fs.utimes(at(name), 1, 1);
    // Listed, but gone by the time it is looked at: a snapshot that has just finished.
    const finished = `t3-checkpoint-index-${id.replace("64", "00")}`;
    yield* fs.symlink("gone", at(finished));
    yield* cleanGitLeftovers;
    yield* fs.remove(at(finished));
    const left = yield* fs.readDirectory(at(""));
    expect(left.filter((name) => name.startsWith("t3-")).sort()).toEqual(
      [names.fresh, names.own].sort(),
    );
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);
