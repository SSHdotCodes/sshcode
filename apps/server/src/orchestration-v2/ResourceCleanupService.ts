import { ThreadId, type OrchestrationV2AppThread } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import {
  isThreadPictureAssetId,
  parseThreadSegmentFromAttachmentId,
  resolveAttachmentOriginalPathById,
  resolveAttachmentPathById,
  toSafeThreadAttachmentSegment,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as TerminalManager from "../terminal/Manager.ts";

export class ResourceCleanupError extends Schema.TaggedError<ResourceCleanupError>()(
  "ResourceCleanupError",
  {
    operation: Schema.Literals(["terminal", "preview", "attachment"]),
    threadId: Schema.optional(Schema.String),
    attachmentId: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {}

export class ResourceCleanupService extends Context.Reference<{
  readonly trackThread: (thread: AttachmentThread) => void;
  readonly cleanupTerminals: (threadId: string) => Effect.Effect<void, ResourceCleanupError>;
  /** Closes every preview session of the thread; server browser tabs end with them. */
  readonly cleanupPreviews: (threadId: string) => Effect.Effect<void, ResourceCleanupError>;
  readonly cleanupAttachments: (
    attachmentIds: ReadonlyArray<string>,
  ) => Effect.Effect<void, ResourceCleanupError>;
}>("t3/orchestration-v2/ResourceCleanupService", {
  defaultValue: () => ({
    trackThread: () => {},
    cleanupTerminals: () => Effect.void,
    cleanupPreviews: () => Effect.void,
    cleanupAttachments: () => Effect.void,
  }),
}) {}

type AttachmentThread = Pick<
  OrchestrationV2AppThread,
  "id" | "deletedAt" | "movedFrom" | "movedTo" | "forkedFrom"
>;

const encodeIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

export const layer = Layer.effect(
  ResourceCleanupService,
  Effect.gen(function* () {
    const terminals = yield* TerminalManager.TerminalManager;
    const previews = yield* PreviewManager.PreviewManager;
    const fileSystem = yield* FileSystem.FileSystem;
    const config = yield* ServerConfig.ServerConfig;
    const sql = yield* SqlClient.SqlClient;
    const moved = new Set<string>();
    const deletedMoved = new Set<string>();
    const alive = new Set<string>();
    const owners = new Map<string, Set<string>>();
    const forks = new Map<string, Set<string>>();
    const remember = (index: Map<string, Set<string>>, key: string, id: string) => {
      let ids = index.get(key);
      if (ids === undefined) index.set(key, (ids = new Set()));
      ids.add(id);
    };
    const track = (id: string, deleted: boolean, hasMoved: boolean, parent: string | null) => {
      const segment = toSafeThreadAttachmentSegment(id);
      if (segment !== null) remember(owners, segment, id);
      if (parent !== null) remember(forks, parent, id);
      if (deleted) alive.delete(id);
      else alive.add(id);
      if (hasMoved && !deleted) moved.add(id);
      else moved.delete(id);
      if (hasMoved && deleted) deletedMoved.add(id);
      else deletedMoved.delete(id);
    };
    // Every chat ever made, read when the first files are cleaned up: at the start it would hold
    // up everything. A chat written before that is newer than its row.
    let listed = false;
    const written = new Set<string>();
    const listLock = yield* Semaphore.make(1);
    const listChats = listLock.withPermits(1)(
      Effect.suspend(() =>
        listed
          ? Effect.void
          : sql<{
              readonly thread_id: string;
              readonly deleted_at: string | null;
              readonly moved: number;
              readonly parent: string | null;
            }>`
              SELECT thread_id, deleted_at,
                     (json_type(payload_json, '$.movedFrom') IS NOT NULL
                       OR json_type(payload_json, '$.movedTo') IS NOT NULL) AS moved,
                     CASE WHEN json_extract(payload_json, '$.forkedFrom.type') = 'run'
                       THEN json_extract(payload_json, '$.forkedFrom.threadId') END AS parent
              FROM orchestration_v2_projection_threads
            `.pipe(
              NodeSqliteClient.backgroundRead,
              Effect.map((rows) => {
                for (const row of rows)
                  if (!written.has(row.thread_id))
                    track(row.thread_id, row.deleted_at !== null, row.moved === 1, row.parent);
                listed = true;
                written.clear();
              }),
              Effect.mapError(
                (cause) => new ResourceCleanupError({ operation: "attachment", cause }),
              ),
            ),
      ),
    );

    const hasLiveFork = (id: string) => {
      const descendants = [...(forks.get(id) ?? [])];
      const seen = new Set([id]);
      while (descendants.length > 0) {
        const child = descendants.pop()!;
        if (seen.has(child)) continue;
        if (alive.has(child)) return true;
        seen.add(child);
        for (const fork of forks.get(child) ?? []) descendants.push(fork);
      }
      return false;
    };
    return {
      trackThread: (thread: AttachmentThread) => {
        if (!listed) written.add(thread.id);
        track(
          thread.id,
          thread.deletedAt !== null,
          thread.movedFrom !== undefined || thread.movedTo !== undefined,
          thread.forkedFrom?.type === "run" ? thread.forkedFrom.threadId : null,
        );
      },
      cleanupTerminals: (threadId: string) =>
        terminals
          .close({ threadId, deleteHistory: true })
          .pipe(
            Effect.mapError(
              (cause) => new ResourceCleanupError({ operation: "terminal", threadId, cause }),
            ),
          ),
      cleanupPreviews: (threadId: string) =>
        previews
          .close({ threadId: ThreadId.make(threadId) })
          .pipe(
            Effect.mapError(
              (cause) => new ResourceCleanupError({ operation: "preview", threadId, cause }),
            ),
          ),
      cleanupAttachments: Effect.fnUntraced(function* (attachmentIds: ReadonlyArray<string>) {
        if (attachmentIds.length === 0) return;
        yield* listChats;
        // Attachment ids encode their owner. Only those owners and moved copies
        // can hold a local message row for a shared file. Forks read the owner's rows.
        const candidates = new Set(moved);
        for (const id of deletedMoved) {
          if (hasLiveFork(id)) candidates.add(id);
        }
        const retained = new Set<string>();
        for (const attachmentId of attachmentIds) {
          const segment = parseThreadSegmentFromAttachmentId(attachmentId);
          if (segment === null) continue;
          for (const owner of owners.get(segment) ?? []) {
            // Also published pages and pictures on question cards, which no message row names.
            if (hasLiveFork(owner)) retained.add(attachmentId);
            else if (alive.has(owner)) candidates.add(owner);
          }
        }
        // Older subagents share their lead's picture. The file goes with the last chat showing it.
        for (const pictureId of attachmentIds.filter(isThreadPictureAssetId)) {
          const shown = yield* sql<{ readonly found: number }>`
            SELECT EXISTS (
              SELECT 1 FROM orchestration_v2_projection_threads
              WHERE deleted_at IS NULL AND instr(payload_json, ${pictureId}) > 0
            ) AS found
          `.pipe(
            Effect.mapError(
              (cause) => new ResourceCleanupError({ operation: "attachment", cause }),
            ),
          );
          if (shown[0]?.found === 1) retained.add(pictureId);
        }
        const candidateIds = [...candidates];
        // Only the decoded array can rule out a reference. Read each message once on the
        // background reader, even when a deleted chat held hundreds of attachments.
        const wanted = encodeIds(attachmentIds);
        for (let start = 0; start < candidateIds.length; start += 100) {
          const shared = yield* sql<{ readonly id: string }>`
            SELECT DISTINCT json_extract(attachment.value, '$.id') AS id
            FROM orchestration_v2_projection_messages AS message
              INDEXED BY orchestration_v2_projection_messages_thread_created_idx
            CROSS JOIN json_each(message.payload_json, '$.attachments') AS attachment
            WHERE message.thread_id IN ${sql.in(candidateIds.slice(start, start + 100))}
              AND json_valid(message.payload_json)
              AND json_extract(attachment.value, '$.id') IN (SELECT value FROM json_each(${wanted}))
          `.pipe(
            NodeSqliteClient.backgroundRead,
            Effect.mapError(
              (cause) => new ResourceCleanupError({ operation: "attachment", cause }),
            ),
          );
          for (const row of shared) retained.add(row.id);
        }
        yield* Effect.forEach(
          attachmentIds.filter((attachmentId) => !retained.has(attachmentId)),
          (attachmentId) =>
            Effect.forEach(
              [
                resolveAttachmentPathById({ attachmentsDir: config.attachmentsDir, attachmentId }),
                resolveAttachmentOriginalPathById({
                  attachmentsDir: config.attachmentsDir,
                  attachmentId,
                }),
              ],
              (path) =>
                path === null
                  ? Effect.void
                  : fileSystem.remove(path, { force: true }).pipe(
                      Effect.mapError(
                        (cause) =>
                          new ResourceCleanupError({
                            operation: "attachment",
                            attachmentId,
                            cause,
                          }),
                      ),
                    ),
              { discard: true, concurrency: 1 },
            ),
          { discard: true, concurrency: 4 },
        );
      }),
    };
  }),
);
