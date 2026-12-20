import * as Effect from "effect/Effect";
import * as References from "effect/References";
import { HttpServerRequest, HttpServerResponse } from "effect/http";

import { httpRequestProvenance, isDirectLocalRequest } from "../requestProvenance.ts";
import { registerRoute } from "../http/routeRegistry.ts";
import * as ApiKeyStore from "./ApiKeyStore.ts";

/** A private command gets one local request. No credential is serialized here. */
export const layer = registerRoute(
  "apiKeyTicket",
  "POST",
  "/mcp/api-key",
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const provenance = httpRequestProvenance(request);
    if (
      provenance.origin !== undefined ||
      request.headers["sec-fetch-site"] !== undefined ||
      request.headers["sec-fetch-dest"] !== undefined ||
      !isDirectLocalRequest(provenance)
    ) {
      return HttpServerResponse.empty({ status: 403, headers: { "cache-control": "no-store" } });
    }
    const authorization = request.headers.authorization;
    if (!authorization?.startsWith("Bearer ") || authorization.length > 128)
      return HttpServerResponse.empty({ status: 401, headers: { "cache-control": "no-store" } });
    const ticket = authorization.slice(7);
    if (!ticket || /[\s\0]/.test(ticket))
      return HttpServerResponse.empty({ status: 401, headers: { "cache-control": "no-store" } });
    const keys = yield* ApiKeyStore.ApiKeyStore;
    return yield* keys.exchange(ticket).pipe(
      Effect.map(({ name, base, token }) =>
        HttpServerResponse.jsonUnsafe(
          { name, base, token },
          {
            headers: { "cache-control": "no-store", pragma: "no-cache" },
          },
        ),
      ),
      // 410 tells the CLI the ticket was already used, so it can say so; every other refusal is 403.
      Effect.catch((error) =>
        Effect.succeed(
          HttpServerResponse.empty({
            status: error.used === true ? 410 : error.reason === "invalid_connection" ? 409 : 403,
            headers: { "cache-control": "no-store" },
          }),
        ),
      ),
    );
  }).pipe(Effect.provideService(References.TracerEnabled, false)),
);
