import type { EnvironmentThreadStatus } from "@t3tools/client-runtime/state/threads";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";

export type ThreadSyncPhase = "loading" | "syncing";

/** How long a sync must last before the composer says so; most finish sooner. */
export const THREAD_SYNC_SHOW_DELAY_MS = 600;

export function resolveThreadSyncPhase(input: {
  readonly detailExists: boolean;
  readonly shellExists: boolean;
  readonly status: EnvironmentThreadStatus;
}): ThreadSyncPhase | null {
  if (!input.shellExists) {
    return null;
  }

  switch (input.status) {
    case "empty":
    case "cached":
    case "synchronizing":
      return input.detailExists ? "syncing" : "loading";
    case "deleted":
    case "live":
      return null;
  }
}

/**
 * Whether a chat's messages could not be loaded. Each new try clears the error, so this stays true
 * until one brings the messages: the chat must not flip back to "Loading" for every short try.
 */
export const makeThreadLoadFailedAtom = (from: {
  readonly error: Atom.Atom<string | null>;
  readonly status: Atom.Atom<EnvironmentThreadStatus>;
}) =>
  Atom.make((get): boolean => {
    const status = get(from.status);
    if (get(from.error) !== null) return true;
    if (status === "live" || status === "deleted") return false;
    return Option.getOrElse(get.self<boolean>(), () => false);
  });

/** `failed`: the last try got no messages, and the next one is under way or due. */
export function threadSyncLabel(phase: ThreadSyncPhase, failed = false): string {
  if (failed)
    return phase === "loading"
      ? "The messages could not be loaded. Trying again…"
      : "Newer messages could not be loaded. Trying again…";
  return phase === "loading" ? "Loading messages…" : "Syncing messages…";
}
