import { pseudoOriginTarget } from "@t3tools/shared/e2e/client/pseudoOrigin";

import { EnvironmentFetchError } from "./fetch.ts";

/** Used by consumers before their platform provides a session-aware fetch. */
export const environmentFetchWithoutSession: typeof globalThis.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (pseudoOriginTarget(url) !== null) {
    throw new EnvironmentFetchError("The encrypted environment session is unavailable.");
  }
  const platformFetch = globalThis.fetch;
  // @effect-diagnostics-next-line globalFetch:off - Browser-only consumers do not have an Effect runtime here. The pseudo-origin was rejected above.
  return platformFetch(input, init);
};
