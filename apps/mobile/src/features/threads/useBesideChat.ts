import { useCallback, useState } from "react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { usePrivacyMode } from "../../state/use-privacy-mode";

// iPad's native primary column and the Duo's adaptive sidebar have different hosts.
// Keep the selection scoped to the visible list, including its computer and privacy filters.
export function useBesideChat(
  threads: readonly EnvironmentThreadShell[],
  mainKey: string | null,
  onSelect: (thread: EnvironmentThreadShell) => void,
) {
  const [key, setKey] = useState<string | null>(null);
  const privacy = usePrivacyMode();
  const select = useCallback(
    (chat: EnvironmentThreadShell) => setKey(scopedThreadKey(chat.environmentId, chat.id)),
    [],
  );
  const enabled = mainKey !== null && !privacy;
  const thread =
    enabled && key && key !== mainKey
      ? threads.find((t) => scopedThreadKey(t.environmentId, t.id) === key)
      : undefined;
  if (key !== null && !thread) setKey(null);

  return {
    openBeside: enabled ? select : undefined,
    beside:
      thread && mainKey
        ? {
            thread,
            mainKey,
            onClose: () => setKey(null),
            onOpen: () => {
              setKey(null);
              onSelect(thread);
            },
          }
        : null,
  };
}
