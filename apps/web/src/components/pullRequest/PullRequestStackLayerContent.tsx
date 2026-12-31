import { usePrivacyLabel } from "~/hooks/usePrivacyMode";
import type { PullRequestStack } from "@t3tools/contracts";
import { cn } from "~/lib/utils";
import { resolvePullRequestState } from "./pullRequestPresentation";

export function PullRequestStackLayerContent({
  layer,
  compact = false,
}: {
  layer: PullRequestStack["layers"][number];
  compact?: boolean;
}) {
  const label = usePrivacyLabel();
  const head = label("Branch", layer.headBranch, layer.headBranch);
  const state = resolvePullRequestState({
    state: layer.state,
    isDraft: layer.isDraft ?? false,
  });
  return (
    <>
      <state.Icon aria-hidden className={cn("size-4 shrink-0", state.toneClassName)} />
      <span className="min-w-0 flex-1">
        <span className="block truncate">
          {layer.title ? label("PR", layer.headBranch, layer.title) : head}
        </span>
        <span className="block truncate text-xs font-normal text-muted-foreground">
          #{layer.number} · {compact ? null : `${head} · `}
          {state.label}
        </span>
      </span>
    </>
  );
}
