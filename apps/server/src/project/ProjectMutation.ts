import { projectFolderFailureMessage, type ProjectMutation } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ProjectCommandInvariantError } from "../orchestration-v2/ProjectCommands.ts";
import { plainStorageFailure } from "../orchestration-v2/UserFacingErrors.ts";
import { type ServerRuntimeStartupError } from "../serverRuntimeStartup.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { type ProjectService, type ProjectServiceError } from "./ProjectService.ts";

type ProjectMutations = Pick<ProjectService["Service"], "create" | "delete" | "update">;

export const projectMutationOperation = Effect.fn("projectMutationOperation")(function* (
  projects: ProjectMutations,
  mutation: ProjectMutation,
) {
  switch (mutation.type) {
    case "project.create":
      return yield* projects.create({
        commandId: mutation.commandId,
        projectId: mutation.projectId,
        title: mutation.title,
        workspaceRoot: mutation.workspaceRoot,
        ...(mutation.createWorkspaceRootIfMissing === undefined
          ? {}
          : { createWorkspaceRootIfMissing: mutation.createWorkspaceRootIfMissing }),
        ...(mutation.defaultModelSelection === undefined
          ? {}
          : { defaultModelSelection: mutation.defaultModelSelection }),
        ...(mutation.scripts === undefined ? {} : { scripts: mutation.scripts }),
      });

    case "project.update":
      return yield* projects.update({
        commandId: mutation.commandId,
        projectId: mutation.projectId,
        ...(mutation.title === undefined ? {} : { title: mutation.title }),
        ...(mutation.workspaceRoot === undefined ? {} : { workspaceRoot: mutation.workspaceRoot }),
        ...(mutation.defaultModelSelection === undefined
          ? {}
          : { defaultModelSelection: mutation.defaultModelSelection }),
        ...(mutation.autoPull === undefined ? {} : { autoPull: mutation.autoPull }),
        ...(mutation.projectIcon === undefined ? {} : { projectIcon: mutation.projectIcon }),
        ...(mutation.faviconPath === undefined ? {} : { faviconPath: mutation.faviconPath }),
        ...(mutation.defaultThreadEnvMode === undefined
          ? {}
          : { defaultThreadEnvMode: mutation.defaultThreadEnvMode }),
        ...(mutation.scripts === undefined ? {} : { scripts: mutation.scripts }),
      });

    case "project.delete":
      return yield* projects.delete({
        commandId: mutation.commandId,
        projectId: mutation.projectId,
        ...(mutation.force === undefined ? {} : { force: mutation.force }),
      });
  }
});

const isInvariantError = Schema.is(ProjectCommandInvariantError);
const isFolderError = Schema.is(
  Schema.Union([
    WorkspacePaths.WorkspaceRootNotExistsError,
    WorkspacePaths.WorkspaceRootCreateFailedError,
    WorkspacePaths.WorkspaceRootStatFailedError,
    WorkspacePaths.WorkspaceRootNotDirectoryError,
  ]),
);
const FOLDER_FAILURE = {
  WorkspaceRootNotExistsError: "workspace_root_not_found",
  WorkspaceRootCreateFailedError: "workspace_root_create_failed",
  WorkspaceRootStatFailedError: "workspace_root_stat_failed",
  WorkspaceRootNotDirectoryError: "workspace_root_not_directory",
} as const;
const NOT_DONE: Record<ProjectMutation["type"], string> = {
  "project.create": "The project could not be added. Try again.",
  "project.update": "The change to this project was not saved. Try again.",
  "project.delete": "The project could not be removed. Try again.",
};

/** Why a project was not added, changed or removed, in words for the person who asked for it. */
export function projectMutationFailureMessage(
  type: ProjectMutation["type"],
  error: ProjectServiceError | ServerRuntimeStartupError,
): string {
  switch (error._tag) {
    case "ProjectNotFoundError":
      return "This project is gone. It may have been removed in another window.";
    case "ProjectConflictError":
      return `Another project already uses the folder ${error.workspaceRoot}. Open that one, or choose another folder.`;
    case "ProjectNotEmptyError":
      return "This project still has chats. Delete them first.";
    case "ProjectOperationError": {
      const { cause } = error;
      if (isFolderError(cause))
        return projectFolderFailureMessage(
          FOLDER_FAILURE[cause._tag],
          cause.normalizedWorkspaceRoot,
        );
      // Its detail says which part of the change was refused.
      if (isInvariantError(cause) && type === "project.update") return cause.detail;
      return plainStorageFailure(cause) ?? NOT_DONE[type];
    }
    case "ServerRuntimeStartupError":
      return plainStorageFailure(error) ?? NOT_DONE[type];
  }
}
