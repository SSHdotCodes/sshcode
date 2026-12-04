import { AppState } from "react-native";

import { perfProbe } from "../lib/perf-probe-hooks";
import {
  installBootSnapshotAppStateFlush,
  readBootSnapshotSync,
} from "../persistence/boot-snapshot";
import { appAtomRegistry } from "../state/atom-registry";
import { shellCachesReadAtom } from "../state/shell";
import { refreshActiveLaunchHint } from "./launch-hint";

let started = false;

/**
 * Starts boot snapshot hydration and saved environment connections before the UI module
 * graph evaluates so WebSocket dialing overlaps with React/UI module load.
 */
export function startLaunchConnections(): void {
  if (started) return;
  started = true;
  perfProbe?.mark("connections-start");
  installBootSnapshotAppStateFlush(AppState, refreshActiveLaunchHint);
  // Warm SQLite + boot snapshot synchronously so Frame-0 consumers hit memory cache.
  readBootSnapshotSync();
  // Kept mounted for app lifetime so cached environment shells and sockets start immediately.
  appAtomRegistry.mount(shellCachesReadAtom);
}
