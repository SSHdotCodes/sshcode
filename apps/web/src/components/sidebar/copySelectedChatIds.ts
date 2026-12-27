import type { EnvironmentId } from "@t3tools/contracts";
import { writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import { privateNameNow } from "../../hooks/usePrivacyMode";
import type { SidebarThreadSummary } from "../../types";
import { stackedThreadToast, toastManager } from "../ui/toast";

/** Plain text works across computers, where a chat link would resolve on the wrong one. */
export async function copySelectedChatIds(
  threads: ReadonlyArray<Pick<SidebarThreadSummary, "environmentId" | "id" | "title">>,
  computers: ReadonlyArray<{ environmentId: EnvironmentId; label: string }>,
) {
  if (threads.length === 0) return;
  const labels = new Map(computers.map(({ environmentId, label }) => [environmentId, label]));
  const text = threads
    .map(({ environmentId, id, title }) => {
      const computer = privateNameNow(
        "Computer",
        environmentId,
        labels.get(environmentId) ?? "Computer",
      );
      const name = privateNameNow("Chat", id, title || "New chat");
      return `${name} (${computer})`.replace(/\s+/g, " ") + ` — ${id}`;
    })
    .join("\n");
  try {
    if (await writeTextToClipboard(text, "chat IDs")) {
      toastManager.add({ type: "success", title: `Chat IDs copied (${threads.length})` });
    }
  } catch (error) {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: "Could not copy chat IDs",
        description: error instanceof Error ? error.message : "An error occurred.",
      }),
    );
  }
}
