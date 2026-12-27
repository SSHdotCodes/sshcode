import { assert, it } from "@effect/vitest";
import { EventId, ProjectId, ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectStore from "./ProjectStore.ts";

it.layer(ProjectStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)))(
  "ProjectStoreV2",
  (it) => {
    it.effect("stores a model selection without options as JSON without an options key", () =>
      Effect.gen(function* () {
        const projects = yield* ProjectStore.ProjectStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const projectId = ProjectId.make("project-null-options");
        const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
        yield* projects.apply({
          sequence: 1,
          eventId: EventId.make("event-null-options"),
          aggregateKind: "project",
          aggregateId: projectId,
          occurredAt: "2026-03-24T00:00:00.000Z",
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "project.created",
          payload: {
            projectId,
            title: "Null options project",
            workspaceRoot: "/tmp/project-null-options",
            defaultModelSelection: modelSelection,
            scripts: [],
            createdAt: "2026-03-24T00:00:00.000Z",
            updatedAt: "2026-03-24T00:00:00.000Z",
          },
        });

        const rows = yield* sql<{ readonly defaultModelSelection: string | null }>`
          SELECT default_model_selection_json AS "defaultModelSelection"
          FROM projection_projects
          WHERE project_id = ${projectId}
        `;
        assert.strictEqual(rows[0]?.defaultModelSelection, JSON.stringify(modelSelection));
        assert.deepStrictEqual(
          Option.getOrNull(yield* projects.get(projectId))?.defaultModelSelection,
          modelSelection,
        );
      }),
    );

    it.effect("lists every project after going back from a version with a newer script icon", () =>
      Effect.gen(function* () {
        const projects = yield* ProjectStore.ProjectStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const known = (yield* projects.list()).map(({ projectId }) => projectId);
        const script = { id: "dev", name: "Dev", command: "run", runOnWorktreeCreate: false };
        const scripts = JSON.stringify([{ ...script, icon: "of-2027" }]);
        yield* sql`UPDATE projection_projects SET scripts_json = ${scripts}`;
        const listed = yield* projects.list();
        assert.deepStrictEqual(
          listed.map(({ projectId }) => projectId),
          known,
        );
        assert.deepStrictEqual(listed[0]?.scripts, [{ ...script, icon: "play" }]);
      }),
    );

    it.effect("returns soft-deleted project shells only when includeDeleted is true", () =>
      Effect.gen(function* () {
        const projects = yield* ProjectStore.ProjectStoreV2;
        const projectId = ProjectId.make("project-deleted-shell");
        yield* projects.apply({
          sequence: 2,
          eventId: EventId.make("event-deleted-shell-create"),
          aggregateKind: "project",
          aggregateId: projectId,
          occurredAt: "2026-03-24T00:01:00.000Z",
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "project.created",
          payload: {
            projectId,
            title: "Deleted archived project",
            workspaceRoot: "/tmp/project-deleted-shell",
            defaultModelSelection: null,
            scripts: [],
            createdAt: "2026-03-24T00:01:00.000Z",
            updatedAt: "2026-03-24T00:01:00.000Z",
          },
        });
        yield* projects.apply({
          sequence: 3,
          eventId: EventId.make("event-deleted-shell-delete"),
          aggregateKind: "project",
          aggregateId: projectId,
          occurredAt: "2026-03-24T00:02:00.000Z",
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "project.deleted",
          payload: {
            projectId,
            deletedAt: "2026-03-24T00:02:00.000Z",
          },
        });

        const activeOnly = yield* projects.listShells({ projectIds: [projectId] });
        assert.deepStrictEqual(activeOnly, []);

        const withDeleted = yield* projects.listShells({
          projectIds: [projectId],
          includeDeleted: true,
        });
        assert.strictEqual(withDeleted.length, 1);
        assert.strictEqual(withDeleted[0]?.id, projectId);
        assert.strictEqual(withDeleted[0]?.title, "Deleted archived project");
      }),
    );
  },
);
