import { connectionCatalogDisplayUrl } from "@t3tools/client-runtime/connection";
import { environmentLabels } from "@t3tools/shared/environmentLabels";
import { Atom } from "effect/reactivity";
import { shallow } from "zustand/vanilla/shallow";

import { isDesktopLocalConnectionTarget } from "../connection/desktopLocal";
import { environmentPresentations } from "./presentation";

// Resolve against the entire list, before a project or connection filter hides a namesake.
// Only the displayed name changes. Pairing and route updates keep the computer's own label.
export const displayLabelsAtom = Atom.make((get) => {
  const presentations = get(environmentPresentations.presentationsAtom);
  return environmentLabels(
    [...presentations].map(([id, { entry, serverConfig }]) => {
      const { target } = entry;
      // Direct pairing stores the name at pairing time. SSH, relay and desktop
      // backends can have their own labels (for example, a WSL distribution).
      const useServerName =
        target._tag === "PrimaryConnectionTarget" ||
        (target._tag === "BearerConnectionTarget" && !isDesktopLocalConnectionTarget(target));
      return {
        id,
        label: useServerName ? (serverConfig?.environment.label ?? target.label) : target.label,
        address: connectionCatalogDisplayUrl(entry),
      };
    }),
  );
}).pipe(Atom.withEquality(shallow));
