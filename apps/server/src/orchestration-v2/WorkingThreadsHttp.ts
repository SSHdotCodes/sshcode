import * as Effect from "effect/Effect";
import * as References from "effect/References";
import { HttpServerRequest, HttpServerResponse } from "effect/http";

import * as E2eDeviceStore from "../e2e/E2eDeviceStore.ts";
import { httpRequestProvenance, isDirectLocalRequest } from "../requestProvenance.ts";
import { registerRoute } from "../http/routeRegistry.ts";
import { countWorkingThreads } from "./WorkingThreads.ts";

/**
 * `{"working": n}` for programs on this machine, without a session. The
 * SSHCode restart job and the desktop app ask the control channel's
 * `/local/activity` first and fall back here for servers without it.
 * Browsers (any Origin) and anything forwarded (Tailscale Serve, the T3
 * Connect relay) are refused. Locality is not a credential (the relay can
 * look direct-local), so while require is on this answers 404 (A-E0b).
 */
export const layer = registerRoute(
  "localActivity",
  "GET",
  "/api/local/activity",
  Effect.gen(function* () {
    const devices = yield* E2eDeviceStore.E2eDeviceStore;
    if ((yield* devices.requireState) !== "off") return HttpServerResponse.empty({ status: 404 });
    const provenance = httpRequestProvenance(yield* HttpServerRequest.HttpServerRequest);
    if (provenance.origin !== undefined || !isDirectLocalRequest(provenance)) {
      return HttpServerResponse.empty({ status: 403 });
    }
    return yield* countWorkingThreads.pipe(
      Effect.map((working) =>
        HttpServerResponse.jsonUnsafe({ working }, { headers: { "cache-control": "no-store" } }),
      ),
      Effect.catch(() => Effect.succeed(HttpServerResponse.empty({ status: 500 }))),
    );
    // Callers poll every few seconds; keep those requests out of traces.
  }).pipe(Effect.provideService(References.TracerEnabled, false)),
);
