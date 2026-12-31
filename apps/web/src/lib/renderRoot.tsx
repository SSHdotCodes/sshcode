import { type ComponentType, type ReactNode, StrictMode } from "react";
import ReactDOM from "react-dom/client";

import { hasCloudPublicConfig } from "../cloud/publicConfig";
import { isElectron } from "../env";
import { chunkLoadState, clearChunkReloadGuard, handleChunkLoadErrors } from "./chunkReloadGuard";
import { installUnheardAnimationLoops } from "./unheardAnimationLoops";

type ManagedAuthShell = ComponentType<{
  readonly publishableKey: string;
  readonly children: ReactNode;
}>;

/**
 * Puts the app on the page once `ready` settles.
 *
 * The index.html boot splash lives inside #root, and React's first commit
 * clears it. Resolve everything that first commit needs, the selected
 * managed-auth runtime and the initial route's split chunks, before
 * rendering, so the splash holds until real UI paints instead of dropping to
 * a blank window while chunks download.
 */
export async function renderRoot(app: ReactNode, ready: Promise<unknown>): Promise<void> {
  // A failed split-chunk fetch usually means the hashed assets went stale under
  // a deploy; one guarded reload picks up the fresh index.html.
  handleChunkLoadErrors();
  installUnheardAnimationLoops();
  const publishableKey = import.meta.env.VITE_CLERK_PUBLISHABLE_KEY as string | undefined;
  // Managed auth is cloud-only, and the Electron Clerk provider bundles the full
  // clerk-js runtime. Loading only the selected runtime as a split chunk keeps
  // every Clerk byte out of the startup graph for local-mode users, and keeps
  // the bundled clerk-js out of the browser build entirely.
  const managedAuthShell: Promise<{ readonly default: ManagedAuthShell }> | null =
    publishableKey && hasCloudPublicConfig()
      ? isElectron
        ? import("../components/clerk/ElectronManagedAuthShell")
        : import("../components/clerk/BrowserManagedAuthShell")
      : null;
  try {
    const [shell] = await Promise.all([managedAuthShell, ready]);
    // A route chunk failure still resolves router.load(): the error is parked in
    // the lazy component and surfaces through the route error boundary. Skip the
    // paint when a reload is on its way, and only re-arm the guard after a boot
    // that fetched every chunk it asked for.
    if (chunkLoadState.reloadScheduled) return;
    if (!chunkLoadState.chunkLoadFailed) clearChunkReloadGuard();
    const ManagedAuthShell = shell?.default;
    ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
      <StrictMode>
        {ManagedAuthShell && publishableKey ? (
          <ManagedAuthShell publishableKey={publishableKey}>{app}</ManagedAuthShell>
        ) : (
          app
        )}
      </StrictMode>,
    );
    chunkLoadState.rendered = true;
  } catch (error) {
    // Let the bootstrap entry show the error unless a reload is already scheduled.
    if (chunkLoadState.reloadScheduled) return;
    throw error;
  }
}
