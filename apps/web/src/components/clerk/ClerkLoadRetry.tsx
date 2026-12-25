import { useClerk } from "@clerk/react";
import { buildClerkUIScriptAttributes, clerkUIScriptUrl } from "@clerk/react/internal";
import { useEffect } from "react";

/** Doubles with each failure, for a network that blocks Clerk for good. */
const RETRY_AFTER_MS = 30_000;
const RETRY_AFTER_MAX_MS = 10 * 60_000;
/** As long as Clerk waits for the same download. */
const DOWNLOAD_TIMEOUT_MS = 15_000;

/** The parts of Clerk's provider this needs. It has no public way to load a second time. */
interface ClerkLoader {
  readonly status: string;
  options: { ui?: { ClerkUI?: unknown } };
  getEntryChunks: () => Promise<void>;
  on: (event: "status", handler: (status: string) => void, opt: { notify: boolean }) => void;
  off: (event: "status", handler: (status: string) => void) => void;
}

const clerkUi = () => (window as { __internal_ClerkUICtor?: unknown }).__internal_ClerkUICtor;

const loadClerkUi = (publishableKey: string) =>
  new Promise<unknown>((resolve, reject) => {
    if (clerkUi() !== undefined) return resolve(clerkUi());
    const script = document.createElement("script");
    const attributes = buildClerkUIScriptAttributes({ publishableKey });
    for (const [name, value] of Object.entries(attributes)) script.setAttribute(name, value);
    script.crossOrigin = "anonymous";
    const settle = () => {
      window.clearTimeout(timeout);
      const ui = clerkUi();
      if (ui !== undefined) return resolve(ui);
      script.remove();
      reject(new Error("Clerk's sign-in window could not be downloaded."));
    };
    const timeout = window.setTimeout(settle, DOWNLOAD_TIMEOUT_MS);
    script.addEventListener("load", settle);
    script.addEventListener("error", settle);
    script.src = clerkUIScriptUrl({ publishableKey });
    document.body.append(script);
  });

/**
 * Loads Clerk again when it could not be reached. It tries only once by itself, so a window opened
 * without internet had no T3 Connect until it was reloaded. Belongs inside its provider.
 */
export function ClerkLoadRetry({ publishableKey }: { readonly publishableKey: string }) {
  const clerk = useClerk() as unknown as ClerkLoader;
  useEffect(() => {
    let timer: number | undefined;
    let loading = false;
    let failures = 0;
    const load = async () => {
      if (loading || clerk.status !== "error") return;
      window.clearTimeout(timer);
      loading = true;
      // The desktop provider keeps the failed download of this part for good.
      if (clerk.options.ui?.ClerkUI !== undefined) {
        const ClerkUI = loadClerkUi(publishableKey);
        clerk.options = { ...clerk.options, ui: { ...clerk.options.ui, ClerkUI } };
      }
      // Reports a failure as another "error" status.
      await clerk.getEntryChunks().finally(() => {
        loading = false;
      });
    };
    const onStatus = (status: string) => {
      window.clearTimeout(timer);
      if (status !== "error") return;
      const pause = Math.min(RETRY_AFTER_MS * 2 ** failures++, RETRY_AFTER_MAX_MS);
      timer = window.setTimeout(() => void load(), pause);
    };
    const onOnline = () => {
      failures = 0;
      void load();
    };
    clerk.on("status", onStatus, { notify: true });
    window.addEventListener("online", onOnline);
    return () => {
      window.clearTimeout(timer);
      clerk.off("status", onStatus);
      window.removeEventListener("online", onOnline);
    };
  }, [clerk, publishableKey]);
  return null;
}
