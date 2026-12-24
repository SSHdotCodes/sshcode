import { useConnectionGrace } from "../../lib/useConnectionGrace";
import type { WorkspaceConnectionState } from "../../state/workspaceModel";
import { summarizeConnection } from "./statusAccessory";

/** Keep routine startup and short reconnects quiet; known startup failures surface immediately. */
export function useConnectionAccessoryStatus(state: WorkspaceConnectionState) {
  const summary = state.isLoadingConnections ? null : summarizeConnection(state);
  const known = state.networkStatus === "offline" || state.connectionError !== null;
  const visible = useConnectionGrace(
    summary !== null && summary !== "connected",
    summary === "connected" || state.hasConnectedEnvironment === true,
    known ? 0 : undefined,
  );
  return visible ? summary : null;
}
