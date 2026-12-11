import { lazy, Suspense, type ComponentProps } from "react";

import { trackRequiredChunkLoad } from "../../lib/chunkReloadGuard";
import { loadPullRequestDetailPanel } from "../chat/rightPanelSurfacePreload";
import { PullRequestDetailGhost } from "./PullRequestGhosts";

const DetailPanel = lazy(() => trackRequiredChunkLoad(loadPullRequestDetailPanel));

/** The panel already uses this full-size loading surface while its data loads. */
export function PullRequestDetailPanel(props: ComponentProps<typeof DetailPanel>) {
  return (
    <Suspense fallback={<PullRequestDetailGhost />}>
      <DetailPanel {...props} />
    </Suspense>
  );
}
