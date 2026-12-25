// @effect-diagnostics nodeBuiltinImport:off - raw sockets speak SOCKS5 to the proxy.
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import type * as NodeDnsPromises from "node:dns/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";

import { makePublicProxy, publicProxy } from "./publicProxy.ts";

// A public IPv4 address this machine holds, which no private range covers.
const OWN_PUBLIC_IPV4 = "198.51.100.7";
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeOS>();
  return {
    ...actual,
    networkInterfaces: () => ({
      ...actual.networkInterfaces(),
      "t3-test": [
        {
          address: OWN_PUBLIC_IPV4,
          netmask: "255.255.255.0",
          family: "IPv4",
          mac: "00:00:00:00:00:00",
          internal: false,
          cidr: `${OWN_PUBLIC_IPV4}/24`,
        },
      ],
    }),
  };
});

// Names the proxy resolves to fixed answers; any other name resolves for real.
const fakeDns = vi.hoisted(() => ({
  answers: new Map<string, Array<{ address: string; family: number }>>(),
  lookups: [] as Array<string>,
}));
vi.mock("node:dns/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeDnsPromises>();
  const lookup = (host: string, options: object) => {
    fakeDns.lookups.push(host);
    const answer = fakeDns.answers.get(host);
    return answer ? Promise.resolve(answer) : actual.lookup(host, options as never);
  };
  return { ...actual, default: { ...actual, lookup }, lookup };
});

/** Sends a SOCKS5 greeting and CONNECT, and resolves with the reply code. */
const connectThrough = (proxyPort: number, target: Buffer, version = 5) =>
  Effect.callback<{ readonly code: number; readonly socket: NodeNet.Socket }>((resume) => {
    const socket = NodeNet.connect(proxyPort, "127.0.0.1", () => {
      socket.write(Buffer.from([5, 1, 0]));
      socket.write(Buffer.concat([Buffer.from([version, 1, 0]), target]));
    });
    // The proxy may reset a refused connection.
    socket.on("error", () => {});
    let received = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      received = Buffer.concat([received, chunk]);
      // Method selection (2 bytes) then the 10-byte reply.
      if (received.length >= 12) resume(Effect.succeed({ code: received[3]!, socket }));
    });
    socket.on("close", () => resume(Effect.succeed({ code: received[3] ?? -1, socket })));
  });

const ipv4Target = (address: string, port: number) => {
  const target = Buffer.alloc(7);
  target[0] = 1;
  address.split(".").forEach((octet, index) => (target[1 + index] = Number(octet)));
  target.writeUInt16BE(port, 5);
  return target;
};

const ipv6Target = (address: string, port: number) => {
  const target = Buffer.alloc(19);
  target[0] = 4;
  const [head = "", tail = ""] = address.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = [...left, ...Array(8 - left.length - right.length).fill("0"), ...right];
  groups.forEach((group, index) => target.writeUInt16BE(Number.parseInt(group, 16), 1 + index * 2));
  target.writeUInt16BE(port, 17);
  return target;
};

/** `a.b.c.d` as the two hex groups of an IPv4-mapped IPv6 address. */
const toHexPair = (address: string) => {
  const [a = 0, b = 0, c = 0, d = 0] = address.split(".").map(Number);
  return `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
};

const domainTarget = (host: string, port: number) => {
  const name = Buffer.from(host, "latin1");
  const target = Buffer.alloc(4 + name.length);
  target[0] = 3;
  target[1] = name.length;
  name.copy(target, 2);
  target.writeUInt16BE(port, 2 + name.length);
  return target;
};

describe("publicProxy", () => {
  it.effect("refuses a name with a null byte instead of ending the server", () =>
    Effect.gen(function* () {
      const { code, socket } = yield* connectThrough(
        yield* publicProxy,
        domainTarget("example\0.com", 80),
      );
      expect(code).toBe(2);
      socket.destroy();
    }),
  );

  it.effect("refuses loopback and private targets, by address or by name", () =>
    Effect.gen(function* () {
      const port = yield* publicProxy;
      for (const target of [
        ipv4Target("127.0.0.1", 80),
        ipv4Target("10.1.2.3", 80),
        ipv4Target("169.254.169.254", 80),
        ipv4Target("198.18.0.1", 80),
        domainTarget("localhost", 80),
        // IPv6 forms that carry a local IPv4 address: NAT64, 6to4, Teredo,
        // and IPv4-compatible.
        ipv6Target("64:ff9b::7f00:1", 80),
        ipv6Target("64:ff9b::a00:1", 80),
        ipv6Target("2002:7f00:1::1", 80),
        ipv6Target("2001::1", 80),
        ipv6Target("::7f00:1", 80),
      ]) {
        const { code, socket } = yield* connectThrough(port, target);
        socket.destroy();
        expect(code).toBe(2);
      }
      // Port 0 is not a connection target.
      const { code, socket } = yield* connectThrough(port, ipv4Target("1.1.1.1", 0));
      socket.destroy();
      expect(code).toBe(7);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "refuses every local range as IPv4, IPv6 and IPv4-mapped IPv6, literal or resolved",
    () =>
      Effect.gen(function* () {
        const port = yield* publicProxy;
        const localIPv4 = [
          "0.0.0.0",
          "127.0.0.1",
          "127.255.255.254",
          "10.0.0.1",
          "172.16.0.1",
          "172.31.255.255",
          "192.168.1.1",
          "169.254.169.254",
          "100.64.0.1",
          "100.127.255.255",
          "224.0.0.1",
          "239.255.255.250",
          "255.255.255.255",
        ];
        const localIPv6 = [
          "::",
          "::1",
          "fe80::1",
          "fc00::1",
          "fd12:3456::1",
          "fec0::1",
          "ff02::1",
          "ff05::2",
        ];
        const targets = [
          ...localIPv4.map((address) => ipv4Target(address, 80)),
          ...localIPv4.map((address) => ipv6Target(`::ffff:${toHexPair(address)}`, 80)),
          ...localIPv6.map((address) => ipv6Target(address, 80)),
          // The same literals sent as names.
          ...[...localIPv4, ...localIPv6].map((address) => domainTarget(address, 80)),
          domainTarget("::ffff:127.0.0.1", 80),
          // A name that resolves to each, alone or behind a public address.
          ...[...localIPv4, ...localIPv6, "::ffff:127.0.0.1"].flatMap((address, index) => {
            const family = NodeNet.isIP(address);
            fakeDns.answers.set(`local-${index}.test`, [{ address, family }]);
            fakeDns.answers.set(`mixed-${index}.test`, [
              { address: "93.184.215.14", family: 4 },
              { address, family },
            ]);
            return [
              domainTarget(`local-${index}.test`, 80),
              domainTarget(`mixed-${index}.test`, 80),
            ];
          }),
          // A decimal IPv4 name the system resolver turns into 127.0.0.1.
          domainTarget("2130706433", 80),
        ];
        for (const target of targets) {
          const { code, socket } = yield* connectThrough(port, target);
          socket.destroy();
          expect(code, target.toString("latin1")).toBe(2);
        }
      }).pipe(Effect.scoped),
  );

  it.effect("connects only to the addresses it checked, so DNS rebinding cannot redirect it", () =>
    Effect.gen(function* () {
      // Real DNS says "localhost" is loopback. If the proxy let the socket
      // resolve the name again, it would land on this listener.
      const listener = NodeNet.createServer((socket) => socket.destroy());
      yield* Effect.acquireRelease(
        Effect.callback<void>(
          (resume) => void listener.listen(0, "127.0.0.1", () => resume(Effect.void)),
        ),
        () => Effect.callback<void>((resume) => void listener.close(() => resume(Effect.void))),
      );
      let reachedLoopback = false;
      listener.on("connection", () => (reachedLoopback = true));
      const listenerPort = (listener.address() as NodeNet.AddressInfo).port;
      fakeDns.answers.set("localhost", [{ address: "93.184.215.14", family: 4 }]);
      fakeDns.lookups.length = 0;
      const attempted: Array<{ host: unknown; addresses: unknown }> = [];
      const originalConnect = NodeNet.Socket.prototype.connect;
      const connect = vi.spyOn(NodeNet.Socket.prototype, "connect").mockImplementation(function (
        this: NodeNet.Socket,
        ...args: Array<unknown>
      ) {
        // `net.connect` hands over its normalized arguments as one array.
        const first = args[0];
        const options = (Array.isArray(first) ? first[0] : first) as NodeNet.TcpSocketConnectOpts;
        // Only the proxy's upstream sockets pass their own lookup.
        if (typeof options !== "object" || options.lookup === undefined) {
          return originalConnect.apply(this, args as never);
        }
        options.lookup("localhost", { all: true }, (_error, addresses) =>
          attempted.push({ host: options.host, addresses }),
        );
        // Stands in for a public host that does not answer.
        process.nextTick(() => this.destroy());
        return this;
      });
      try {
        const port = yield* publicProxy;
        const { code, socket } = yield* connectThrough(
          port,
          domainTarget("localhost", listenerPort),
        );
        socket.destroy();
        expect(code).not.toBe(0);
      } finally {
        connect.mockRestore();
        fakeDns.answers.delete("localhost");
      }
      expect(fakeDns.lookups).toEqual(["localhost"]);
      expect(attempted).toEqual([
        { host: "localhost", addresses: [{ address: "93.184.215.14", family: 4 }] },
      ]);
      expect(reachedLoopback).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses every IPv6 form that embeds a local IPv4 address", () =>
    Effect.gen(function* () {
      const port = yield* publicProxy;
      for (const target of [
        // IPv4-mapped, in every spelling.
        ipv6Target("::ffff:7f00:1", 80),
        domainTarget("0:0:0:0:0:ffff:7f00:1", 80),
        domainTarget("::ffff:169.254.169.254", 80),
        // IPv4-translated (SIIT).
        ipv6Target("::ffff:0:a00:1", 80),
        domainTarget("::ffff:0:169.254.169.254", 80),
        // IPv4-compatible.
        domainTarget("::127.0.0.1", 80),
        // NAT64, well-known and local-use prefixes, with a zone index too.
        domainTarget("64:ff9b::127.0.0.1", 80),
        domainTarget("64:ff9b::7f00:1%lo0", 80),
        ipv6Target("64:ff9b:1::1", 80),
        // 6to4 and Teredo.
        ipv6Target("2002:a9fe:a9fe::1", 80),
        ipv6Target("2001:0:4136:e378::1", 80),
        // Zone-scoped loopback and link-local.
        domainTarget("::1%lo0", 80),
        domainTarget("fe80::1%lo0", 80),
      ]) {
        const { code, socket } = yield* connectThrough(port, target);
        socket.destroy();
        expect(code, target.toString("latin1")).toBe(2);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("closes a client that never finishes its handshake", () =>
    Effect.gen(function* () {
      const port = yield* makePublicProxy({ handshakeMs: 50, idleMs: 60_000 });
      const closed = yield* Effect.callback<boolean>((resume) => {
        const socket = NodeNet.connect(port, "127.0.0.1");
        socket.on("error", () => {});
        // Reads (so it sees the close) but, after greeting, never sends its request.
        socket.resume();
        socket.once("connect", () => socket.write(Buffer.from([5, 1, 0])));
        socket.once("close", () => resume(Effect.succeed(true)));
      });
      expect(closed).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect("closes a tunnel that carries nothing either way", () =>
    Effect.gen(function* () {
      // The "public" target is a local listener the test points the upstream at.
      const listener = NodeNet.createServer(() => {});
      yield* Effect.acquireRelease(
        Effect.callback<void>(
          (resume) => void listener.listen(0, "127.0.0.1", () => resume(Effect.void)),
        ),
        () => Effect.callback<void>((resume) => void listener.close(() => resume(Effect.void))),
      );
      const listenerPort = (listener.address() as NodeNet.AddressInfo).port;
      let upstreamClosed = false;
      listener.on("connection", (socket) => socket.on("close", () => (upstreamClosed = true)));
      const originalConnect = NodeNet.Socket.prototype.connect;
      const connect = vi.spyOn(NodeNet.Socket.prototype, "connect").mockImplementation(function (
        this: NodeNet.Socket,
        ...args: Array<unknown>
      ) {
        const first = args[0];
        const options = (Array.isArray(first) ? first[0] : first) as NodeNet.TcpSocketConnectOpts;
        if (typeof options !== "object" || options.lookup === undefined) {
          return originalConnect.apply(this, args as never);
        }
        return originalConnect.apply(this, [{ host: "127.0.0.1", port: listenerPort }] as never);
      });
      try {
        const port = yield* makePublicProxy({ handshakeMs: 60_000, idleMs: 50 });
        const { code, socket } = yield* connectThrough(port, ipv4Target("1.1.1.1", 443));
        expect(code).toBe(0);
        yield* Effect.callback<void>((resume) => {
          if (socket.closed) return resume(Effect.void);
          socket.once("close", () => resume(Effect.void));
        });
      } finally {
        connect.mockRestore();
      }
      yield* Effect.callback<void>((resume) => {
        const check = () => (upstreamClosed ? resume(Effect.void) : setImmediate(check));
        check();
      });
      expect(upstreamClosed).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect("caps concurrent connections", () =>
    Effect.gen(function* () {
      const port = yield* publicProxy;
      const sockets: Array<NodeNet.Socket> = [];
      yield* Effect.addFinalizer(() => Effect.sync(() => sockets.forEach((s) => s.destroy())));
      const open = () =>
        Effect.callback<boolean>((resume) => {
          const socket = NodeNet.connect(port, "127.0.0.1");
          sockets.push(socket);
          socket.on("error", () => {});
          // An accepted client gets a method selection; a dropped one is closed.
          socket.once("connect", () => socket.write(Buffer.from([5, 1, 0])));
          socket.once("data", () => resume(Effect.succeed(true)));
          socket.once("close", () => resume(Effect.succeed(false)));
        });
      // One at a time, all held open, so the OS listen backlog plays no part.
      const accepted = yield* Effect.forEach(Array.from({ length: 140 }), open);
      expect(accepted.filter(Boolean).length).toBe(128);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses every address this machine holds, even a public one", () =>
    Effect.gen(function* () {
      const port = yield* publicProxy;
      const own = Object.values(NodeOS.networkInterfaces())
        .flatMap((entries) => entries ?? [])
        .filter((entry) => !entry.internal && !entry.address.startsWith("fe80"));
      // IPv4 also as IPv4-mapped IPv6, which names the same host.
      const targets = own.flatMap((entry) =>
        entry.family === "IPv6"
          ? [ipv6Target(entry.address, 80)]
          : [
              ipv4Target(entry.address, 80),
              ipv6Target(`::ffff:${toHexPair(entry.address)}`, 80),
              ipv6Target(`64:ff9b::${toHexPair(entry.address)}`, 80),
            ],
      );
      for (const target of targets) {
        const { code, socket } = yield* connectThrough(port, target);
        socket.destroy();
        expect(code).toBe(2);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("refuses a request with a wrong version byte", () =>
    Effect.gen(function* () {
      const port = yield* publicProxy;
      const { code, socket } = yield* connectThrough(port, ipv4Target("1.1.1.1", 443), 4);
      socket.destroy();
      expect(code).toBe(7);
    }).pipe(Effect.scoped),
  );

  it.effect("fails instead of crashing when it cannot listen", () =>
    Effect.gen(function* () {
      const exhausted = Object.assign(new Error("too many open files"), { code: "EMFILE" });
      const listen = vi.spyOn(NodeNet.Server.prototype, "listen").mockImplementationOnce(function (
        this: NodeNet.Server,
      ) {
        process.nextTick(() => this.emit("error", exhausted));
        return this;
      });
      const error = yield* publicProxy.pipe(Effect.flip, Effect.scoped);
      listen.mockRestore();
      expect(error).toBe(exhausted);
    }),
  );

  it.effect("closes every connection when its scope closes", () =>
    Effect.gen(function* () {
      let proxyPort = 0;
      const socket = yield* Effect.scoped(
        Effect.gen(function* () {
          const port = yield* publicProxy;
          proxyPort = port;
          return yield* Effect.callback<NodeNet.Socket>((resume) => {
            // A client mid-handshake, which the proxy must not wait on; closing
            // resets it.
            const client = NodeNet.connect(port, "127.0.0.1", () => {
              client.write(Buffer.from([5, 1, 0]));
              resume(Effect.succeed(client));
            });
            client.on("error", () => {});
          });
        }),
      );
      yield* Effect.callback<void>((resume) => {
        if (socket.closed) return resume(Effect.void);
        socket.once("close", () => resume(Effect.void));
      });
      expect(socket.closed).toBe(true);
      // And it no longer listens.
      const refused = yield* Effect.callback<boolean>((resume) => {
        const probe = NodeNet.connect(proxyPort, "127.0.0.1");
        probe.once("connect", () => {
          probe.destroy();
          resume(Effect.succeed(false));
        });
        probe.once("error", () => resume(Effect.succeed(true)));
      });
      expect(refused).toBe(true);
    }),
  );

  it.effect("refuses RFC 2765 IPv4-translated IPv6 loopback addresses (::ffff:0:127.0.0.1)", () =>
    Effect.gen(function* () {
      const port = yield* publicProxy;
      fakeDns.answers.set("siit-loopback.test", [{ address: "::ffff:0:127.0.0.1", family: 6 }]);
      const originalConnect = NodeNet.Socket.prototype.connect;
      const connect = vi.spyOn(NodeNet.Socket.prototype, "connect").mockImplementation(function (
        this: NodeNet.Socket,
        ...args: Array<unknown>
      ) {
        const first = args[0];
        const options = (Array.isArray(first) ? first[0] : first) as NodeNet.TcpSocketConnectOpts;
        if (typeof options !== "object" || options.lookup === undefined) {
          return originalConnect.apply(this, args as never);
        }
        // Fail fast instead of waiting on a network SYN timeout when the proxy fails to refuse.
        process.nextTick(() => this.destroy());
        return this;
      });
      try {
        for (const target of [
          ipv6Target("0:0:0:0:ffff:0:7f00:1", 80),
          domainTarget("::ffff:0:127.0.0.1", 80),
          domainTarget("siit-loopback.test", 80),
        ]) {
          const { code, socket } = yield* connectThrough(port, target);
          socket.destroy();
          expect(code).toBe(2);
        }
      } finally {
        connect.mockRestore();
        fakeDns.answers.delete("siit-loopback.test");
      }
    }).pipe(Effect.scoped),
  );
});
