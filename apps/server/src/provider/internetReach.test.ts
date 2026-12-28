import * as NodeNet from "node:net";
import * as NodeTls from "node:tls";

import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import { TEST_HOST_CERT, TEST_HOST_KEY, TEST_HOST_NAME } from "../link/fakeLinkHost.test-utils.ts";
import {
  canConnect,
  makeInternetReachable,
  makeProviderProbe,
  shareAnswer,
} from "./internetReach.ts";

const loopback = () => Promise.resolve([{ address: "127.0.0.1", family: 4 }]);

const listening = Effect.acquireRelease(
  Effect.callback<{ readonly server: NodeNet.Server; readonly port: number }>((resume) => {
    const server = NodeNet.createServer((socket) => socket.on("error", () => {}));
    server.listen(0, "127.0.0.1", () =>
      resume(Effect.succeed({ server, port: (server.address() as NodeNet.AddressInfo).port })),
    );
  }),
  ({ server }) => Effect.sync(() => server.close()),
);

describe("internetReach", () => {
  it.live("tells a connection from a refused one and from a name that is not found", () =>
    Effect.gen(function* () {
      const { server, port } = yield* listening;
      assert.isTrue(yield* canConnect("agent.example", port, loopback));
      assert.isFalse(
        yield* canConnect("agent.example", port, () => Promise.reject(new Error("ENOTFOUND"))),
      );
      yield* Effect.callback<void>((resume) => {
        server.close(() => resume(Effect.void));
      });
      assert.isFalse(yield* canConnect("agent.example", port, loopback));
    }).pipe(Effect.scoped),
  );

  // Such an address fails at once, as every address does on a computer without a network.
  it.live("without a network, answers no at once and the server goes on", () =>
    Effect.gen(function* () {
      const unreachable = () => Promise.resolve([{ address: "255.255.255.255", family: 4 }]);
      const answer = (secure: boolean) =>
        canConnect("agent.example", 443, unreachable, secure).pipe(
          Effect.timeoutOption("2 seconds"),
        );
      assert.deepStrictEqual(yield* answer(false), Option.some(false));
      assert.deepStrictEqual(yield* answer(true), Option.some(false));
    }),
  );

  it.effect("gives up on a name lookup that never answers", () =>
    Effect.gen(function* () {
      const asked = yield* canConnect("agent.example", 443, () => new Promise(() => {})).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* TestClock.adjust("3 seconds");
      assert.isFalse(yield* Fiber.join(asked));
    }),
  );

  it.effect("shares one answer, also when the first to ask is stopped", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<boolean>();
      let probes = 0;
      const reachable = shareAnswer(
        Effect.suspend(() => {
          probes++;
          return Deferred.await(gate);
        }),
      );
      const first = yield* Effect.forkChild(reachable, { startImmediately: true });
      const second = yield* Effect.forkChild(reachable, { startImmediately: true });
      yield* Fiber.interrupt(first);
      yield* Deferred.succeed(gate, false);
      assert.isFalse(yield* Fiber.join(second));
      assert.isFalse(yield* reachable);
      assert.strictEqual(probes, 1);
      yield* TestClock.adjust("6 seconds");
      yield* reachable;
      assert.strictEqual(probes, 2);
    }),
  );

  it.live("behind a proxy, asks whether the proxy answers", () =>
    Effect.gen(function* () {
      const { server, port } = yield* listening;
      const environment = { HTTPS_PROXY: `127.0.0.1:${port}` };
      assert.isTrue(yield* makeInternetReachable(environment));
      assert.isTrue(yield* makeProviderProbe(environment)("agent.example"));
      yield* Effect.callback<void>((resume) => {
        server.close(() => resume(Effect.void));
      });
      assert.isFalse(yield* makeInternetReachable(environment));
      assert.isFalse(yield* makeProviderProbe(environment)("agent.example"));
      assert.isTrue(yield* makeInternetReachable({ all_proxy: "socks5://" }));
    }).pipe(Effect.scoped),
  );

  it.live("a sign-in page that answers for every address is not the internet", () =>
    Effect.gen(function* () {
      const portal = yield* listening;
      portal.server.on("connection", (socket) => {
        socket.end("HTTP/1.1 302 Found\r\nLocation: http://hotel.example/\r\n\r\n");
      });
      assert.isTrue(yield* canConnect("agent.example", portal.port, loopback));
      assert.isFalse(yield* canConnect("agent.example", portal.port, loopback, true));

      const port = yield* Effect.acquireRelease(
        Effect.callback<NodeTls.Server>((resume) => {
          const server = NodeTls.createServer({ key: TEST_HOST_KEY, cert: TEST_HOST_CERT });
          server.on("tlsClientError", () => {});
          server.listen(0, "127.0.0.1", () => resume(Effect.succeed(server)));
        }),
        (server) => Effect.sync(() => server.close()),
      ).pipe(Effect.map((server) => (server.address() as NodeNet.AddressInfo).port));
      // Its own certificate, issued by nobody known, as behind a company's inspection.
      assert.isTrue(yield* canConnect(TEST_HOST_NAME, port, loopback, true));
      assert.isFalse(yield* canConnect("agent.example", port, loopback, true));
    }).pipe(Effect.scoped),
  );
});
