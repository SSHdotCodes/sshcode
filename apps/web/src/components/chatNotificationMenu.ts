import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import { readEnvironmentSupportsNotificationMute } from "../state/entities";
import { readEnvironmentScope } from "../state/session";
import type { SidebarThreadSummary } from "../types";
import { stackedThreadToast, toastManager } from "./ui/toast";

// Keep the targets the menu counted. A second device changing a mute while
// the menu is open must never turn "Mute" into a toggle.
export function chatNotificationMenu(
  threads: readonly SidebarThreadSummary[],
  update: (command: {
    environmentId: EnvironmentId;
    input: { threadId: ThreadId; notificationsMuted: boolean };
  }) => Promise<AtomCommandResult<unknown, unknown>>,
) {
  return [true, false].flatMap((mute) => {
    const targets = threads.filter(
      (thread) =>
        thread.lineage.relationshipToParent !== "subagent" &&
        (thread.notificationsMuted === true) !== mute &&
        readEnvironmentSupportsNotificationMute(thread.environmentId),
    );
    if (targets.length === 0) return [];
    const allowed = () =>
      targets.every((thread) =>
        readEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope),
      );
    const count = threads.length > 1 ? ` (${targets.length})` : "";
    const item = {
      id: mute ? "mute-notifications" : "unmute-notifications",
      label: `${mute ? "Mute" : "Unmute"} notifications${count}`,
      disabled: !allowed(),
    };
    const run = async () => {
      if (!allowed()) {
        toastManager.add({
          type: "error",
          title: "Chat action unavailable",
          description: "This connection cannot change one or more selected chats.",
        });
        return [];
      }
      const failed = new Set<string>();
      let firstError: unknown;
      for (const thread of targets) {
        const result = await update({
          environmentId: thread.environmentId,
          input: { threadId: thread.id, notificationsMuted: mute },
        });
        if (result._tag === "Success") continue;
        failed.add(scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)));
        if (firstError === undefined && !isAtomCommandInterrupted(result)) {
          firstError = squashAtomCommandFailure(result);
        }
      }
      if (firstError !== undefined) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title:
              targets.length === 1
                ? `Could not ${mute ? "mute" : "unmute"} notifications`
                : `Could not ${mute ? "mute" : "unmute"} ${failed.size} of ${targets.length} chats`,
            description: firstError instanceof Error ? firstError.message : "An error occurred.",
          }),
        );
      }
      return threads
        .map((thread) => scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)))
        .filter((key) => !failed.has(key));
    };
    return [{ item, run }];
  });
}
