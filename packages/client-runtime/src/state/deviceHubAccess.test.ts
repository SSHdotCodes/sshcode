import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import {
  BearerConnectionTarget,
  RelayConnectionTarget,
  type PreparedConnection,
} from "../connection/model.ts";
import * as RpcHttp from "../rpc/http.ts";
import { resolveDeviceHubAccess, resolvePreviewStreamAccess } from "./deviceHubAccess.ts";

const TARGET = new RelayConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Remote environment",
});
const PREPARED: PreparedConnection = {
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  httpBaseUrl: "https://remote.example.test",
  socketUrl: "wss://remote.example.test/ws",
  httpAuthorization: { _tag: "Bearer", token: "bearer-token" },
  target: TARGET,
};
const TICKET = { ticket: "media-ticket", expiresAt: "2026-05-01T12:05:00.000Z" };

const recordedFetch = (...responses: ReadonlyArray<Response>) => {
  const urls: Array<string> = [];
  let index = 0;
  const fetchFn = ((input) => {
    urls.push(String(input instanceof Request ? input.url : input));
    const response = responses[index++];
    return response ? Promise.resolve(response) : Promise.reject(new Error("Unexpected fetch"));
  }) satisfies typeof fetch;
  return { fetchFn, urls };
};

describe("resolveDeviceHubAccess", () => {
  it.effect("session mode: device streams keep the route's own login at its real address", () =>
    Effect.gen(function* () {
      // Bug covered: the Device panel aimed at the pseudo-origin, which no
      // WebSocket, EventSource or image can reach. Channels will carry them; until then they
      // connect exactly as they did before the session was encrypted.
      const fetch = recordedFetch(Response.json(TICKET));
      const access = yield* resolveDeviceHubAccess({
        prepared: {
          ...PREPARED,
          httpBaseUrl: "https://environment-1.e2e.invalid",
          displayBaseUrl: PREPARED.httpBaseUrl,
          socketUrl: PREPARED.httpBaseUrl,
          httpAuthorization: null,
          e2e: true,
          session: { url: "/ws?wsTicket=rpc-ticket", prove: () => Effect.succeed("proof") },
          plain: PREPARED,
        },
        hubBasePath: "/api/device-hub",
      }).pipe(Effect.provide(RpcHttp.layerRemoteHttpClient(fetch.fetchFn)));

      expect(fetch.urls).toEqual(["https://remote.example.test/api/auth/websocket-ticket/media"]);
      expect(access).toEqual({
        httpBase: "https://remote.example.test/api/device-hub",
        wsBase: "wss://remote.example.test/api/device-hub",
        query: { wsTicket: "media-ticket" },
        credentials: false,
      });
    }),
  );

  it.effect("preview never requests a ticket on a relay or after an encrypted session fails", () =>
    Effect.gen(function* () {
      const fetch = recordedFetch();
      const target = { threadId: "thread", tabId: "tab", interactive: true };
      for (const prepared of [
        PREPARED,
        {
          ...PREPARED,
          e2e: true as const,
          session: { url: "/ws", prove: () => Effect.succeed("proof") },
          plain: PREPARED,
        },
      ]) {
        const error = yield* resolvePreviewStreamAccess(
          prepared,
          target,
          new AbortController().signal,
        ).pipe(Effect.flip, Effect.provide(RpcHttp.layerRemoteHttpClient(fetch.fetchFn)));
        expect(error._tag).toBe("RemoteEnvironmentAuthFetchError");
      }
      expect(fetch.urls).toEqual([]);
    }),
  );

  it.effect("a direct preview without an encrypted session still gets a media ticket", () =>
    Effect.gen(function* () {
      const fetch = recordedFetch(Response.json(TICKET));
      const target = new BearerConnectionTarget({
        environmentId: TARGET.environmentId,
        label: TARGET.label,
        connectionId: "lan",
      });
      const access = yield* resolvePreviewStreamAccess(
        { ...PREPARED, target },
        { threadId: "thread", tabId: "tab", interactive: false },
        new AbortController().signal,
      ).pipe(Effect.provide(RpcHttp.layerRemoteHttpClient(fetch.fetchFn)));
      expect(fetch.urls).toEqual(["https://remote.example.test/api/auth/websocket-ticket/media"]);
      expect(access.query).toEqual({ wsTicket: "media-ticket" });
    }),
  );

  it.effect("mints a media ticket", () =>
    Effect.gen(function* () {
      const fetch = recordedFetch(Response.json(TICKET));
      const access = yield* resolveDeviceHubAccess({
        prepared: PREPARED,
        hubBasePath: "/api/device-hub",
      }).pipe(Effect.provide(RpcHttp.layerRemoteHttpClient(fetch.fetchFn)));

      expect(fetch.urls).toEqual(["https://remote.example.test/api/auth/websocket-ticket/media"]);
      expect(access.query).toEqual({ wsTicket: "media-ticket" });
    }),
  );

  it.effect("falls back to the bare ticket path on a server without audiences", () =>
    Effect.gen(function* () {
      const fetch = recordedFetch(new Response(null, { status: 404 }), Response.json(TICKET));
      const access = yield* resolveDeviceHubAccess({
        prepared: PREPARED,
        hubBasePath: "/api/device-hub",
      }).pipe(Effect.provide(RpcHttp.layerRemoteHttpClient(fetch.fetchFn)));

      expect(fetch.urls).toEqual([
        "https://remote.example.test/api/auth/websocket-ticket/media",
        "https://remote.example.test/api/auth/websocket-ticket",
      ]);
      expect(access.query).toEqual({ wsTicket: "media-ticket" });
    }),
  );
});
