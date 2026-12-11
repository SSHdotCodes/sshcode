import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { presentSessionBoxCached } from "@t3tools/client-runtime/state/session-boxes";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { memo, useMemo } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { useThreadShell } from "../../state/entities";
import { useThreadAppearance } from "../../state/threadAppearance";
import { auraLookProps, RowAura, rowAuraBase } from "./RowAura";

/**
 * The open chat's aura, faint, across the right of its header bar: the same effect, color
 * and light as its row in the chat list.
 */
export const ChatHeaderAura = memo(function ChatHeaderAura({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const ref = useMemo(() => scopeThreadRef(environmentId, threadId), [environmentId, threadId]);
  const shell = useThreadShell(ref);
  const look = auraLookProps(useThreadAppearance(environmentId, threadId));
  const base = useMemo(() => {
    if (shell === null) return undefined;
    const now = Math.floor(Date.now() / 60_000) * 60_000;
    return rowAuraBase(
      shell,
      presentSessionBoxCached(shell, { now, unseen: false, compact: true }),
    );
  }, [shell]);
  const rowLook = useClientSettings((settings) => settings.chatRowLook);
  if (base === undefined || rowLook === "classic") return null;
  return (
    <span aria-hidden data-chat-header-aura="">
      <RowAura
        base={base}
        seed={threadId}
        effectSetting={look.effectSetting}
        color={look.color}
        showEmblem={false}
      />
    </span>
  );
});
