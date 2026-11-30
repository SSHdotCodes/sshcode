import { pseudoOriginTarget } from "@t3tools/shared/e2e/client/pseudoOrigin";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

/** Plain and external media keep Expo's fetch. A pseudo-origin needs the encrypted session. */
export const environmentFetch: typeof globalThis.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const target = pseudoOriginTarget(url);
  if (target === null) {
    const { fetch: expoFetch } = await import("expo/fetch");
    return expoFetch(input, init);
  }
  if (!target.secure || target.label === null)
    throw new Error("Invalid encrypted environment URL.");
  const [{ runtime }, { E2eClient }] = await Promise.all([
    import("./runtime"),
    import("@t3tools/client-runtime/e2e/client"),
  ]);
  const service = await runtime.runPromise(Effect.serviceOption(E2eClient));
  if (Option.isNone(service)) throw new Error("The encrypted environment session is unavailable.");
  return service.value.fetch(input, init);
};
