import type { OrchestrationV2AppThread } from "@t3tools/contracts";

import { Button } from "../ui/button";
import { ComposerBanner } from "./ComposerBanner";

export function PendingAccountMoveNotice({
  move,
  canSwitch,
  onSwitch,
}: {
  readonly move: NonNullable<OrchestrationV2AppThread["pendingAccountMove"]>;
  readonly canSwitch: boolean;
  readonly onSwitch: () => void;
}) {
  return (
    <ComposerBanner.Attachment>
      <ComposerBanner.Root>
        <div className="flex items-center justify-between gap-2 px-3 py-1 text-xs text-muted-foreground">
          <span role="status">
            Switches to {move.accountName}{" "}
            {move.waitingForCommand ? "when the running command finishes" : "after this step"}
          </span>
          <Button size="xs" variant="ghost" disabled={!canSwitch} onClick={onSwitch}>
            Switch now
          </Button>
        </div>
      </ComposerBanner.Root>
    </ComposerBanner.Attachment>
  );
}
