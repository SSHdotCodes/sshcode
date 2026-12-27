/**
 * Clears what SSHCode itself left in the user's repositories and nothing reads any more:
 *
 * - the snapshots ("undo" points) of chats deleted at least a week ago. Every turn makes one, as a
 *   ref of its own, and each ref is read by every fetch and keeps its files alive in the repository;
 * - scratch indexes of snapshots a killed server never finished, each as large as the repository's
 *   own index;
 * - copies of a folder's files from before a rewind, and merges an agent had checked, once old.
 *
 * Only snapshots whose chat this database knows and has marked deleted are touched, so another
 * SSHCode's snapshots in a shared repository stay. Branches, commits and worktrees are never
 * looked at. A pass is limited, and one that stops halfway goes on at the next.
 */
import { CheckpointScopeId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import {
  BEFORE_REWIND_REFS_PREFIX,
  CHECKPOINT_REFS_PREFIX,
  checkpointRefForScopeOrdinal,
} from "../orchestration-v2/CheckpointService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";

/** How long a deleted chat keeps its snapshots. */
export const DELETED_CHAT_GRACE = Duration.days(7);
/** No snapshot takes this long, so its scratch index belongs to a server that is gone. */
export const SCRATCH_INDEX_AGE = Duration.days(1);
/** Merges `merge_task` checked, one per task. */
export const MERGE_TASK_REFS_PREFIX = "refs/t3/merge-task";
/**
 * Refs that belong to no chat, and how long each is of use. The first saves edits a rewind took
 * away; the second holds a merge to fast-forward to, which only works until the branch moves on.
 */
export const AGING_REFS = [
  { prefix: BEFORE_REWIND_REFS_PREFIX, keep: Duration.days(30) },
  { prefix: MERGE_TASK_REFS_PREFIX, keep: Duration.days(7) },
] as const;
/** Refs removed per repository and pass, in one Git transaction. */
export const REFS_PER_PASS = 1_000;

const SCRATCH_INDEX = /^t3-checkpoint-index-[0-9a-f-]{36}(?:\.lock)?$/;

/**
 * Snapshot scopes of deleted chats nobody reads through any more. A copy ("fork") shows the turns
 * it was made from with the first chat's snapshots, and a moved chat can come back, so both keep
 * them.
 */
const deletedScopes = Effect.fn("GitLeftovers.deletedScopes")(function* (deletedBefore: string) {
  const sql = yield* SqlClient.SqlClient;
  const forks = yield* sql<{ threadId: string; source: string; deleted: number }>`
    SELECT thread_id AS "threadId", json_extract(payload_json, '$.forkedFrom.threadId') AS source,
      deleted_at IS NOT NULL AS deleted
    FROM orchestration_v2_projection_threads
    WHERE json_extract(payload_json, '$.forkedFrom.type') = 'run'
  `.pipe(NodeSqliteClient.backgroundRead);
  const sourceOf = new Map(forks.map((fork) => [fork.threadId, fork.source]));
  const readByFork = new Set<string>();
  for (const fork of forks) {
    if (fork.deleted) continue;
    for (
      let source: string | undefined = fork.source;
      source !== undefined && !readByFork.has(source);
      source = sourceOf.get(source)
    )
      readByFork.add(source);
  }
  const scopes = yield* sql<{ threadId: string; scopeId: string }>`
    SELECT thread.thread_id AS "threadId", scope.scope_id AS "scopeId"
    FROM orchestration_v2_projection_threads AS thread
    CROSS JOIN orchestration_v2_projection_checkpoint_scopes AS scope
      ON scope.thread_id = thread.thread_id
    WHERE thread.deleted_at < ${deletedBefore}
      AND json_type(thread.payload_json, '$.movedFrom') IS NULL
      AND json_type(thread.payload_json, '$.movedTo') IS NULL
  `.pipe(NodeSqliteClient.backgroundRead);
  return scopes.filter((scope) => !readByFork.has(scope.threadId)).map((scope) => scope.scopeId);
});

/** `refs/…/<scope>/ordinal/<n>` without its ordinal. */
const scopePrefix = (ref: string) => ref.slice(0, ref.lastIndexOf("/") + 1);

const cleanRepository = Effect.fn("GitLeftovers.cleanRepository")(function* (
  cwd: string,
  commonDir: string,
  deleted: ReadonlySet<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const now = yield* Clock.currentTimeMillis;
  const cutoff = now - Duration.toMillis(SCRATCH_INDEX_AGE);
  let files = 0;
  for (const name of yield* fs.readDirectory(commonDir)) {
    if (!SCRATCH_INDEX.test(name)) continue;
    const file = path.join(commonDir, name);
    // Gone since it was listed: a snapshot that has just finished.
    const info = Option.getOrNull(yield* Effect.option(fs.stat(file)));
    const modified = info && Option.getOrNull(info.mtime);
    if (info?.type !== "File" || !modified || modified.getTime() >= cutoff) continue;
    yield* fs.remove(file, { force: true });
    files += 1;
  }
  const list = Effect.fnUntraced(function* (format: string, prefixes: ReadonlyArray<string>) {
    const listed = yield* git.execute({
      operation: "GitLeftovers.listRefs",
      cwd,
      args: ["for-each-ref", `--format=${format}`, ...prefixes.map((prefix) => `${prefix}/`)],
      maxOutputBytes: 64 * 1024 * 1024,
    });
    const lines = listed.stdout.split("\n");
    // Unfinished last line of a list cut off at the limit; empty otherwise.
    lines.pop();
    return lines.map((line) => {
      const [commit = "", ref = "", seconds = ""] = line.split(" ");
      return { commit, ref, seconds };
    });
  });
  const aged = (yield* list(
    "%(objectname) %(refname) %(committerdate:unix)",
    AGING_REFS.map(({ prefix }) => prefix),
  )).filter(({ ref, seconds }) => {
    const kind = AGING_REFS.find(({ prefix }) => ref.startsWith(`${prefix}/`));
    return (
      kind !== undefined &&
      seconds !== "" &&
      Number(seconds) * 1_000 < now - Duration.toMillis(kind.keep)
    );
  });
  const found = [
    ...aged,
    ...(deleted.size === 0
      ? []
      : (yield* list("%(objectname) %(refname)", [CHECKPOINT_REFS_PREFIX])).filter(({ ref }) =>
          deleted.has(scopePrefix(ref)),
        )),
  ];
  const obsolete = found.slice(0, REFS_PER_PASS);
  if (obsolete.length === 0) return { files, refs: 0, more: false };
  yield* git.execute({
    operation: "GitLeftovers.deleteRefs",
    cwd,
    args: [...GitVcsDriver.HOOKS_OFF, "update-ref", "--no-deref", "--stdin"],
    // Naming the commit makes Git refuse a ref that changed since it was listed.
    stdin: obsolete.map(({ commit, ref }) => `delete ${ref} ${commit}\n`).join(""),
  });
  return { files, refs: obsolete.length, more: found.length > obsolete.length };
});

/**
 * Cleans the repositories of all projects, one after the other. Never fails. True when a
 * repository has more left than one pass takes.
 */
export const cleanGitLeftovers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const scopes = yield* deletedScopes(
    DateTime.formatIso(DateTime.subtractDuration(yield* DateTime.now, DELETED_CHAT_GRACE)),
  );
  const deleted = new Set<string>();
  for (const scopeId of scopes)
    deleted.add(
      scopePrefix(
        yield* checkpointRefForScopeOrdinal({
          scopeId: CheckpointScopeId.make(scopeId),
          ordinalWithinScope: 0,
        }),
      ),
    );
  const projects = yield* sql<{ cwd: string }>`
    SELECT DISTINCT workspace_root AS cwd FROM projection_projects
  `;
  const seen = new Set<string>();
  let unfinished = false;
  for (const { cwd } of projects) {
    yield* Effect.gen(function* () {
      if (!(yield* fs.exists(cwd))) return;
      const common = yield* git.execute({
        operation: "GitLeftovers.commonDirectory",
        cwd,
        args: ["rev-parse", "--git-common-dir"],
        allowNonZeroExit: true,
      });
      if (common.exitCode !== 0) return;
      const commonDir = yield* fs.realPath(path.resolve(cwd, common.stdout.trim()));
      if (seen.has(commonDir)) return;
      seen.add(commonDir);
      const { files, refs, more } = yield* cleanRepository(cwd, commonDir, deleted);
      unfinished ||= more;
      if (files + refs > 0)
        yield* Effect.logInfo("Cleared leftovers from a repository", { cwd, files, refs });
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not clear leftovers from a repository", { cwd, cause }),
      ),
    );
  }
  return unfinished;
}).pipe(
  Effect.catch((cause) =>
    Effect.as(Effect.logWarning("Could not look for leftovers in Git", { cause }), false),
  ),
  Effect.withSpan("GitLeftovers.clean"),
);
