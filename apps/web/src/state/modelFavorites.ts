import { createFavoriteConfigsAtomFamily } from "@t3tools/client-runtime/model-favorites";

import { environmentSummaries } from "./presentation";
import { environmentServerConfigsAtom } from "./server";

/** The computers whose stars a model picker counts, by the picker's own computer. */
export const favoriteConfigsAtom = createFavoriteConfigsAtomFamily({
  configsAtom: environmentServerConfigsAtom,
  connectedEnvironmentIdsAtom: environmentSummaries.connectedEnvironmentIdsAtom,
});
