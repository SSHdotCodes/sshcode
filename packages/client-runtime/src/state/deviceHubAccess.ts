/**
 * Credentials for the Device panel's media requests.
 *
 * The panel reaches simulator streams through `/api/device-hub/*` on the
 * environment origin. `<img>`, `EventSource`, and `WebSocket` cannot set
 * bearer or DPoP headers, so bearer and DPoP connections mint a
 * short-lived WebSocket ticket and pass it as `wsTicket`, the same way the
 * app's own `/ws` upgrade authenticates. Cookie sessions send the cookie.
 *
 * A ticket lives five minutes server-side and is bound to the session, not
 * to one request, so one ticket covers everything a panel opens at once.
 * Callers fetch a fresh one each time they (re)connect a stream.
 */
import * as Effect from "effect/Effect";
import type { HttpClient } from "effect/http";

import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import { plainConnection, type PreparedConnection } from "../connection/model.ts";
import { environmentEndpointUrl } from "../environment/endpoint.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import {
  RemoteEnvironmentAuthUndeclaredStatusError,
  type RemoteEnvironmentRequestError,
} from "../rpc/http.ts";
import { executeAuthenticatedEnvironmentHttpRequest } from "./environmentHttpAuth.ts";
import type { DeviceHubAccess } from "../device/hubAccess.ts";

export { type DeviceHubAccess, withDeviceHubQuery } from "../device/hubAccess.ts";

const TICKET_TIMEOUT_MS = 8_000;

export const resolveDeviceHubAccess = Effect.fn("clientRuntime.state.resolveDeviceHubAccess")(
  function* (input: {
    readonly prepared: PreparedConnection;
    readonly hubBasePath: string;
  }): Effect.fn.Return<DeviceHubAccess, RemoteEnvironmentRequestError, HttpClient.HttpClient> {
    // These are live streams an encrypted session cannot carry yet; in session mode they keep
    // the route's own login, outside the session, exactly as before.
    const prepared = plainConnection(input.prepared);
    const httpBase = environmentEndpointUrl(prepared.httpBaseUrl, input.hubBasePath);
    const wsBase = httpBase.replace(/^http/, "ws");
    if (prepared.httpAuthorization === null) {
      return { httpBase, wsBase, query: {}, credentials: true };
    }
    const signer = yield* Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner);
    const remoteAuthorization = yield* Effect.serviceOption(
      RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
    );
    const mint = (scoped: boolean) =>
      executeAuthenticatedEnvironmentHttpRequest({
        prepared,
        signer,
        remoteAuthorization,
        group: "auth",
        method: "POST",
        url: (urls) =>
          scoped ? urls.webSocketTicketFor({ params: { use: "media" } }) : urls.webSocketTicket(),
        timeoutMs: TICKET_TIMEOUT_MS,
        request: ({ client, headers }) =>
          scoped
            ? client.webSocketTicketFor({ headers, params: { use: "media" } })
            : client.webSocketTicket({ headers }),
      });
    // A server that predates ticket audiences has no `/media` route; its bare
    // tickets open the hub just the same.
    const ticket = yield* mint(true).pipe(
      Effect.catchIf(
        (error) =>
          error instanceof RemoteEnvironmentAuthUndeclaredStatusError && error.status === 404,
        () => mint(false),
      ),
    );
    return {
      httpBase,
      wsBase,
      query: { wsTicket: ticket.ticket },
      credentials: false,
    };
  },
);
