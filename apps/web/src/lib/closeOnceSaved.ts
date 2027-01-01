import type { Atom } from "effect/reactivity";

import { toastManager } from "../components/ui/toast";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { waitForAtomValue } from "../state/waitForAtomValue";

/** Takes the notice about a lost reply away when the computer shows the change after all. */
export function closeOnceSaved<A>(
  toastId: string,
  atom: Atom.Atom<A>,
  isSaved: (value: A) => boolean,
) {
  void waitForAtomValue({
    registry: appAtomRegistry,
    atom,
    predicate: isSaved,
    timeoutMs: 10 * 60_000,
  }).then((saved) => {
    if (saved) toastManager.close(toastId);
  });
}
