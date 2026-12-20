import { WS_METHODS, type ResourceTelemetryHistoryInput } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import type { ResourceTelemetry } from "../resourceTelemetry/ResourceTelemetry.ts";
import {
  sanitizeResourceTelemetryHistory,
  sanitizeResourceTelemetrySnapshot,
} from "./commandRedaction.ts";

/** These are the three resource RPC handlers, including the first live sample.
 * Keep the sampler's process identities intact for local management operations. */
export function resourceTelemetryHandlers(
  service: Pick<ResourceTelemetry["Service"], "readHistory" | "retry" | "subscribe">,
) {
  return {
    [WS_METHODS.serverGetResourceTelemetryHistory]: (input: ResourceTelemetryHistoryInput) =>
      service.readHistory(input).pipe(Effect.map(sanitizeResourceTelemetryHistory)),
    [WS_METHODS.serverRetryResourceTelemetry]: () =>
      service.retry.pipe(
        Effect.map((result) => ({
          ...result,
          snapshot: sanitizeResourceTelemetrySnapshot(result.snapshot),
        })),
      ),
    [WS_METHODS.subscribeResourceTelemetry]: () =>
      Stream.unwrap(
        Effect.map(service.subscribe, ({ latest, changes }) =>
          Stream.concat(Stream.make(latest), changes).pipe(
            Stream.map(sanitizeResourceTelemetrySnapshot),
          ),
        ),
      ),
  };
}
