import {
  AuthSettingsWriteScope,
  REMEMBER_CHAT_RUNTIME_MODE,
  type EnvironmentId,
  type ProjectId,
  type RuntimeMode,
  type ThreadId,
} from "@t3tools/contracts";
import { useCallback } from "react";
import { toastCommandFailure } from "../state/commandFailureToast";
import { serverEnvironment } from "../state/server";
import { readEnvironmentScope } from "../state/session";
import { threadEnvironment } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";
import { useOrchestrationCommand } from "../state/use-orchestration-command";

export function usePickChatRuntimeMode() {
  const pickThreadRuntimeMode = useOrchestrationCommand(threadEnvironment.setRuntimeMode);
  const rememberChatRuntimeMode = useAtomCommand(serverEnvironment.updateSettings);
  return useCallback(
    async ({
      environmentId,
      projectId,
      threadId,
      mode,
    }: {
      environmentId: EnvironmentId;
      projectId: ProjectId | null;
      threadId: ThreadId | null;
      mode: RuntimeMode;
    }) => {
      if (threadId !== null) {
        const result = await pickThreadRuntimeMode({
          environmentId,
          input: { threadId, runtimeMode: mode },
        });
        if (result._tag !== "Success") {
          toastCommandFailure(result, "Could not change what the agent may do");
          return;
        }
      }
      if (
        REMEMBER_CHAT_RUNTIME_MODE &&
        readEnvironmentScope(environmentId, AuthSettingsWriteScope)
      ) {
        await rememberChatRuntimeMode({
          environmentId,
          input: {
            patch: { rememberChatRuntimeMode: { mode, ...(projectId ? { projectId } : {}) } },
          },
        });
      }
    },
    [pickThreadRuntimeMode, rememberChatRuntimeMode],
  );
}
