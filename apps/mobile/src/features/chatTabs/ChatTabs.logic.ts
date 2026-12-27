import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  connectionWorkStatus,
  type EnvironmentConnectionPhase,
} from "@t3tools/client-runtime/connection";
import { buildChatTabs } from "@t3tools/client-runtime/state/chat-tabs";
import { resolveChatStatus } from "@t3tools/client-runtime/state/chat-order";
import { turnWait } from "@t3tools/shared/chatControls";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ChatTab, EnvironmentId } from "@t3tools/contracts";

/** The mark in a tab follows Home. A turn that only waits has no working mark. */
export function homeTabStatus(thread: EnvironmentThreadShell) {
  const status = resolveChatStatus(thread);
  if (status === "approval" || status === "input") return "attention";
  return status === "working" && turnWait(thread.source) === null ? "working" : null;
}

export function buildHomeChatTabs(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  connectionPhases: ReadonlyMap<EnvironmentId, EnvironmentConnectionPhase>,
  catalog: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly tab: ChatTab }>,
) {
  return buildChatTabs(
    threads.filter(
      (thread) => thread.archivedAt === null && thread.lineage.relationshipToParent !== "subagent",
    ),
    {
      catalog,
      threadKey: (thread) => scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
      status: (thread) => {
        const status = homeTabStatus(thread);
        return status === "working" &&
          connectionWorkStatus(connectionPhases.get(thread.environmentId)) !== null
          ? null
          : status;
      },
    },
  );
}
