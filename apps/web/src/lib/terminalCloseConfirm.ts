import { closeTerminalWords } from "@t3tools/client-runtime/terminal-sessions";

import { readLocalApi } from "~/localApi";

let pendingConfirmations = 0;

/** Whether a terminal-close confirmation is currently waiting on the user. */
export function isTerminalCloseConfirmPending(): boolean {
  return pendingConfirmations > 0;
}

/**
 * Confirmation for terminals closed by hand: drawer buttons, panel buttons, the
 * `terminal.close` keybinding, and closing one or many tabs in the tab strip.
 * Auto-exit cleanup skips this path and closes directly.
 */
export async function confirmTerminalClose(
  labels: readonly [string, ...string[]],
): Promise<boolean> {
  const localApi = readLocalApi();
  if (!localApi) return true;
  pendingConfirmations += 1;
  try {
    const { title, effect } = closeTerminalWords(labels);
    return await localApi.dialogs.confirm(`${title}\n${effect}`, { variant: "destructive" });
  } catch {
    return false;
  } finally {
    pendingConfirmations -= 1;
  }
}
