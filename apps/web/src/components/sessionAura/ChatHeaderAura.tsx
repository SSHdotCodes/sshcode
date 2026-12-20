import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { presentSessionBoxCached } from "@t3tools/client-runtime/state/session-boxes";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { memo, useMemo } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { useThreadShell } from "../../state/entities";
import { useThreadAppearance } from "../../state/threadAppearance";
import { glowColor, RowAura, rowAuraBase } from "./RowAura";

/** The header keeps its original topic effect and picture hue. Custom looks belong to list rows. */
export const ChatHeaderAura = memo(function ChatHeaderAura({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const ref = useMemo(() => scopeThreadRef(environmentId, threadId), [environmentId, threadId]);
  const shell = useThreadShell(ref);
  const { picture } = useThreadAppearance(environmentId, threadId, "header");
  const color = picture.kind === "image" && picture.color ? glowColor(picture.color) : null;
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
      <RowAura base={base} seed={threadId} color={color} showEmblem={false} />
    </span>
  );
});
