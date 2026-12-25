import type { EnvironmentId, ServerSettings, ServerSettingsPatch } from "@t3tools/contracts";
import { applyServerSettingsPatch, settingsShowPatch } from "@t3tools/shared/serverSettings";
import { Atom, type AtomRegistry } from "effect/reactivity";

/** How long a saved edit stays on screen while the server's own copy has not arrived. */
const CONFIRM_TIMEOUT_MS = 5_000;

/**
 * Edits sent to a server that has not shown them yet. Controls draw them over the server's
 * settings, so a switch moves on the click and a second click builds on the first.
 */
export const pendingSettingsAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make<ReadonlyArray<ServerSettingsPatch>>([]).pipe(
    Atom.keepAlive,
    Atom.withLabel(`web-pending-settings:${environmentId}`),
  ),
);

export const withPendingSettings = (
  settings: ServerSettings,
  pending: ReadonlyArray<ServerSettingsPatch>,
): ServerSettings => pending.reduce(applyServerSettingsPatch, settings);

/** Saves an edit and shows it meanwhile. A refused edit leaves the screen at once. */
export async function saveShowingPending<R extends { readonly _tag: "Success" | "Failure" }>(
  registry: AtomRegistry.AtomRegistry,
  input: {
    readonly environmentId: EnvironmentId;
    readonly patch: ServerSettingsPatch;
    readonly settingsAtom: Atom.Atom<ServerSettings | null>;
    readonly save: () => Promise<R>;
    /** Whether the server's settings hold what it saved, when they do not just repeat the edit. */
    readonly isShown?: (
      settings: ServerSettings,
      result: R & { readonly _tag: "Success" },
    ) => boolean;
  },
): Promise<R> {
  const { settingsAtom } = input;
  // Its own object, so two identical edits leave one at a time.
  const patch = { ...input.patch };
  const pendingAtom = pendingSettingsAtom(input.environmentId);
  const drop = () =>
    registry.update(pendingAtom, (pending) => pending.filter((entry) => entry !== patch));
  registry.update(pendingAtom, (pending) => [...pending, patch]);
  let result: R;
  try {
    result = await input.save();
  } catch (error) {
    drop();
    throw error;
  }
  if (result._tag === "Failure") {
    drop();
    return result;
  }
  // The answer can beat the settings stream, and dropping the edit then would flash the old value.
  // Edits leave in the order they were made: a second click back to the old value would otherwise
  // look saved while the first is still on its way.
  const saved = result as R & { readonly _tag: "Success" };
  const isShown = (settings: ServerSettings | null) =>
    settings !== null &&
    (input.isShown ? input.isShown(settings, saved) : settingsShowPatch(settings, patch));
  let release: () => void = () => undefined;
  const settle = () => {
    if (registry.get(pendingAtom)[0] !== patch || !isShown(registry.get(settingsAtom))) return;
    release();
    drop();
  };
  const stops = [registry.subscribe(settingsAtom, settle), registry.subscribe(pendingAtom, settle)];
  const timer = setTimeout(() => {
    release();
    drop();
  }, CONFIRM_TIMEOUT_MS);
  release = () => {
    clearTimeout(timer);
    for (const stop of stops) stop();
  };
  settle();
  return result;
}
