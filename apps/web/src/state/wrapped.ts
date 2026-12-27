import { useAtomValue } from "@effect/atom-react";
import {
  createWrappedAtoms,
  wrappedKey,
  type WrappedView,
} from "@t3tools/client-runtime/state/wrapped";
import { wrappedSeason } from "@t3tools/client-runtime/wrapped/season";
import { useState } from "react";

import { environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";
import { environmentSession } from "./session";

const wrappedAtoms = createWrappedAtoms(
  serverEnvironment,
  environmentPresentations,
  environmentSession,
);

/** The year of all computers together, asked for when the first page uses it. */
export function useWrapped(): WrappedView & { readonly year: number } {
  const [{ year, key }] = useState(() => {
    const season = wrappedSeason(new Date());
    const { timeZone } = Intl.DateTimeFormat().resolvedOptions();
    return { year: season.year, key: wrappedKey(season.year, timeZone) };
  });
  return { ...useAtomValue(wrappedAtoms.viewAtom(key)), year };
}

/** The year menus offer to open, or null out of season and for anyone but the owner. */
export const useWrappedOffer = () => useAtomValue(wrappedAtoms.offerAtom);
