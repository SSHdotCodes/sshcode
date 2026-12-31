import type { HandoffEndpoints } from "@t3tools/client-runtime/handoff";
import { handoffSideLabel } from "@t3tools/client-runtime/state/chat-dividers";
import type { ModelSelection, ServerProvider } from "@t3tools/contracts";

import { Button } from "../ui/button";
import { ComposerBanner } from "./ComposerBanner";

/** Says what a started chat was on before a pick, with the way back. */
export function ModelSwitchNotice({
  from,
  to,
  providers,
  onUndo,
  onDismiss,
}: {
  readonly from: ModelSelection;
  readonly to: ModelSelection;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly onUndo: () => void;
  readonly onDismiss: () => void;
}) {
  const side = ({ instanceId, model }: ModelSelection): HandoffEndpoints["to"] => ({
    instanceId,
    model,
  });
  const before = handoffSideLabel(providers, side(from), { from: [side(from)], to: side(to) });
  return (
    <ComposerBanner.Attachment>
      <ComposerBanner.Root>
        <ComposerBanner.Row>
          <ComposerBanner.Content>
            <span role="status" className="truncate text-muted-foreground">
              Switched from {before}
            </span>
          </ComposerBanner.Content>
          <ComposerBanner.Actions>
            <Button size="xs" variant="ghost" onClick={onUndo}>
              Undo
            </Button>
            <ComposerBanner.Dismiss aria-label="Keep the new model" onClick={onDismiss} />
          </ComposerBanner.Actions>
        </ComposerBanner.Row>
      </ComposerBanner.Root>
    </ComposerBanner.Attachment>
  );
}
