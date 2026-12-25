import { assert, it } from "@effect/vitest";
import { CommandId, ProjectId, type Project } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

import { ProjectCommandInvariantError } from "../orchestration-v2/ProjectCommands.ts";
import { WorkspaceRootNotExistsError } from "../workspace/WorkspacePaths.ts";
import { projectMutationFailureMessage, projectMutationOperation } from "./ProjectMutation.ts";
import {
  ProjectConflictError,
  ProjectNotEmptyError,
  ProjectNotFoundError,
  ProjectOperationError,
  type ProjectService,
} from "./ProjectService.ts";

const projectId = ProjectId.make("project:mutation-mapping");
const project = {
  id: projectId,
  title: "Mapping",
  workspaceRoot: "/work/mapping",
  repositoryIdentity: null,
  faviconPath: null,
  projectIcon: null,
  defaultModelSelection: null,
  defaultThreadEnvMode: null,
  autoPull: false,
  scripts: [],
  createdAt: "2026-09-05T00:00:00.000Z",
  updatedAt: "2026-09-05T00:00:00.000Z",
  deletedAt: null,
} satisfies Project;

it.effect("preserves every project mutation field", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make<ReadonlyArray<unknown>>([]);
    const projects: Pick<ProjectService["Service"], "create" | "delete" | "update"> = {
      create: (input) =>
        Ref.update(calls, (entries) => [...entries, input]).pipe(Effect.as(project)),
      update: (input) =>
        Ref.update(calls, (entries) => [...entries, input]).pipe(Effect.as(project)),
      delete: (input) =>
        Ref.update(calls, (entries) => [...entries, input]).pipe(Effect.as(project)),
    };

    yield* projectMutationOperation(projects, {
      type: "project.create",
      commandId: CommandId.make("command:create"),
      projectId,
      title: "Created",
      workspaceRoot: "/work/created",
      createWorkspaceRootIfMissing: true,
      defaultModelSelection: null,
      scripts: [],
    });
    yield* projectMutationOperation(projects, {
      type: "project.update",
      commandId: CommandId.make("command:update"),
      projectId,
      title: "Updated",
      workspaceRoot: "/work/updated",
      defaultModelSelection: null,
      autoPull: false,
      projectIcon: null,
      faviconPath: null,
      defaultThreadEnvMode: null,
      scripts: [],
    });
    yield* projectMutationOperation(projects, {
      type: "project.delete",
      commandId: CommandId.make("command:delete"),
      projectId,
      force: true,
    });

    assert.deepEqual(yield* Ref.get(calls), [
      {
        commandId: "command:create",
        projectId,
        title: "Created",
        workspaceRoot: "/work/created",
        createWorkspaceRootIfMissing: true,
        defaultModelSelection: null,
        scripts: [],
      },
      {
        commandId: "command:update",
        projectId,
        title: "Updated",
        workspaceRoot: "/work/updated",
        defaultModelSelection: null,
        autoPull: false,
        projectIcon: null,
        faviconPath: null,
        defaultThreadEnvMode: null,
        scripts: [],
      },
      { commandId: "command:delete", projectId, force: true },
    ]);
  }),
);

it("says why a project was not added, changed or removed, without ids or operation names", () => {
  const failed = (cause: unknown) =>
    new ProjectOperationError({ operation: "dispatch-project-command", projectId, cause });

  assert.equal(
    projectMutationFailureMessage(
      "project.create",
      new ProjectOperationError({
        operation: "normalize-workspace",
        workspaceRoot: "~/nope",
        cause: new WorkspaceRootNotExistsError({
          workspaceRoot: "~/nope",
          normalizedWorkspaceRoot: "/work/nope",
        }),
      }),
    ),
    "The folder /work/nope does not exist. Check the path, or whether the folder was moved.",
  );
  assert.equal(
    projectMutationFailureMessage(
      "project.update",
      new ProjectConflictError({
        projectId,
        workspaceRoot: "/work/taken",
        conflictingProjectId: ProjectId.make("project:other"),
      }),
    ),
    "Another project already uses the folder /work/taken. Open that one, or choose another folder.",
  );
  assert.equal(
    projectMutationFailureMessage("project.delete", new ProjectNotEmptyError({ projectId })),
    "This project still has chats. Delete them first.",
  );
  assert.equal(
    projectMutationFailureMessage("project.update", new ProjectNotFoundError({ projectId })),
    "This project is gone. It may have been removed in another window.",
  );
  assert.equal(
    projectMutationFailureMessage(
      "project.update",
      failed(
        new ProjectCommandInvariantError({
          commandType: "project.meta.update",
          detail: "A project's icon can hold at most two letters.",
        }),
      ),
    ),
    "A project's icon can hold at most two letters.",
  );
  assert.equal(
    projectMutationFailureMessage(
      "project.update",
      failed(Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" })),
    ),
    "The disk of this computer is full, so this was not saved. Free some space, then try again.",
  );
  assert.equal(
    projectMutationFailureMessage("project.delete", failed(new Error("SQL error in projects.put"))),
    "The project could not be removed. Try again.",
  );
});
