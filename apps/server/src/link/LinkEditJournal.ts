// @effect-diagnostics nodeBuiltinImport:off -- The owner-only journal is written before the folder mutation.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  CommandId,
  EventId,
  LINK_LIMITS,
  ThreadId,
  ThreadLinkError,
  TrimmedNonEmptyString,
  TurnItemId,
  type LinkFileWriteArgs,
  type OrchestrationV2FileChangeDetail,
  type ThreadLinkEditsCommand,
  type ThreadLinkEditsResult,
} from "@t3tools/contracts";
import { linkPeerTitle } from "@t3tools/provider-core/server/linkedPeerText";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { linkById } from "../orchestration-v2/ThreadLinks.ts";
import {
  LinkFolderError,
  type LinkFolderEdit,
  type LinkFolderReaderShape,
  type LinkWriteActivity,
} from "../workspace/LinkFolderReader.ts";

const burstMs = 10_000;
const diffLimit = 64 * 1024;
const journalName =
  /^(\d{13})-(\d{8})-([a-f0-9-]{36})-([a-f0-9-]{36})\.(json|pending|committed|published)$/u;
const safeLinkId = /^[a-zA-Z0-9_-]{1,128}$/u;
// The preimage is stored as base64, so an entry is at most 4/3 of the largest file plus metadata.
const journalFileLimit = Math.ceil(LINK_LIMITS.journalEntryBytes / 3) * 4 + 32 * 1024;
const activityFileLimit = 256 * 1024;
const activityCodec = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      at: Schema.Finite,
      bytes: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: journalFileLimit })),
      createOrDelete: Schema.Boolean,
    }),
  ),
);
const decodeActivity = Schema.decodeUnknownEffect(activityCodec);
const Entry = Schema.Struct({
  editId: Schema.String,
  groupId: Schema.String,
  path: Schema.String,
  /** The file's text before the edit, base64, or null when the edit created it. */
  beforeBase64: Schema.NullOr(Schema.String),
  beforeMode: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0o7777 }))),
  afterVersion: Schema.NullOr(Schema.String),
  at: Schema.Number,
  folder: Schema.String,
  threadId: ThreadId,
  linkId: CommandId,
  peer: Schema.String,
});
type Entry = typeof Entry.Type;
const decodeEntry = Schema.decodeUnknownEffect(Schema.fromJsonString(Entry));
const encodeEntry = Schema.encodeSync(Schema.fromJsonString(Entry));
// A preimage becomes undoable after the mutation and its row have both committed.
type JournalStage = "pending" | "committed" | "published";
type JournalFile = {
  file: string;
  stage: JournalStage;
  readonly linkId: string;
  readonly editId: string;
  readonly groupId: string;
  readonly at: number;
  readonly bytes: number;
  readonly dev: number;
  readonly ino: number;
};
type Burst = {
  readonly groupId: string;
  readonly start: number;
  readonly changes: ReadonlyArray<OrchestrationV2FileChangeDetail>;
  readonly diff: string | undefined;
};
type WriteGrant = { readonly folder: string; readonly threadId: ThreadId; readonly peer: string };

const denied = () => new LinkFolderError({ code: "denied" });
const journalIo = <A>(tryRun: () => Promise<A>) =>
  Effect.tryPromise({ try: tryRun, catch: denied });

async function readBounded(file: string, limit: number, expected?: JournalFile) {
  const handle = await NodeFSP.open(
    file,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
  );
  try {
    const stats = await handle.stat();
    if (
      !stats.isFile() ||
      stats.nlink !== 1 ||
      stats.size > limit ||
      (expected !== undefined && (stats.dev !== expected.dev || stats.ino !== expected.ino))
    ) {
      throw denied();
    }
    const bytes = Buffer.alloc(stats.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset !== stats.size) throw denied();
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, offset));
  } finally {
    await handle.close();
  }
}

async function syncDirectory(path: string, platform: NodeJS.Platform) {
  if (platform === "win32") return;
  const handle = await NodeFSP.open(
    path,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_DIRECTORY | NodeFS.constants.O_NOFOLLOW,
  );
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function saveAtomic(file: string, contents: string, platform: NodeJS.Platform) {
  const temporary = `${file}.${NodeCrypto.randomUUID()}.tmp`;
  const handle = await NodeFSP.open(temporary, "wx", 0o600);
  try {
    try {
      await handle.writeFile(contents);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await NodeFSP.rename(temporary, file);
    await syncDirectory(NodePath.dirname(file), platform);
  } finally {
    await NodeFSP.rm(temporary, { force: true });
  }
}

/** A bounded unified patch, with equal prefix and suffix lines shown as context. */
function patch(edit: LinkFolderEdit) {
  const lines = (text: string | null) =>
    text === null || text === "" ? [] : (text.match(/[^\n]*\n|[^\n]+/gu) ?? []);
  const before = lines(edit.before);
  const after = lines(edit.after);
  let start = 0;
  while (start < before.length && before[start] === after[start]) start++;
  if (start === before.length && start === after.length) return "";
  let end = 0;
  while (
    end < before.length - start &&
    end < after.length - start &&
    before[before.length - end - 1] === after[after.length - end - 1]
  )
    end++;
  const first = Math.max(0, start - 3);
  const oldEnd = before.length - end;
  const newEnd = after.length - end;
  const context = Math.min(end, 3);
  const oldCount = oldEnd + context - first;
  const newCount = newEnd + context - first;
  const render = (items: ReadonlyArray<string>, sign: string) =>
    items
      .map((line) =>
        line.endsWith("\n") ? sign + line : `${sign}${line}\n\\ No newline at end of file\n`,
      )
      .join("");
  return (
    `--- ${edit.before === null ? "/dev/null" : "a/" + edit.path}\n` +
    `+++ ${edit.after === null ? "/dev/null" : "b/" + edit.path}\n` +
    `@@ -${oldCount === 0 ? first : first + 1},${oldCount} +${newCount === 0 ? first : first + 1},${newCount} @@\n` +
    render(before.slice(first, start), " ") +
    render(before.slice(start, oldEnd), "-") +
    render(after.slice(start, newEnd), "+") +
    render(before.slice(oldEnd, oldEnd + context), " ")
  );
}

export const make = (stateDir: string, writer: LinkFolderReaderShape) =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const platform = yield* HostProcess.Platform;
    const orchestrator = Option.getOrUndefined(
      yield* Effect.serviceOption(Orchestrator.OrchestratorV2),
    );
    const root = NodePath.join(stateDir, "link-journal");
    const mutex = Semaphore.makeUnsafe(1);
    const links = new Map<
      string,
      { readonly lock: Semaphore.Semaphore; count: number; busy: boolean }
    >();
    const bursts = new Map<string, Burst>();
    const bytesByLink = new Map<string, number>();
    const unpublished = new Set<JournalFile>();
    let files: JournalFile[] | undefined;
    let totalBytes = 0;
    let nextExpiry = Infinity;
    let sequence = 0;

    const directory = async (linkId?: string, create = false) => {
      if (linkId !== undefined && !safeLinkId.test(linkId)) throw denied();
      const paths = linkId === undefined ? [root] : [root, NodePath.join(root, linkId)];
      for (const path of paths) {
        if (create) {
          try {
            await NodeFSP.mkdir(path, { mode: 0o700 });
            await syncDirectory(NodePath.dirname(path), platform);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          }
        }
        if (!(await NodeFSP.lstat(path)).isDirectory()) throw denied();
      }
      return paths.at(-1)!;
    };

    const changeStage = (file: JournalFile, stage: JournalStage) =>
      journalIo(async () => {
        const dir = await directory(file.linkId);
        const stats = await NodeFSP.lstat(file.file);
        if (
          !stats.isFile() ||
          stats.nlink !== 1 ||
          stats.dev !== file.dev ||
          stats.ino !== file.ino
        )
          throw denied();
        const path = file.file.replace(/\.[^.]+$/u, `.${stage}`);
        await NodeFSP.rename(file.file, path);
        file.file = path;
        file.stage = stage;
        await syncDirectory(dir, platform);
        if (stage === "published") unpublished.delete(file);
      });

    const readEntry = (file: JournalFile) =>
      journalIo(async () => {
        await directory(file.linkId);
        return readBounded(file.file, journalFileLimit, file);
      }).pipe(
        Effect.flatMap(decodeEntry),
        Effect.mapError(denied),
        Effect.filterOrFail(
          (entry) =>
            entry.linkId === file.linkId &&
            entry.groupId === file.groupId &&
            entry.editId === file.editId &&
            entry.at === file.at &&
            NodePath.isAbsolute(entry.folder),
          denied,
        ),
      );

    // Undo and journal pruning must not restore a peer's write budget.
    const activity = (linkId: string) => ({
      load: journalIo(async () => {
        try {
          const dir = await directory(linkId);
          return await readBounded(NodePath.join(dir, "usage.json"), activityFileLimit);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          return "[]";
        }
      }).pipe(Effect.flatMap(decodeActivity), Effect.mapError(denied)),
      save: (entries: ReadonlyArray<LinkWriteActivity>) =>
        journalIo(async () => {
          const dir = await directory(linkId, true);
          const text = JSON.stringify(entries);
          if (Buffer.byteLength(text) > activityFileLimit) throw denied();
          await saveAtomic(NodePath.join(dir, "usage.json"), text, platform);
        }),
    });

    const inLink = <A, E>(linkId: string, body: Effect.Effect<A, E>) =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          const link = links.get(linkId) ?? {
            lock: Semaphore.makeUnsafe(1),
            count: 0,
            busy: false,
          };
          link.count++;
          links.set(linkId, link);
          return link;
        }),
        (link) =>
          link.lock.withPermits(1)(
            Effect.sync(() => {
              link.busy = true;
            }).pipe(
              Effect.andThen(body),
              Effect.ensuring(
                Effect.sync(() => {
                  link.busy = false;
                }),
              ),
            ),
          ),
        (link) =>
          Effect.sync(() => {
            if (--link.count === 0) links.delete(linkId);
          }),
      );

    const remember = (file: JournalFile) => {
      files!.push(file);
      if (file.stage !== "published") unpublished.add(file);
      totalBytes += file.bytes;
      bytesByLink.set(file.linkId, (bytesByLink.get(file.linkId) ?? 0) + file.bytes);
      nextExpiry = Math.min(nextExpiry, file.at + LINK_LIMITS.journalMaxAgeMs);
    };

    const remove = (file: JournalFile) =>
      journalIo(() => NodeFSP.unlink(file.file)).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            const index = files!.indexOf(file);
            if (index === -1) return;
            files!.splice(index, 1);
            unpublished.delete(file);
            totalBytes -= file.bytes;
            const remaining = (bytesByLink.get(file.linkId) ?? 0) - file.bytes;
            if (remaining === 0) bytesByLink.delete(file.linkId);
            else bytesByLink.set(file.linkId, remaining);
          }),
        ),
      );

    const list = journalIo(async (): Promise<JournalFile[]> => {
      const dirs = await directory()
        .then((path) => NodeFSP.readdir(path, { withFileTypes: true }))
        .catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return [];
          throw error;
        });
      const result: JournalFile[] = [];
      for (const dir of dirs) {
        if (!dir.isDirectory() || !safeLinkId.test(dir.name)) continue;
        const path = await directory(dir.name);
        for (const entry of await NodeFSP.readdir(path, { withFileTypes: true })) {
          const match = journalName.exec(entry.name);
          if (!entry.isFile() || !match) {
            if (
              entry.isFile() &&
              /\.(?:pending|committed|published|json)(?:\.[a-f0-9-]{36})?\.tmp$/u.test(entry.name)
            ) {
              await NodeFSP.unlink(NodePath.join(path, entry.name));
            }
            continue;
          }
          const file = NodePath.join(path, entry.name);
          const stats = await NodeFSP.lstat(file);
          if (!stats.isFile() || stats.nlink !== 1) continue;
          result.push({
            file,
            stage: match[5] === "json" ? "committed" : (match[5] as JournalStage),
            linkId: dir.name,
            groupId: match[3]!,
            editId: match[4]!,
            at: Number(match[1]),
            bytes: stats.size,
            dev: stats.dev,
            ino: stats.ino,
          });
          sequence = Math.max(sequence, Number(match[2]));
        }
      }
      return result.sort((a, b) => a.at - b.at || a.file.localeCompare(b.file));
    });

    const prune = (linkId?: string) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const boot = files === undefined;
        if (files === undefined) {
          const found = yield* list;
          files = [];
          for (const file of found) remember(file);
        }
        for (const [key, burst] of bursts) if (now - burst.start >= burstMs) bursts.delete(key);
        if (!boot && now < nextExpiry) return files;
        const ordered = [...files].sort((a, b) => a.at - b.at || a.file.localeCompare(b.file));
        const groups = new Map<string, JournalFile[]>();
        for (const file of ordered) {
          const key = `${file.linkId}/${file.groupId}`;
          const group = groups.get(key);
          if (group === undefined) groups.set(key, [file]);
          else group.push(file);
        }
        const removed = new Set<JournalFile>();
        for (const file of ordered) {
          if (removed.has(file)) continue;
          if (file.linkId !== linkId && links.get(file.linkId)?.busy === true) continue;
          // Only age removes history: a full journal refuses new writes instead (`reserve`).
          if (now - file.at < LINK_LIMITS.journalMaxAgeMs) continue;
          // A row must never offer undo for a partially pruned group.
          for (const groupFile of groups.get(`${file.linkId}/${file.groupId}`) ?? []) {
            yield* remove(groupFile);
            removed.add(groupFile);
          }
          if (bursts.get(file.linkId)?.groupId === file.groupId) bursts.delete(file.linkId);
        }
        nextExpiry = ordered.find((file) => !removed.has(file))?.at ?? Infinity;
        nextExpiry += LINK_LIMITS.journalMaxAgeMs;
        return files;
      });

    // Undo history younger than its maximum age is never dropped to make room for more writes.
    const reserve = (linkId: string, bytes: number) =>
      mutex
        .withPermits(1)(prune(linkId))
        .pipe(
          Effect.filterOrFail(
            () =>
              (bytesByLink.get(linkId) ?? 0) + bytes <= LINK_LIMITS.journalBytesPerLink &&
              totalBytes + bytes <= LINK_LIMITS.journalBytesTotal,
            () => new LinkFolderError({ code: "rate_limited" }),
          ),
        );

    const publish = (entry: Entry, edit?: LinkFolderEdit) =>
      Effect.gen(function* () {
        const old = bursts.get(entry.linkId);
        const id = TurnItemId.make(`link:edit:${entry.groupId}`);
        const projected =
          old?.groupId !== entry.groupId && edit === undefined && orchestrator !== undefined
            ? yield* orchestrator
                .getTurnItem({ threadId: entry.threadId, itemId: id })
                .pipe(Effect.mapError(denied))
            : null;
        const current =
          old?.groupId === entry.groupId
            ? old
            : projected?.type === "file_change" && projected.linkedEdit?.editId === entry.groupId
              ? {
                  start:
                    projected.startedAt === null
                      ? entry.at
                      : DateTime.toEpochMillis(projected.startedAt),
                  changes: projected.changes ?? [],
                  diff: projected.diffStr,
                }
              : undefined;
        const operation =
          entry.beforeBase64 === null ? "create" : entry.afterVersion === null ? "delete" : "edit";
        const path = TrimmedNonEmptyString.make(entry.path);
        const changes = [
          ...(current?.changes ?? []),
          { operation: TrimmedNonEmptyString.make(operation), path },
        ];
        const diff =
          edit === undefined || (current !== undefined && current.diff === undefined)
            ? undefined
            : (current?.diff ?? "") + patch(edit);
        const clippedDiff =
          diff !== undefined && Buffer.byteLength(diff) <= diffLimit ? diff : undefined;
        const at = DateTime.makeUnsafe(entry.at);
        let applied = false;
        yield* sink.changeRemoteLink({
          key: `linked-edit:${entry.editId}`,
          threadId: entry.threadId,
          change: (thread) => {
            if (thread.deletedAt !== null) return Effect.succeed(undefined);
            applied = true;
            const pending = thread.linkedEditNote;
            const paths = [...new Set([...(pending?.paths ?? []), entry.path])];
            return Effect.succeed({
              thread: {
                ...thread,
                linkedEditNote: {
                  editId: entry.editId,
                  peer: pending !== undefined && pending.peer !== entry.peer ? "" : entry.peer,
                  paths: paths.slice(0, 8),
                  ...(paths.length > 8 || pending?.more ? { more: true } : {}),
                },
              },
              items: [
                {
                  id: EventId.make(`linked-edit:${entry.editId}`),
                  threadId: thread.id,
                  type: "turn-item.updated",
                  occurredAt: at,
                  payload: {
                    id,
                    threadId: thread.id,
                    type: "file_change",
                    runId: null,
                    nodeId: null,
                    providerThreadId: null,
                    providerTurnId: null,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: 0,
                    status: "completed",
                    title: `Edited by linked chat “${entry.peer}”`,
                    startedAt: DateTime.makeUnsafe(current?.start ?? entry.at),
                    completedAt: at,
                    updatedAt: at,
                    fileName:
                      changes.length === 1
                        ? path
                        : TrimmedNonEmptyString.make(`${changes.length} files`),
                    changes,
                    linkedEdit: { linkId: entry.linkId, editId: entry.groupId, peer: entry.peer },
                    ...(clippedDiff === undefined
                      ? { diffOmitted: true }
                      : { diffStr: clippedDiff }),
                  },
                },
              ],
            });
          },
        });
        if (applied)
          bursts.set(entry.linkId, {
            groupId: entry.groupId,
            start: current?.start ?? entry.at,
            changes,
            diff: clippedDiff,
          });
      });

    const publishFile = (file: JournalFile, entry: Entry, edit?: LinkFolderEdit) =>
      publish(entry, edit).pipe(
        Effect.andThen(changeStage(file, "published")),
        Effect.retry({ times: 1 }),
        Effect.catch(() =>
          Effect.logWarning("Could not publish a linked edit. The journal will retry."),
        ),
      );

    const recoverLink = (linkId: string) =>
      Effect.gen(function* () {
        const pending = yield* mutex.withPermits(1)(
          prune(linkId).pipe(
            Effect.map(() =>
              [...unpublished]
                .filter((file) => file.linkId === linkId)
                .sort((a, b) => a.at - b.at || a.file.localeCompare(b.file)),
            ),
          ),
        );
        for (const file of pending) {
          yield* Effect.gen(function* () {
            const entry = yield* readEntry(file);
            const thread = yield* sink.readLinkThread(entry.threadId);
            const link = linkById(thread, entry.linkId);
            if (
              link !== undefined &&
              (link.workspace.ownerThreadId !== entry.threadId ||
                link.workspace.directory !== entry.folder)
            )
              return yield* denied();
            if (file.stage === "pending") {
              const actual = yield* writer.inspectVersion({ ...entry, tempId: entry.editId });
              // The write never reached the folder (or was replaced since): nothing to undo.
              if (actual !== entry.afterVersion) return yield* mutex.withPermits(1)(remove(file));
              yield* changeStage(file, "committed");
            }
            yield* publishFile(file, entry);
          }).pipe(
            Effect.catch(() =>
              Effect.logWarning("Could not recover a linked edit from the journal."),
            ),
          );
        }
      });

    const recover = Effect.gen(function* () {
      const linkIds = yield* mutex.withPermits(1)(
        prune().pipe(Effect.map(() => new Set([...unpublished].map((file) => file.linkId)))),
      );
      for (const linkId of linkIds) yield* inLink(linkId, recoverLink(linkId));
    }).pipe(
      Effect.catch(() => Effect.logWarning("Could not open the linked edit journal for recovery.")),
    );

    const write = (
      input: WriteGrant & {
        readonly linkId: CommandId;
        readonly args: LinkFileWriteArgs;
        readonly authorize: Effect.Effect<boolean>;
      },
    ) =>
      inLink(
        input.linkId,
        Effect.gen(function* () {
          if (!safeLinkId.test(input.linkId)) return yield* denied();
          if (!(yield* input.authorize)) return yield* new LinkFolderError({ code: "policy" });
          yield* recoverLink(input.linkId);
          const now = yield* Clock.currentTimeMillis;
          const editId = NodeCrypto.randomUUID();
          const groupId = bursts.get(input.linkId)?.groupId ?? editId;
          const dir = NodePath.join(root, input.linkId);
          const path = NodePath.join(
            dir,
            `${String(now).padStart(13, "0")}-${String(++sequence).padStart(8, "0")}-${groupId}-${editId}.pending`,
          );
          let file: JournalFile | undefined;
          let committed = false;
          const entryOf = (edit: LinkFolderEdit): Entry => ({
            editId,
            groupId,
            at: now,
            linkId: input.linkId,
            threadId: input.threadId,
            folder: input.folder,
            peer: linkPeerTitle(input.peer),
            path: edit.path,
            beforeBase64:
              edit.before === null ? null : Buffer.from(edit.before, "utf8").toString("base64"),
            ...(edit.beforeMode === undefined ? {} : { beforeMode: edit.beforeMode }),
            afterVersion: edit.version,
          });
          return yield* writer
            .write({
              ...input,
              tempId: editId,
              activity: activity(input.linkId),
              journalBytes: (edit) => Buffer.byteLength(encodeEntry(entryOf(edit))),
              beforeCommit: (edit) =>
                Effect.gen(function* () {
                  const text = encodeEntry(entryOf(edit));
                  yield* reserve(input.linkId, Buffer.byteLength(text));
                  return text;
                }).pipe(
                  Effect.flatMap((text) =>
                    journalIo(async () => {
                      await directory(input.linkId, true);
                      await saveAtomic(path, text, platform);
                      const stats = await NodeFSP.lstat(path);
                      file = {
                        file: path,
                        stage: "pending",
                        linkId: input.linkId,
                        groupId,
                        editId,
                        at: now,
                        bytes: stats.size,
                        dev: stats.dev,
                        ino: stats.ino,
                      };
                    }),
                  ),
                ),
              afterCommit: (edit) =>
                Effect.gen(function* () {
                  committed = true;
                  const indexed = file!;
                  yield* changeStage(indexed, "committed").pipe(
                    Effect.andThen(publishFile(indexed, entryOf(edit), edit)),
                    Effect.catch(() =>
                      Effect.logWarning(
                        "Could not mark a linked edit committed. The journal will retry.",
                      ),
                    ),
                  );
                  yield* mutex.withPermits(1)(
                    Effect.sync(() => remember(indexed)).pipe(
                      Effect.andThen(prune(input.linkId)),
                      Effect.catch(() =>
                        Effect.logWarning("Could not prune the linked edit journal."),
                      ),
                    ),
                  );
                }),
            })
            .pipe(
              Effect.ensuring(
                Effect.suspend(() => {
                  return !committed
                    ? journalIo(async () => {
                        await NodeFSP.rm(path, { force: true });
                        await syncDirectory(dir, platform);
                      }).pipe(Effect.ignore)
                    : Effect.void;
                }),
              ),
            );
        }),
      );

    const edits = (
      input: ThreadLinkEditsCommand,
    ): Effect.Effect<ThreadLinkEditsResult, ThreadLinkError> =>
      inLink(
        input.linkId,
        Effect.gen(function* () {
          yield* recoverLink(input.linkId);
          const selected = yield* mutex.withPermits(1)(
            prune(input.linkId).pipe(
              Effect.map((indexed) =>
                indexed
                  .filter(
                    (file) =>
                      file.linkId === input.linkId &&
                      (input.action === "undo-all" || file.groupId === input.editId),
                  )
                  .sort((a, b) => b.at - a.at || b.file.localeCompare(a.file)),
              ),
            ),
          );
          const owned: Array<{ entry: Entry; file: JournalFile }> = [];
          const thread = yield* sink.readLinkThread(input.threadId);
          const link = linkById(thread, input.linkId);
          for (const file of selected) {
            // A write still without its row is never undone unseen.
            if (file.stage !== "published") continue;
            const entry = yield* readEntry(file);
            if (entry.threadId !== input.threadId) continue;
            if (
              link !== undefined &&
              (link.workspace.ownerThreadId !== input.threadId ||
                link.workspace.directory !== entry.folder)
            )
              return yield* denied();
            owned.push({ entry, file });
          }
          if (input.action === "status" || owned.length === 0)
            return { available: owned.length > 0 };
          const first = owned[0]!.entry;
          if (owned.some(({ entry }) => entry.folder !== first.folder)) return yield* denied();
          if (thread === undefined || thread.deletedAt !== null) return yield* denied();
          const conflicts = yield* writer.restore({
            folder: first.folder,
            edits: owned.map(({ entry }) => ({
              path: entry.path,
              before:
                entry.beforeBase64 === null
                  ? null
                  : Buffer.from(entry.beforeBase64, "base64").toString("utf8"),
              beforeMode: entry.beforeMode,
              afterVersion: entry.afterVersion,
            })),
            afterCommit: (index) =>
              mutex.withPermits(1)(remove(owned[index]!.file).pipe(Effect.ignore)),
          });
          if (conflicts.length > 0) return { available: true, conflicts };
          bursts.delete(input.linkId);
          yield* sink
            .changeRemoteLink({
              key: `undo-link:${NodeCrypto.randomUUID()}`,
              threadId: input.threadId,
              change: (stored) =>
                Effect.succeed({
                  thread: stored,
                  notices: [
                    `Undid ${owned.length === 1 ? "an edit" : `${owned.length} edits`} from linked chat “${first.peer}”.`,
                  ],
                }),
            })
            .pipe(Effect.ignore);
          return { available: false, undone: owned.length };
        }),
      ).pipe(
        Effect.mapError(() => new ThreadLinkError({ message: "Could not undo the linked edit." })),
      );

    yield* recover;
    yield* Effect.sleep("1 hour").pipe(Effect.andThen(recover), Effect.forever, Effect.forkScoped);
    return { write, edits };
  });

export type LinkEditJournal = Effect.Success<ReturnType<typeof make>>;
