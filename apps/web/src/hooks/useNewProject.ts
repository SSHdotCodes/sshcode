import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  getNewProjectRepository,
  type NewProjectPublishTarget,
} from "@t3tools/client-runtime/operations/projects";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { isUnconfirmed } from "@t3tools/client-runtime/state/send-once";
import type { EnvironmentId } from "@t3tools/contracts";
import { useCallback } from "react";

import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { waitForProject } from "~/state/entities";
import { projectEnvironment } from "~/state/projects";
import { sourceControlEnvironment } from "~/state/sourceControl";
import { sendOnceWithinMinutes } from "~/state/sendOnce";
import { useAtomCommand } from "~/state/use-atom-command";
import { useNewThreadHandler } from "./useHandleNewThread";

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message.trim().length > 0
    ? error.message
    : "An error occurred.";
}

/**
 * Starts a project from just a name. The server makes a folder under its
 * `newProjectsRoot` with a README, an icon, and a first commit; this then
 * opens a new thread draft in it. With `publishTo`, it also publishes the
 * repository as private on that host, without holding up the draft.
 *
 * Resolves to whether the project was created.
 */
export function useNewProject() {
  const createNew = useAtomCommand(projectEnvironment.createNew, { reportFailure: false });
  const publishRepository = useAtomCommand(sourceControlEnvironment.publishRepository, {
    reportFailure: false,
  });
  const handleNewThread = useNewThreadHandler();

  const publishNewRepository = useCallback(
    async (input: {
      readonly environmentId: EnvironmentId;
      readonly workspaceRoot: string;
      readonly target: NewProjectPublishTarget;
    }) => {
      const { label } = input.target.definition;
      const result = await publishRepository({
        environmentId: input.environmentId,
        input: {
          cwd: input.workspaceRoot,
          provider: input.target.definition.kind,
          repository: getNewProjectRepository(input.target, input.workspaceRoot),
          visibility: "private",
        },
      });
      if (result._tag === "Failure") {
        toastManager.add(
          stackedThreadToast(
            isUnconfirmed(result)
              ? {
                  type: "warning",
                  title: `Could not confirm publication on ${label}`,
                  description: `Check ${label} before trying again.`,
                }
              : {
                  type: "error",
                  title: `Could not publish to ${label}`,
                  description: errorMessage(squashAtomCommandFailure(result)),
                  data: { whenNamesHidden: { description: "Error details hidden." } },
                },
          ),
        );
        return;
      }
      const pushed = result.value.status === "pushed";
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: pushed ? `Published to ${label}` : `Repository created on ${label}`,
          description: pushed
            ? result.value.repository.nameWithOwner
            : "Make a commit and push it to share your code.",
          ...(pushed ? { data: { whenNamesHidden: { description: "" } } } : {}),
        }),
      );
    },
    [publishRepository],
  );

  return useCallback(
    async (input: {
      readonly environmentId: EnvironmentId;
      readonly name: string;
      readonly publishTo: NewProjectPublishTarget | null;
    }): Promise<boolean> => {
      const { environmentId, name } = input;
      const result = await sendOnceWithinMinutes(
        ["new project", environmentId, name],
        (clientRequestId) => createNew({ environmentId, input: { name, clientRequestId } }),
      );
      if (result._tag === "Failure") {
        toastManager.add(
          stackedThreadToast(
            isUnconfirmed(result)
              ? {
                  type: "warning",
                  title: "Could not confirm project creation",
                  description: "Check the sidebar before trying again.",
                }
              : {
                  type: "error",
                  title: "Could not create the project",
                  description: errorMessage(squashAtomCommandFailure(result)),
                  data: { whenNamesHidden: { description: "Error details hidden." } },
                },
          ),
        );
        return false;
      }

      const { projectId, workspaceRoot, commitError } = result.value;
      // The folder sits in SSHCode's data directory, so always say where.
      toastManager.add(
        stackedThreadToast(
          commitError === undefined
            ? { type: "success", title: `Created ${input.name}`, description: workspaceRoot }
            : {
                type: "warning",
                title: `Created ${input.name} without a first commit`,
                description: `${commitError} The project is in ${workspaceRoot}.`,
              },
        ),
      );
      if (input.publishTo) {
        void publishNewRepository({
          environmentId: input.environmentId,
          workspaceRoot,
          target: input.publishTo,
        });
      }

      const projectRef = scopeProjectRef(input.environmentId, projectId);
      // Drafts key off the project's stored path, so wait for the create event
      // to reach the store before opening one.
      const project = await waitForProject(projectRef).catch((error: unknown) => {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Could not open project",
            description: `${errorMessage(error)} It will appear in the sidebar once this client catches up.`,
          }),
        );
        return null;
      });
      if (project === null) return true;
      await handleNewThread(projectRef).catch((error: unknown) => {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Could not open project",
            description: errorMessage(error),
          }),
        );
      });
      return true;
    },
    [createNew, handleNewThread, publishNewRepository],
  );
}
