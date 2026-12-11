import { Atom } from "effect/reactivity";

/** Only the focused chat can receive a quote. A queued-message editor has
 * its own key and must never be overwritten by a drop into the normal draft. */
export const besideDraftAtom = Atom.make<{ readonly key: string } | null>(null).pipe(
  Atom.keepAlive,
);
