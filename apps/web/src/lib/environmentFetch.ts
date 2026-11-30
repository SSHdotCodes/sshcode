import { E2eClient, type EnvironmentFetch } from "@t3tools/client-runtime/e2e/client";
import { pseudoOriginTarget } from "@t3tools/shared/e2e/client/pseudoOrigin";
import * as Effect from "effect/Effect";

export function isEncryptedEnvironmentUrl(url: string): boolean {
  return pseudoOriginTarget(url) !== null;
}

/** Browser entry point for environment bytes, including calls outside the typed HTTP client. */
export const environmentFetch: EnvironmentFetch = (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (!isEncryptedEnvironmentUrl(url)) {
    // oxlint-disable-next-line t3code/no-plaintext-environment-io -- Native boundary for non-E2E URLs.
    return globalThis.fetch(input, init);
  }
  return import("./runtime").then(async ({ runtime }) => {
    const encrypted = await runtime.runPromise(Effect.serviceOption(E2eClient));
    if (encrypted._tag === "None") throw new TypeError("The encrypted connection is unavailable.");
    return encrypted.value.fetch(input, init);
  });
};
