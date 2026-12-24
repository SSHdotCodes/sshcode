// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Sqlite from "../persistence/Sqlite.ts";

import * as ServerConfig from "../config.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as ResourceCleanupService from "./ResourceCleanupService.ts";

const layerTest = ResourceCleanupService.layer.pipe(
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
      yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = '2026-01-02' WHERE thread_id = 'recovered'`;
      cleanup.trackThread({ ...moved, deletedAt: DateTime.makeUnsafe("2026-01-02T00:00:00Z") });
      yield* cleanup.cleanupAttachments([attachment]);
      expect(NodeFS.existsSync(file)).toBe(false);
    }).pipe(Effect.provide(layerTest)),
  );
});
