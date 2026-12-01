// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { RunId, ThreadId } from "@t3tools/contracts";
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
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-resource-cleanup-h2-" }),
    ),
  ),
  Layer.provideMerge(Sqlite.layerMemory),
  Layer.provideMerge(NodeServices.layer),
);

describe("ResourceCleanupService H2", () => {
  it.effect(
    "H2: retains an attachment still referenced by an unmoved parent thread when a returned fork is deleted",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const config = yield* ServerConfig.ServerConfig;
        const cleanup = yield* ResourceCleanupService.ResourceCleanupService;
        const attachment = "parent-a-00000000-0000-4000-8000-000000000001";
        const file = NodePath.join(config.attachmentsDir, `${attachment}.png`);
        NodeFS.writeFileSync(file, "parent-image");

        // Unmoved parent thread A on Mac owns the attachment (neither movedFrom nor movedTo is set).
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads
            (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
          VALUES ('parent-a', 'project', 'Parent A', 'codex', 'full-access', 'default', '2026-01-01', '2026-01-01',
            json_object('id', 'parent-a'))
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_messages
            (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
          VALUES ('msg-a', 'parent-a', 'user', 0, '2026-01-01', '2026-01-01',
            json_object('attachments', json_array(json_object('id', ${attachment}))))
        `;
        const parent = { id: ThreadId.make("parent-a"), deletedAt: null, forkedFrom: null };
        cleanup.trackThread(parent);

        // Returned fork B2 was deleted (deleted_at set); cleanup runs for its attachments including inherited att-1.
        yield* cleanup.cleanupAttachments([attachment]);
        expect(NodeFS.existsSync(file)).toBe(true);

        // A fork that still displays the parent's history has no message rows of its own.
        const fork = {
          id: ThreadId.make("fork-b"),
          deletedAt: null,
          forkedFrom: {
            type: "run" as const,
            threadId: parent.id,
            runId: RunId.make("fork-point"),
          },
        };
        const deletedAt = DateTime.makeUnsafe("2026-01-02T00:00:00Z");
        cleanup.trackThread(fork);
        cleanup.trackThread({ ...parent, deletedAt });
        yield* cleanup.cleanupAttachments([attachment]);
        expect(NodeFS.existsSync(file)).toBe(true);

        cleanup.trackThread({ ...fork, deletedAt });
        yield* cleanup.cleanupAttachments([attachment]);
        expect(NodeFS.existsSync(file)).toBe(false);
      }).pipe(Effect.provide(layerTest)),
  );
});
