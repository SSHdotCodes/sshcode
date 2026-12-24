import { EnvironmentId } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  BearerConnectionProfile,
  type ConnectionCatalogEntry,
  type ConnectionRoute,
} from "./catalog.ts";
import * as ConnectionDriver from "./driver.ts";
import * as ConnectionResolver from "./resolver.ts";
import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import * as RpcHttp from "../rpc/http.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import * as RpcSession from "../rpc/session.ts";
import { BearerConnectionTarget, type PreparedConnection, RelayConnectionTarget } from "./model.ts";

const CASES: ReadonlyArray<readonly [string, boolean, boolean]> = [
  ["http://127.0.0.1:3774/", false, true],
  ["http://127.0.0.1:3774/", true, true],
  ["https://127.0.0.1:3774/", true, true],
  ["https://localhost:3774/", true, true],
  ["https://192.168.1.5:3774/", true, true],
  ["https://[::1]:3774/", true, true],
  ["http://route.test:3774/", true, true],
  ["https://route.test:3774/", false, false],
  ["https://route.test:3774/", true, false],
];

it.effect.each(CASES)(
  "%s re-checks identity after preflight (changed: %s, mustCheck: %s)",
  ([url, changed, mustCheck]) =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("desk");
      const tailnetTarget = new BearerConnectionTarget({
        environmentId,
        label: "Tower",
        connectionId: `learned:${environmentId}:${url}`,
      });
      const tailnetRoute: ConnectionRoute = {
        target: tailnetTarget,
        profile: Option.some(
          new BearerConnectionProfile({
            connectionId: tailnetTarget.connectionId,
            environmentId,
            label: "Tower",
            httpBaseUrl: url,
            wsBaseUrl: url.replace(/^http/u, "ws"),
            learned: true,
            authorization: "t3-connect",
            network: "tailscale",
          }),
        ),
      };
      const relayRoute: ConnectionRoute = {
        target: new RelayConnectionTarget({ environmentId, label: "Tower" }),
        profile: Option.none(),
      };
      const twoRouteEntry: ConnectionCatalogEntry = {
        ...tailnetRoute,
        enabled: true,
        alternateRoutes: [relayRoute],
      };
      let descriptorRequests = 0;
      let prepareCalls = 0;
      let descriptorEnvironment = environmentId;
      const openedTargets: string[] = [];
      const prepared: PreparedConnection = {
        environmentId,
        label: "Tower",
        httpBaseUrl: url,
        socketUrl: `${url.replace(/^http/u, "ws")}ws`,
        httpAuthorization: { _tag: "Bearer", token: "tok" },
        target: tailnetTarget,
      };
      const fakeSession: RpcSession.RpcSession = {
        client: {} as WsRpcProtocolClient,
        initialConfig: Effect.succeed({
          environment: { environmentId, label: "Tower", capabilities: {} },
        } as never),
        subscribeServerConfig: () => Stream.empty,
        ready: Effect.void,
        probe: Effect.void,
        closed: Effect.never,
      };
      const fakeFetch: typeof globalThis.fetch = async (input) => {
        const href =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (href.endsWith("/.well-known/t3/environment")) {
          descriptorRequests += 1;
          return Response.json({
            environmentId: descriptorEnvironment,
            label: "Tower",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "0.0.0-test",
            capabilities: { repositoryIdentity: true },
          });
        }
        return new Response("not found", { status: 404 });
      };
      const layer = ConnectionDriver.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            RpcHttp.layerRemoteHttpClient(fakeFetch),
            Layer.succeed(RpcSession.WebSocketUpgradeHeaders, true),
            Layer.succeed(ConnectionResolver.ConnectionResolver, {
              prepare: (route) =>
                Effect.sync(() => {
                  prepareCalls += 1;
                  return route.target._tag === "RelayConnectionTarget"
                    ? { ...prepared, target: route.target, httpAuthorization: null }
                    : prepared;
                }),
              prepareForUpdate: () => Effect.die("unused"),
            }),
            Layer.succeed(RpcSession.RpcSessionFactory, {
              connect: (connection) =>
                Effect.sync(() => {
                  openedTargets.push(connection.target._tag);
                  return fakeSession;
                }),
            }),
            Layer.succeed(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization, {
              authorizeBearer: () => Effect.die("unused"),
              authorizeDpop: () => Effect.die("unused"),
              authorizeDpopHttp: () => Effect.die("unused"),
              renewDpopBeforeExpiry: () => Effect.never,
            }),
          ),
        ),
      );
      const driver = yield* ConnectionDriver.ConnectionDriver.pipe(Effect.provide(layer));
      expect(yield* driver.preflight(twoRouteEntry, tailnetRoute)).toBe(true);
      expect(descriptorRequests).toBe(1);
      expect(prepareCalls).toBe(1);

      if (changed) descriptorEnvironment = EnvironmentId.make("new-network-other-host");
      yield* driver.connect(twoRouteEntry, () => Effect.void);
      const descriptorChecksOnConnect = descriptorRequests - 1;
      if (mustCheck) {
        expect(descriptorChecksOnConnect).toBe(1);
        if (changed) expect(openedTargets).toEqual(["RelayConnectionTarget"]);
        else expect(openedTargets).toEqual(["BearerConnectionTarget"]);
      } else {
        // TLS DNS name: no descriptor check, and never the preflight's authorization.
        expect(descriptorChecksOnConnect).toBe(0);
        expect(prepareCalls).toBe(2);
        expect(openedTargets).toEqual(["BearerConnectionTarget"]);
      }
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
);
