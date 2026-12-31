import * as NodeDns from "node:dns";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { vi } from "vite-plus/test";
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

  it.live(
    "one handshake for overlapping checks, then a fresh check after a hotel sign-in page",
    () =>
      Effect.gen(function* () {
        const { server, port } = yield* listening;
        let connections = 0;
        server.on("connection", (socket) => {
          connections++;
          socket.end("HTTP/1.1 302 Found\r\nLocation: http://hotel.example/\r\n\r\n");
        });
        const check = makeProviderProbe();
        const target = `https://localhost:${port}`;
        assert.deepEqual(
          yield* Effect.all([check(target), check(target), check(target)], {
            concurrency: "unbounded",
          }),
          [false, false, false],
        );
        assert.equal(connections, 1);
        assert.isFalse(yield* check(target));
        assert.equal(connections, 2);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "an hour with only loopback stays quiet and checks again on the first connected sweep",
    () =>
      Effect.gen(function* () {
        let connected = false;
        const interfaces = () => ({
          adapter: [
            {
              address: connected ? "192.0.2.3" : "127.0.0.1",
              family: "IPv4" as const,
              internal: !connected,
              mac: "00:00:00:00:00:00",
              netmask: "255.255.255.0",
              cidr: null,
            },
          ],
        });
        const lookup = vi
          .spyOn(NodeDns.promises, "lookup")
          .mockRejectedValue(new Error("ENOTFOUND"));
        try {
          const probe = makeProviderProbe()("agent.example").pipe(
            Effect.provideService(HostProcess.NetworkInterfaces, interfaces),
          );
          for (let i = 0; i < 720; i++) {
            assert.isFalse(yield* probe);
            yield* TestClock.adjust("5 seconds");
          }
          assert.equal(lookup.mock.calls.length, 60);
          assert.isFalse(yield* probe);
          const offline = lookup.mock.calls.length;
          yield* TestClock.adjust("5 seconds");
          connected = true;
          yield* probe;
          assert.equal(lookup.mock.calls.length, offline + 1);
        } finally {
          lookup.mockRestore();
        }
      }),
  );

  it.effect("honors proxy exceptions on default hosts and backs off a missed proxy", () =>
    Effect.gen(function* () {
      const lookup = vi.spyOn(NodeDns.promises, "lookup").mockRejectedValue(new Error("offline"));
      try {
        const probe = makeProviderProbe({
          HTTPS_PROXY: "http://proxy.example:3128",
          no_proxy: ".direct.example:443",
        });
        for (let i = 0; i < 3; i++) {
          yield* probe("a.direct.example");
          yield* probe("indirect.example");
          yield* TestClock.adjust("5 seconds");
        }
        assert.deepEqual(
          lookup.mock.calls.map(([host]) => host),
          ["a.direct.example", "proxy.example"],
        );
        yield* TestClock.adjust("1 minute");
        yield* probe("indirect.example");
        assert.equal(lookup.mock.calls.length, 3);
      } finally {
        lookup.mockRestore();
      }
    }).pipe(
      Effect.provideService(HostProcess.NetworkInterfaces, () => ({
        lo0: [
          {
            internal: true,
            address: "127.0.0.1",
            family: "IPv4",
            cidr: null,
            mac: "00:00:00:00:00:00",
            netmask: "255.0.0.0",
          },
        ],
      })),
    ),
  );

  it.effect("virtual interfaces alone do not repeat failed probes while Wi-Fi is down", () =>
    Effect.gen(function* () {
      const lookup = vi.spyOn(NodeDns.promises, "lookup").mockRejectedValue(new Error("offline"));
      try {
        const addresses = [
          {
            internal: false,
            address: "192.0.2.1",
            family: "IPv4" as const,
            cidr: null,
            mac: "00:00:00:00:00:00",
            netmask: "255.255.255.0",
          },
        ];
        let wireless = false;
        const interfaces = () => ({
          tailscale0: addresses,
          utun3: addresses,
          docker0: addresses,
          en0: wireless ? addresses : [],
        });
        const probe = makeProviderProbe()("agent.example").pipe(
          Effect.provideService(HostProcess.NetworkInterfaces, interfaces),
        );
        yield* probe;
        yield* TestClock.adjust("5 seconds");
        yield* probe;
        assert.equal(lookup.mock.calls.length, 1);
        wireless = true;
        yield* probe;
        assert.equal(lookup.mock.calls.length, 2);
      } finally {
        lookup.mockRestore();
      }
    }),
  );

  it.effect("does not keep an offline answer after the clock steps back", () =>
    Effect.gen(function* () {
      let up = false;
      const reachable = shareAnswer(Effect.sync(() => up));
      yield* TestClock.adjust("70 minutes");
      assert.isFalse(yield* reachable);
      up = true;
      yield* TestClock.setTime(0);
      assert.isTrue(yield* reachable);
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
