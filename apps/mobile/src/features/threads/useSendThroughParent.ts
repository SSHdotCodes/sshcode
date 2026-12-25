import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { providerSubagentRelayText } from "@t3tools/client-runtime/state/thread-execution";

import { sentMessageIds, useSendOnce } from "../../state/sendOnce";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { rememberRelayedSubagentMessage } from "./relayedSubagentMessages";

/**
 * The provider runs a native subagent, so its parent passes a message on, steering in when it's
 * working, as a typed message would. Sent again after a lost answer it is the same message; call
 * `edited` on every change of the text. `send` resolves false when the message didn't go.
 */
export function useSendThroughParent(
  subagent: Pick<
    EnvironmentThreadShell,
    "id" | "environmentId" | "title" | "lineage" | "runtimeMode" | "interactionMode"
  >,
) {
  const startParentTurn = useAtomCommand(threadEnvironment.startTurn, "send to the subagent");
  const { sendOnce, edited } = useSendOnce();
  const { id, title, runtimeMode, interactionMode } = subagent;
  const threadId = subagent.lineage.parentThreadId;
  const environmentId = subagent.lineage.parentEnvironmentId ?? subagent.environmentId;
  const send = async (text: string) => {
    if (threadId === null) return false;
    const result = await sendOnce([environmentId, threadId, id, text], (sent) => {
      const { commandId, messageId } = sentMessageIds(sent);
      return startParentTurn({
        environmentId,
        input: {
          commandId,
          threadId,
          message: {
            messageId,
            role: "user",
            text: providerSubagentRelayText(title, text),
            attachments: [],
          },
          runtimeMode,
          interactionMode,
          dispatchMode: "auto",
        },
      });
    });
    if (result._tag !== "Success") return false;
    rememberRelayedSubagentMessage(id, text);
    return true;
  };
  return { send, edited };
}
