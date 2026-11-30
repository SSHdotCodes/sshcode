import { expect, it } from "@effect/vitest";
import { NodeWS } from "@effect/platform-node/NodeSocket";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Layer from "effect/Layer";
import { HttpRouter, HttpServer } from "effect/http";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import {
  AuthOrchestrationOperateScope,
  AuthSessionId,
  LOCAL_DEVICE_HOST_ID,
} from "@t3tools/contracts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as DeviceService from "./DeviceService.ts";
import * as DeviceHubProxy from "./DeviceHubProxy.ts";

it.effect(
  "authenticates the upgrade to the hub, then revokes both transports after streaming frames",
  () =>
    Effect.gen(function* () {
      const revoked = Promise.withResolvers<void>();
      const upstreamClosed = Promise.withResolvers<void>();
      const clientClosed = Promise.withResolvers<void>();
      const upgradeAuthorizations: Array<string | undefined> = [];
      const hub = yield* Effect.acquireRelease(
        Effect.sync(
          () =>
            new NodeWS.WebSocketServer({
              port: 0,
              // Like the real hub with --require-token: no Bearer token, no socket.
              verifyClient: ({
                req,
              }: {
                req: { headers: { authorization?: string | undefined } };
              }) => {
                upgradeAuthorizations.push(req.headers.authorization);
                return req.headers.authorization === "Bearer hub-token";
              },
            }),
        ),
        (server) =>
          Effect.promise(
            () =>
              new Promise<void>((resolve) => {
                for (const client of server.clients) client.terminate();
                server.close(() => resolve());
              }),
          ),
      );
      if (!hub.address())
        yield* Effect.promise(() => new Promise<void>((resolve) => hub.once("listening", resolve)));
      const address = hub.address();
      if (typeof address !== "object" || !address) throw new Error("Missing hub port");
      hub.on("connection", (socket) => {
        socket.on("close", () => upstreamClosed.resolve());
        socket.send(Uint8Array.of(0x83));
        // A hub frame that carries the token reaches the client masked.
        socket.send(new TextEncoder().encode("echo hub-token"));
        socket.on("message", (data, binary) => socket.send(data, { binary }));
      });
      const services = yield* Layer.build(
        HttpRouter.serve(DeviceHubProxy.layer, { disableListenLog: true }).pipe(
          Layer.provideMerge(NodeHttpServer.layerTest),
          Layer.provide(
            Layer.mock(SessionStore.SessionStore, {
              cookieName: "test",
              legacyCookieName: undefined,
              awaitInvalidation: () => Effect.promise(() => revoked.promise),
            }),
          ),
          Layer.provide(
            Layer.succeed(EnvironmentAuth.EnvironmentAuth, {
              authenticateWebSocketUpgrade: () =>
                Effect.succeed({
                  sessionId: AuthSessionId.make("test"),
                  subject: "test",
                  method: "bearer-access-token",
                  scopes: [AuthOrchestrationOperateScope],
                }),
            } as unknown as EnvironmentAuth.EnvironmentAuth["Service"]),
          ),
          Layer.provide(
            Layer.succeed(DeviceService.DeviceService, {
              currentReadiness: () =>
                Effect.succeed({
                  hostId: LOCAL_DEVICE_HOST_ID,
                  hub: {
                    origin: `http://127.0.0.1:${address.port}`,
                    token: Redacted.make("hub-token"),
                  },
                }),
            } as DeviceService.DeviceService["Service"]),
          ),
        ),
      );
      const origin = HttpServer.formatAddress(
        Context.get(services, HttpServer.HttpServer).address,
      ).replace(/^http/, "ws");
      const client = yield* Effect.acquireRelease(
        Effect.sync(
          () =>
            new WebSocket(
              `${origin}/api/device-hub/vendor/serve-sim/helper/ws?device=test&wsTicket=test`,
            ),
        ),
        (socket) => Effect.sync(() => socket.close()),
      );
      client.addEventListener("close", () => clientClosed.resolve());
      client.binaryType = "arraybuffer";
      const frames: number[][] = [];
      const received = Promise.withResolvers<void>();
      client.addEventListener("error", () => received.reject(new Error("Proxy failed")));
      client.addEventListener("message", ({ data }) => {
        frames.push(Array.from(new Uint8Array(data as ArrayBuffer)));
        if (frames.length === 1) {
          client.send(Uint8Array.of(0x03, 1));
          client.send(Uint8Array.of(0x03, 2));
        } else if (frames.length === 4) received.resolve();
      });
      yield* Effect.promise(() => received.promise);
      expect(frames).toEqual([
        [0x83],
        Array.from(new TextEncoder().encode("echo xxxxxxxxx")),
        [0x03, 1],
        [0x03, 2],
      ]);
      expect(upgradeAuthorizations).toEqual(["Bearer hub-token"]);
      revoked.resolve();
      yield* Effect.promise(() => clientClosed.promise);
      yield* Effect.promise(() => upstreamClosed.promise);
    }),
);
