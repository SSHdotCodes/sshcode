// @effect-diagnostics globalTimers:off -- Plain Promise clock for StreamSession in unit tests.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";

import { createNoiseHandshake, NoiseIdentity, sshCodeNoisePrologue } from "../noise.ts";
import { generateKeyPair } from "../primitives.ts";
import { createStreamSession, type EncryptedStreamSession } from "../streams.ts";
import { webCryptoNoisePrimitives } from "../webCrypto.ts";
import { pseudoOrigin, pseudoOriginTarget } from "./pseudoOrigin.ts";
import { makeE2eRpcSocket } from "./rpcSocket.ts";
import type { E2eOutcome, E2eWireSocket } from "./socket.ts";
import { createClientTrustStore, type ClientTrustStorage } from "./trustStore.ts";

const primitives = webCryptoNoisePrimitives();
const encoder = new TextEncoder();
const environmentId = "rpc-socket-review-1";

function memoryTrust() {
  const items = new Map<string, string | Uint8Array>();
  const storage: ClientTrustStorage = {
    keyFormat: "bytes",
    transact: async (_keys, _mode, op) =>
      op({
        get: (key) => items.get(key),
        set: (key, value) => {
          items.set(key, typeof value === "string" ? value : value.slice());
        },
        delete: (key) => {
          items.delete(key);
        },
      }),
    announcePinChange: () => {},
    watchPin: () => () => {},
  };
  return createClientTrustStore(storage);
}

const realClock = {
  now: () => performance.now(),
  schedule: (delay: number, run: () => void) => {
    const timer = setTimeout(run, delay);
    return () => clearTimeout(timer);
  },
};

function fakeServer(options: { readonly withholdSessionCredit?: boolean } = {}) {
  const { privateKey, publicKey } = generateKeyPair(primitives);
  const identity = new NoiseIdentity(primitives, privateKey);
  privateKey.fill(0);
  let serverSession: EncryptedStreamSession | undefined;
  const rpcs: string[] = [];

  const openSocket = (): E2eWireSocket => {
    let events: Parameters<E2eWireSocket["listen"]>[0] | undefined;
    let closed = false;
    let stage: "m1" | "m3" | "open" = "m1";
    let handshake: ReturnType<typeof createNoiseHandshake> | undefined;
    const toClient = (bytes: Uint8Array) => {
      if (closed) return;
      queueMicrotask(() => {
        if (!closed) events?.message(bytes);
      });
    };
    const drop = () => {
      if (closed) return;
      closed = true;
      serverSession?.close();
      handshake?.close();
      queueMicrotask(() => events?.close());
    };
    const receive = async (bytes: Uint8Array) => {
      if (stage === "open") {
        // When withholding session credit, simply stop feeding transport records after ready
        // so the client's 128 KiB session window fills and its 4 MiB RPC queue backs up.
        if (options.withholdSessionCredit) return;
        serverSession!.receiveCiphertext(bytes);
        return;
      }
      if (stage === "m1") {
        stage = "m3";
        handshake = createNoiseHandshake(primitives, {
          identity,
          role: "responder",
          prologue: sshCodeNoisePrologue("XX", environmentId),
          pattern: "XX",
        });
        await handshake.readMessage(bytes.subarray(6));
        const body = await handshake.writeMessage(encoder.encode('{"v":1,"vmax":1}'));
        const packet = new Uint8Array(body.length + 1);
        packet[0] = 2;
        packet.set(body, 1);
        toClient(packet);
        return;
      }
      stage = "open";
      await handshake!.readMessage(bytes.subarray(1));
      const finished = await handshake!.finish();
      if (finished.state !== "ready") throw new Error("Expected ready");
      serverSession = createStreamSession({
        role: "server",
        transport: finished.result.transport,
        clock: realClock,
        sendCiphertext: toClient,
        onEvent: (event) => {
          if (event.type === "rpc") {
            rpcs.push(
              typeof event.message === "string"
                ? event.message
                : new TextDecoder().decode(event.message),
            );
          } else if (event.type === "session-close") {
            drop();
          }
        },
      });
      await serverSession.sendControl({
        t: "ready",
        v: 1,
        vmax: 1,
        deviceId: "dev-1",
        require: false,
        mixed: false,
      });
    };
    return {
      listen: (listeners) => {
        events = listeners;
        queueMicrotask(() => {
          if (!closed) listeners.open();
        });
        return () => {
          events = undefined;
        };
      },
      send: (bytes) => {
        if (!closed) void receive(Uint8Array.from(bytes)).catch(drop);
      },
      close: drop,
    };
  };

  return {
    publicKey,
    openSocket,
    rpcs,
    seed: async (trust: ReturnType<typeof memoryTrust>) => {
      const staged = await trust.prepareEnrollment(environmentId, () =>
        generateKeyPair(primitives),
      );
      await staged.commit({
        v: 1,
        publicKey,
        enrolledAt: "2026-11-29T00:00:00.000Z",
        deviceId: "dev-1",
      });
      staged.key.privateKey.fill(0);
    },
    close: () => identity.close(),
  };
}

describe("pseudoOrigin review 1", () => {
  it("refuses trailing-dot .e2e.invalid. URLs instead of letting them fall through to plaintext fetch", () => {
    // Attack/bug covered: WHATWG URL preserves trailing dots (`mac.e2e.invalid.`), so
    // `host.endsWith(".e2e.invalid")` returns false and `pseudoOriginTarget` returns null.
    expect(pseudoOriginTarget("http://mac.e2e.invalid./api/secret")).toEqual({
      label: null,
      secure: false,
    });
    expect(pseudoOriginTarget("https://mac.e2e.invalid./api/secret")).toEqual({
      label: null,
      secure: false,
    });
  });

  it("produces a valid WHATWG URL even for xn--* environment ids", () => {
    // Bug covered: `pseudoOriginLabel("xn--a")` returns `"xn--a"`, which makes
    // `new URL("https://xn--a.e2e.invalid")` throw TypeError (IDNA ToASCII failure).
    const url = pseudoOrigin("xn--a");
    expect(() => new URL(url)).not.toThrow();
    expect(pseudoOriginTarget(`${url}/api/ping`)).toEqual({
      label: expect.any(String),
      secure: true,
    });
  });
});

describe("rpcSocket.ts review 1 (makeE2eRpcSocket)", () => {
  it.live(
    "fails an oversize (>16 MiB) RPC write locally with SocketWriteError without closing the session (A-E3.5)",
    () =>
      Effect.gen(function* () {
        // Spec violated: A-E3.5 "A message above the cap fails that one write locally (the RPC call
        // fails)." Currently writer.write returns success and asynchronously tears down the session.
        const server = fakeServer();
        const trust = memoryTrust();
        yield* Effect.promise(() => server.seed(trust));
        const outcomes: E2eOutcome[] = [];
        yield* Effect.scoped(
          Effect.gen(function* () {
            const socket = yield* makeE2eRpcSocket({
              address: "https://studio.example.test",
              environmentId,
              primitives,
              trust,
              clock: realClock,
              enrolledAt: () => "2026-11-29T00:00:00.000Z",
              openSocket: server.openSocket,
              orchestrationProtocol: 1,
              client: { surface: "web", appVersion: "test" },
              inflateRpc: (bytes) => bytes,
              retryDelay: () => undefined,
              onEnd: (outcome) => outcomes.push(outcome),
            });
            yield* socket.reader;
            const writer = yield* socket.writer;
            const oversize = new Uint8Array(16 * 1024 * 1024 + 1);
            const exit = yield* writer.write(oversize).pipe(Effect.exit);
            expect(Exit.isFailure(exit)).toBe(true);
            // Session must stay alive after the locally-refused write.
            yield* Effect.sleep("50 millis");
            expect(outcomes).toEqual([]);
          }),
        ).pipe(Effect.ensuring(Effect.sync(server.close)));
      }),
  );

  it.live("back-pressures writer.write when the 4 MiB RPC queue is full (A-E3.5)", () =>
    Effect.gen(function* () {
      // Spec violated: A-E3.5 "Above the bound the inner socket's write waits, on both sides."
      // Currently Socket.fromWebSocket calls synchronous ws.send() and returns immediately.
      const server = fakeServer({ withholdSessionCredit: true });
      const trust = memoryTrust();
      yield* Effect.promise(() => server.seed(trust));
      yield* Effect.scoped(
        Effect.gen(function* () {
          const socket = yield* makeE2eRpcSocket({
            address: "https://studio.example.test",
            environmentId,
            primitives,
            trust,
            clock: realClock,
            enrolledAt: () => "2026-11-29T00:00:00.000Z",
            openSocket: server.openSocket,
            orchestrationProtocol: 1,
            client: { surface: "web", appVersion: "test" },
            inflateRpc: (bytes) => bytes,
            retryDelay: () => undefined,
          });
          yield* socket.reader;
          const writer = yield* socket.writer;
          // Fill the 128 KiB session window + 4 MiB RPC queue with a 5 MiB message.
          yield* writer.write(new Uint8Array(5 * 1024 * 1024));
          // The next write must wait while the RPC queue is above 4 MiB.
          const blockedWrite = yield* writer.write("should-wait").pipe(Effect.forkChild);
          yield* Effect.sleep("50 millis");
          expect(blockedWrite.pollUnsafe()).toBeUndefined();
          yield* Fiber.interrupt(blockedWrite);
        }),
      ).pipe(Effect.ensuring(Effect.sync(server.close)));
    }),
  );

  it.live(
    "clean local close while an RPC write is in flight reports stopped, not transient/session",
    () =>
      Effect.gen(function* () {
        // Bug covered: rpcSocket.ts:163-166 sets writeFailed=true when a pending writeRpc rejects
        // because client.close() ended the session, turning a clean close into transient/session.
        const server = fakeServer({ withholdSessionCredit: true });
        const trust = memoryTrust();
        yield* Effect.promise(() => server.seed(trust));
        const outcomes: E2eOutcome[] = [];
        yield* Effect.scoped(
          Effect.gen(function* () {
            const socket = yield* makeE2eRpcSocket({
              address: "https://studio.example.test",
              environmentId,
              primitives,
              trust,
              clock: realClock,
              enrolledAt: () => "2026-11-29T00:00:00.000Z",
              openSocket: server.openSocket,
              orchestrationProtocol: 1,
              client: { surface: "web", appVersion: "test" },
              inflateRpc: (bytes) => bytes,
              retryDelay: () => undefined,
              onEnd: (outcome) => outcomes.push(outcome),
            });
            yield* socket.reader;
            const writer = yield* socket.writer;
            // Fill the 4 MiB RPC queue so the next write waits on the bound, then close cleanly.
            // (Forked: with A-E3.5 back-pressure that write does not return while credit is held.)
            yield* writer.write(new Uint8Array(5 * 1024 * 1024));
            yield* writer.write("queued-during-close").pipe(Effect.forkChild);
            yield* Effect.sleep("20 millis");
          }),
        ).pipe(Effect.ensuring(Effect.sync(server.close)));
        yield* Effect.sleep("50 millis");
        expect(outcomes).toEqual([{ state: "stopped" }]);
      }),
  );
});
