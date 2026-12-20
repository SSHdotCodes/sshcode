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
import { pseudoOriginLabel } from "@t3tools/shared/e2e/client/pseudoOrigin";
import type { PreviewChannelTarget, PreviewChannelGrant } from "@t3tools/shared/e2e/client/socket";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { HttpClient } from "effect/http";

import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import { plainConnection, type PreparedConnection } from "../connection/model.ts";
import { E2eClient } from "../e2e/client.ts";
import { PREVIEW_STREAM_BASE_PATH } from "../preview/serverBrowserStream.ts";
import { environmentEndpointUrl } from "../environment/endpoint.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import {
  RemoteEnvironmentAuthUndeclaredStatusError,
  RemoteEnvironmentAuthFetchError,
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
    if (
      input.hubBasePath === PREVIEW_STREAM_BASE_PATH &&
      input.prepared.target._tag === "RelayConnectionTarget"
    ) {
      return yield* new RemoteEnvironmentAuthFetchError({
        message: "The browser needs an encrypted connection over T3 Connect.",
        cause: undefined,
      });
    }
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

export type PreviewStreamAccess = DeviceHubAccess & { readonly channel?: PreviewChannelGrant };

/** A phone view owns one grant until unmount. No ticket leaves an encrypted connection,
 * even when the server predates preview channels or refuses this phone. */
export const resolvePreviewStreamAccess = Effect.fn(
  "clientRuntime.state.resolvePreviewStreamAccess",
)(function* (
  prepared: PreparedConnection,
  target: PreviewChannelTarget,
  signal: AbortSignal,
): Effect.fn.Return<PreviewStreamAccess, RemoteEnvironmentRequestError, HttpClient.HttpClient> {
  if (!prepared.e2e)
    return yield* resolveDeviceHubAccess({ prepared, hubBasePath: PREVIEW_STREAM_BASE_PATH });
  const service = yield* Effect.serviceOption(E2eClient);
  const channel = yield* Effect.tryPromise({
    try: async () => {
      if (!prepared.session || Option.isNone(service)) throw new Error("Missing encrypted login.");
      const session = await service.value.sessions.acquire(
        pseudoOriginLabel(prepared.environmentId),
        { signal },
      );
      if (!session.grantPreview) throw new Error("Missing preview channel.");
      return session.grantPreview(target, signal);
    },
    catch: (cause) =>
      new RemoteEnvironmentAuthFetchError({
        message:
          "The encrypted browser stream was refused. Check that this phone is added on the host.",
        cause,
      }),
  });
  const wsBase = new URL(PREVIEW_STREAM_BASE_PATH, channel.url).href;
  return {
    wsBase,
    httpBase: wsBase.replace(/^ws/, "http"),
    query: {},
    credentials: false,
    channel,
  };
});
