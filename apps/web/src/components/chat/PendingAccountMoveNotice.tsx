import { useAccountName } from "~/hooks/useAccountName";
import type { OrchestrationV2AppThread } from "@t3tools/contracts";

import { Button } from "../ui/button";
import { ComposerBanner } from "./ComposerBanner";

export function PendingAccountMoveNotice({
  move,
  canSwitch,
  onSwitch,
  onUndo,
}: {
  readonly move: NonNullable<OrchestrationV2AppThread["pendingAccountMove"]>;
  readonly canSwitch: boolean;
  readonly onSwitch: () => void;
  /** Keeps the chat on the account it is on; only for a switch picked in this window. */
  readonly onUndo: (() => void) | undefined;
}) {
  const accountName = useAccountName();
  return (
    <ComposerBanner.Attachment>
      <ComposerBanner.Root>
        <div className="flex items-center justify-between gap-2 px-3 py-1 text-xs text-muted-foreground">
          <span role="status">
            Switches to {accountName(move.modelSelection.instanceId, move.accountName)}{" "}
            {move.waitingForCommand ? "when the running command finishes" : "after this step"}
          </span>
          <span className="flex shrink-0 items-center gap-1">
            {onUndo ? (
              <Button size="xs" variant="ghost" onClick={onUndo}>
                Undo
              </Button>
            ) : null}
            <Button size="xs" variant="ghost" disabled={!canSwitch} onClick={onSwitch}>
              Switch now
            </Button>
          </span>
        </div>
      </ComposerBanner.Root>
    </ComposerBanner.Attachment>
  );
}
