import { createElement, useEffect, useState, type ReactElement } from "react";

import { startLaunchConnections } from "./connection/launch";
import { perfProbe } from "./lib/perf-probe-hooks";

type AppModule = typeof import("./App");

let app: ReactElement | null = null;
const appListeners = new Set<() => void>();

// Start SQLite boot snapshot and saved environment sockets before evaluating the UI bundle.
startLaunchConnections();

// Yield one macrotask so launch I/O dispatches before App's module graph evaluates.
setTimeout(() => {
  perfProbe?.mark("ui-modules-start");
  app = createElement((require("./App") as AppModule).default);
  perfProbe?.mark("modules-evaluated");
  for (const notify of appListeners) notify();
}, 0);

/**
 * Registered while the bundle runs, as native requires. Mounts `<App />` as soon as launch
 * connections have dispatched and the UI module graph finishes evaluating.
 */
export function AppRoot() {
  const [shown, setShown] = useState(app);
  useEffect(() => {
    // Fast Refresh re-runs this module with an empty `app` until its timer runs; keep the shown tree.
    const show = () => setShown((current) => app ?? current);
    show();
    appListeners.add(show);
    return () => {
      appListeners.delete(show);
    };
  }, []);
  return shown;
}
