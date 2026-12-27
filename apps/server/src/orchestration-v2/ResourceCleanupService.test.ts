// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Sqlite from "../persistence/Sqlite.ts";

import { createAttachmentId } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as ResourceCleanupService from "./ResourceCleanupService.ts";

const layerDependencies = Layer.empty.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      Layer.succeed(TerminalManager.TerminalManager, {
        close: () => Effect.void,
      } as unknown as TerminalManager.TerminalManager["Service"]),
      Layer.succeed(PreviewManager.PreviewManager, {
        close: () => Effect.void,
      } as unknown as PreviewManager.PreviewManager["Service"]),
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-resource-cleanup-" }),
    ),
  ),
  Layer.provideMerge(Sqlite.layerMemory),
  Layer.provideMerge(NodeServices.layer),
);
const layerTest = ResourceCleanupService.layer.pipe(Layer.provideMerge(layerDependencies));

describe("ResourceCleanupService", () => {
  it.effect("removes an attachment's original sidecar during thread cleanup", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const cleanup = yield* ResourceCleanupService.ResourceCleanupService;
      const attachmentId = "thread-1-00000000-0000-4000-8000-000000000001";
      const sentPath = NodePath.join(config.attachmentsDir, `${attachmentId}.png`);
      const originalPath = NodePath.join(config.attachmentsDir, `${attachmentId}.original.png`);
      const otherPath = NodePath.join(
        config.attachmentsDir,
        "thread-2-00000000-0000-4000-8000-000000000002.png",
      );
      NodeFS.writeFileSync(sentPath, "sent");
      NodeFS.writeFileSync(originalPath, "original");
      NodeFS.writeFileSync(otherPath, "other");

      yield* cleanup.cleanupAttachments([attachmentId]);

      expect(NodeFS.existsSync(sentPath)).toBe(false);
      expect(NodeFS.existsSync(originalPath)).toBe(false);
      expect(NodeFS.existsSync(otherPath)).toBe(true);
    }).pipe(Effect.provide(layerTest)),
  );
  it.effect("keeps a chat picture until no chat shows it", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const config = yield* ServerConfig.ServerConfig;
      const cleanup = yield* ResourceCleanupService.ResourceCleanupService;
      const picture = `picture~${"a".repeat(64)}~00000000-0000-4000-8000-000000000001`;
      const file = NodePath.join(config.attachmentsDir, `${picture}.png`);
      NodeFS.writeFileSync(file, "fixture");
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
        VALUES ('lead', 'project', 'Fixture', 'codex', 'full-access', 'default', '2026-01-01', '2026-01-01',
          json_object('detectedPicture', json_object('assetId', ${picture})))
      `;
      // A subagent that carried its lead's picture moved to another folder.
      yield* cleanup.cleanupAttachments([picture]);
      expect(NodeFS.existsSync(file)).toBe(true);
      yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = '2026-01-02' WHERE thread_id = 'lead'`;
      yield* cleanup.cleanupAttachments([picture]);
      expect(NodeFS.existsSync(file)).toBe(false);
    }).pipe(Effect.provide(layerTest)),
  );
  it.effect("retains an attachment referenced by the other copy of a moved chat", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const config = yield* ServerConfig.ServerConfig;
      const cleanup = yield* ResourceCleanupService.ResourceCleanupService;
      const attachment = "move-00000000-0000-4000-8000-000000000001";
      const file = NodePath.join(config.attachmentsDir, `${attachment}.png`);
      NodeFS.writeFileSync(file, "fixture");
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
        VALUES ('recovered', 'project', 'Fixture', 'codex', 'full-access', 'default', '2026-01-01', '2026-01-01',
          json_object('movedFrom', json_object('threadId', 'original')))
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
        VALUES ('message', 'recovered', 'user', 0, '2026-01-01', '2026-01-01',
          json_object('attachments', json_array(json_object('id', ${attachment}))))
      `;
      const moved = {
        id: ThreadId.make("recovered"),
        deletedAt: null,
        forkedFrom: null,
        movedFrom: {
          environmentId: EnvironmentId.make("tower"),
          threadId: ThreadId.make("original"),
          label: "Tower",
        },
      };
      cleanup.trackThread(moved);
      yield* cleanup.cleanupAttachments([attachment]);
      expect(NodeFS.existsSync(file)).toBe(true);
      // A saved message with whitespace still names the very same file.
      yield* sql`UPDATE orchestration_v2_projection_messages
        SET payload_json = json_pretty(payload_json) WHERE thread_id = 'recovered'`;
      yield* cleanup.cleanupAttachments([attachment]);
      expect(NodeFS.existsSync(file)).toBe(true);
      yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = '2026-01-02' WHERE thread_id = 'recovered'`;
      cleanup.trackThread({ ...moved, deletedAt: DateTime.makeUnsafe("2026-01-02T00:00:00Z") });
      yield* cleanup.cleanupAttachments([attachment]);
      expect(NodeFS.existsSync(file)).toBe(false);
    }).pipe(Effect.provide(layerTest)),
  );
  it.effect("keeps every file of a deleted chat while a fork still shows its history", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const config = yield* ServerConfig.ServerConfig;
      const cleanup = yield* ResourceCleanupService.ResourceCleanupService;
      // A page the agent published. Its id is in a tool call, not in a message.
      const page = createAttachmentId("source", "html")!;
      const file = NodePath.join(config.attachmentsDir, `${page}.html`);
      NodeFS.writeFileSync(file, "page");
      const chat = (id: string, deletedAt: string | null) => sql`
        INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, deleted_at, payload_json)
        VALUES (${id}, 'project', 'Fixture', 'codex', 'full-access', 'default', '2026-01-01', '2026-01-01', ${deletedAt},
          ${
            id === "source"
              ? "{}"
              : '{"forkedFrom":{"type":"run","threadId":"source","runId":"run"}}'
          })
      `;
      yield* chat("source", "2026-01-02");
      yield* chat("fork", null);
      yield* cleanup.cleanupAttachments([page]);
      expect(NodeFS.existsSync(file)).toBe(true);
      cleanup.trackThread({
        id: ThreadId.make("fork"),
        deletedAt: DateTime.makeUnsafe("2026-01-03T00:00:00Z"),
        forkedFrom: { type: "run", threadId: ThreadId.make("source"), runId: RunId.make("run") },
      });
      yield* cleanup.cleanupAttachments([page]);
      expect(NodeFS.existsSync(file)).toBe(false);
    }).pipe(Effect.provide(layerTest)),
  );
  it.effect("reads the chats at the first clean-up, not at the start", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const config = yield* ServerConfig.ServerConfig;
      // With years of chats that read takes seconds.
      yield* sql`ALTER TABLE orchestration_v2_projection_threads RENAME TO not_yet`;
      const cleanup = Context.get(
        yield* Layer.build(ResourceCleanupService.layer),
        ResourceCleanupService.ResourceCleanupService,
      );
      yield* sql`ALTER TABLE not_yet RENAME TO orchestration_v2_projection_threads`;
      const files = ["kept", "written"].map((chat) => {
        const attachment = `${chat}-00000000-0000-4000-8000-000000000001`;
        const file = NodePath.join(config.attachmentsDir, `${attachment}.png`);
        NodeFS.writeFileSync(file, "fixture");
        return { chat, attachment, file };
      });
      for (const { chat, attachment } of files) {
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads
            (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
          VALUES (${chat}, 'project', 'Fixture', 'codex', 'full-access', 'default', '2026-01-01', '2026-01-01', '{}')
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_messages
            (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
          VALUES (${`message-${chat}`}, ${chat}, 'user', 0, '2026-01-01', '2026-01-01',
            json_object('attachments', json_array(json_object('id', ${attachment}))))
        `;
      }
      // What was written since the start counts, not the older row.
      cleanup.trackThread({
        id: ThreadId.make("written"),
        deletedAt: DateTime.makeUnsafe("2026-01-02T00:00:00Z"),
        forkedFrom: null,
      });
      yield* cleanup.cleanupAttachments(files.map(({ attachment }) => attachment));
      expect(files.map(({ file }) => NodeFS.existsSync(file))).toEqual([true, false]);
    }).pipe(Effect.scoped, Effect.provide(layerDependencies)),
  );
});
