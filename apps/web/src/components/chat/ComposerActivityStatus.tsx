import { threadSyncLabel, type ThreadSyncPhase } from "../../threadSync";
import { ComposerBanner } from "./ComposerBanner";

export function ComposerActivityRow({
  phase,
  failed,
}: {
  readonly phase: ThreadSyncPhase;
  readonly failed: boolean;
}) {
  return (
    <ComposerBanner.Row>
      <ComposerBanner.Icon>
        <ComposerBanner.Spinner />
      </ComposerBanner.Icon>
      <ComposerBanner.Content>
        <span
          className="min-w-0 truncate text-muted-foreground"
          data-composer-sync-status={phase}
          role="status"
        >
          {threadSyncLabel(phase, failed)}
        </span>
      </ComposerBanner.Content>
    </ComposerBanner.Row>
  );
}
